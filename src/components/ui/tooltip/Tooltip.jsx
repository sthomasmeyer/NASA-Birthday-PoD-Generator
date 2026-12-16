/*
 * Unified Tooltip Primitive (WCAG 2.2 1.4.13 + Native Top-Layer Popover)
 * ---------------------------------------------------------------------------
 * Single visual and behavioral contract for every tooltip across the app:
 *   - Uses `popover="manual"` when supported so tooltips promote cleanly into
 *     the browser Top Layer above native `<dialog>.showModal()` modals and
 *     escape `overflow: auto/hidden` ancestors without z-index wars.
 *   - 450ms hover delay, 0ms keyboard focus, 120ms hover-bridge grace period,
 *     Escape dismissal (stopping propagation so an enclosing modal stays open),
 *     and viewport collision flipping + clamping via `getBoundingClientRect()`.
 */

import React, {
  cloneElement,
  isValidElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import './Tooltip.css';

const HOVER_OPEN_DELAY_MS = 450;
const HOVER_CLOSE_GRACE_MS = 120;
const WARM_COOLDOWN_MS = 300;
const FADE_OUT_MS = 90;
const VIEWPORT_GUTTER_PX = 8;
const OFFSET_PX = 8;
const REDUCED_MOTION_QUERY =
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)')
    : null;

// WHY: Module-level two-state hover intent machine. The first hover waits
// 450ms to filter cursor transit noise; while warm (another tooltip is open
// or closed within 300ms), sliding to a sibling trigger opens in 0ms and
// immediately dismisses the prior tooltip so scanning toolbars feels instant.
let activeTooltipInstance = null;
let warmUntilMs = 0;

function isTooltipGroupWarm() {
  return activeTooltipInstance !== null || performance.now() < warmUntilMs;
}

function supportsNativePopover(el) {
  return Boolean(
    el &&
      typeof el.showPopover === 'function' &&
      typeof el.hidePopover === 'function'
  );
}

function mergeRefs(...refs) {
  return (node) => {
    for (const ref of refs) {
      if (!ref) continue;
      if (typeof ref === 'function') {
        ref(node);
      } else {
        ref.current = node;
      }
    }
  };
}

function normalizeText(value) {
  return typeof value === 'string'
    ? value.replace(/\s+/g, ' ').trim().toLowerCase()
    : '';
}

function computeTooltipCoords(triggerRect, tipRect, preferred) {
  const vw = window.innerWidth;
  const vh = window.innerHeight;

  const fits = {
    top: triggerRect.top - OFFSET_PX - tipRect.height >= VIEWPORT_GUTTER_PX,
    bottom:
      triggerRect.bottom + OFFSET_PX + tipRect.height <=
      vh - VIEWPORT_GUTTER_PX,
    left: triggerRect.left - OFFSET_PX - tipRect.width >= VIEWPORT_GUTTER_PX,
    right:
      triggerRect.right + OFFSET_PX + tipRect.width <= vw - VIEWPORT_GUTTER_PX,
  };

  const orderMap = {
    top: ['top', 'bottom', 'right', 'left'],
    bottom: ['bottom', 'top', 'right', 'left'],
    left: ['left', 'right', 'top', 'bottom'],
    right: ['right', 'left', 'top', 'bottom'],
  };
  const candidates = orderMap[preferred] || orderMap.top;
  const side = candidates.find((c) => fits[c]) || preferred;

  let top = 0;
  let left = 0;

  if (side === 'top') {
    top = triggerRect.top - tipRect.height - OFFSET_PX;
    left = triggerRect.left + (triggerRect.width - tipRect.width) / 2;
  } else if (side === 'bottom') {
    top = triggerRect.bottom + OFFSET_PX;
    left = triggerRect.left + (triggerRect.width - tipRect.width) / 2;
  } else if (side === 'left') {
    top = triggerRect.top + (triggerRect.height - tipRect.height) / 2;
    left = triggerRect.left - tipRect.width - OFFSET_PX;
  } else {
    top = triggerRect.top + (triggerRect.height - tipRect.height) / 2;
    left = triggerRect.right + OFFSET_PX;
  }

  const maxLeft = Math.max(
    VIEWPORT_GUTTER_PX,
    vw - tipRect.width - VIEWPORT_GUTTER_PX
  );
  const maxTop = Math.max(
    VIEWPORT_GUTTER_PX,
    vh - tipRect.height - VIEWPORT_GUTTER_PX
  );

  return {
    side,
    left: Math.round(Math.min(Math.max(left, VIEWPORT_GUTTER_PX), maxLeft)),
    top: Math.round(Math.min(Math.max(top, VIEWPORT_GUTTER_PX), maxTop)),
  };
}

export function Tooltip({
  content,
  placement = 'top',
  toggleOnClick = false,
  disabled = false,
  children,
}) {
  const tooltipId = useId();
  const triggerRef = useRef(null);
  const tooltipRef = useRef(null);
  const openTimerRef = useRef(null);
  const closeTimerRef = useRef(null);
  const pointerInsideTipRef = useRef(false);
  const lastPointerTypeRef = useRef('mouse');

  const [isOpen, setIsOpen] = useState(false);
  const [resolvedSide, setResolvedSide] = useState(placement);

  const instanceRef = useRef(null);

  const clearTimers = useCallback(() => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const hideNow = useCallback(
    (startCooldown = true) => {
      clearTimers();
      setIsOpen((prev) => {
        if (prev && startCooldown) {
          warmUntilMs = performance.now() + WARM_COOLDOWN_MS;
        }
        return false;
      });
      if (activeTooltipInstance === instanceRef.current) {
        activeTooltipInstance = null;
      }
    },
    [clearTimers]
  );

  const openNow = useCallback(() => {
    clearTimers();
    if (
      activeTooltipInstance &&
      activeTooltipInstance !== instanceRef.current
    ) {
      activeTooltipInstance.forceClose();
    }
    activeTooltipInstance = instanceRef.current;
    setIsOpen(true);
  }, [clearTimers]);

  instanceRef.current = {
    forceClose: () => {
      clearTimers();
      pointerInsideTipRef.current = false;
      setIsOpen(false);
    },
  };

  const scheduleOpen = useCallback(
    (delayMs) => {
      clearTimers();
      if (disabled || !content) return;
      const effectiveDelay =
        delayMs > 0 && isTooltipGroupWarm() ? 0 : delayMs;
      if (effectiveDelay <= 0) {
        openNow();
        return;
      }
      openTimerRef.current = window.setTimeout(() => {
        openTimerRef.current = null;
        openNow();
      }, effectiveDelay);
    },
    [clearTimers, disabled, content, openNow]
  );

  const scheduleClose = useCallback(() => {
    clearTimers();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      if (!pointerInsideTipRef.current) {
        hideNow(true);
      }
    }, HOVER_CLOSE_GRACE_MS);
  }, [clearTimers, hideNow]);

  const updatePosition = useCallback(() => {
    const triggerEl = triggerRef.current;
    const tipEl = tooltipRef.current;
    if (!triggerEl || !tipEl) return;

    const triggerRect = triggerEl.getBoundingClientRect();
    if (triggerRect.width === 0 && triggerRect.height === 0) return;

    const tipRect = tipEl.getBoundingClientRect();
    const { side, left, top } = computeTooltipCoords(
      triggerRect,
      tipRect,
      placement
    );
    tipEl.style.left = `${left}px`;
    tipEl.style.top = `${top}px`;
    setResolvedSide(side);
  }, [placement]);

  // Promote/demote via native Top-Layer Popover API and compute exact viewport
  // geometry before the browser paints the visible tooltip frame.
  useLayoutEffect(() => {
    const tipEl = tooltipRef.current;
    if (!tipEl) return undefined;

    if (isOpen) {
      if (supportsNativePopover(tipEl)) {
        try {
          if (!tipEl.matches(':popover-open')) {
            tipEl.showPopover();
          }
        } catch {
          // Fallback to fixed positioning if showPopover throws while detached.
        }
      }
      updatePosition();
      return undefined;
    }

    if (supportsNativePopover(tipEl)) {
      const delay = REDUCED_MOTION_QUERY?.matches ? 0 : FADE_OUT_MS;
      const hideId = window.setTimeout(() => {
        try {
          if (tipEl.matches(':popover-open')) {
            tipEl.hidePopover();
          }
        } catch {
          // Ignore if already hidden or detached.
        }
      }, delay);
      return () => window.clearTimeout(hideId);
    }

    return undefined;
  }, [isOpen, content, updatePosition]);

  // Reposition on scroll/resize (passive + rAF-coalesced) and support WCAG 2.2
  // 1.4.13 Escape dismissal (plus outside tap dismissal for touch toggletips).
  useEffect(() => {
    if (!isOpen) return undefined;

    let repositionRafId = null;
    const handleReposition = () => {
      if (repositionRafId !== null) return;
      repositionRafId = window.requestAnimationFrame(() => {
        repositionRafId = null;
        updatePosition();
      });
    };
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        // WHY: Stop propagation so pressing Escape to dismiss a tooltip inside
        // a native `<dialog>` closes the tooltip first without closing the modal.
        event.preventDefault();
        event.stopPropagation();
        hideNow();
      }
    };
    const handlePointerDownOutside = (event) => {
      const target = event.target;
      if (
        !triggerRef.current?.contains(target) &&
        !tooltipRef.current?.contains(target)
      ) {
        hideNow();
      }
    };

    window.addEventListener('scroll', handleReposition, {
      capture: true,
      passive: true,
    });
    window.addEventListener('resize', handleReposition, { passive: true });
    document.addEventListener('keydown', handleKeyDown, true);
    document.addEventListener('pointerdown', handlePointerDownOutside, true);

    return () => {
      if (repositionRafId !== null) {
        window.cancelAnimationFrame(repositionRafId);
      }
      window.removeEventListener('scroll', handleReposition, true);
      window.removeEventListener('resize', handleReposition);
      document.removeEventListener('keydown', handleKeyDown, true);
      document.removeEventListener(
        'pointerdown',
        handlePointerDownOutside,
        true
      );
    };
  }, [isOpen, updatePosition, hideNow]);

  useEffect(() => {
    if (disabled || !content) {
      hideNow();
    }
  }, [disabled, content, hideNow]);

  useEffect(() => {
    return () => {
      clearTimers();
      if (activeTooltipInstance === instanceRef.current) {
        activeTooltipInstance = null;
      }
    };
  }, [clearTimers]);

  if (!isValidElement(children)) {
    return children;
  }

  if (!content || disabled) {
    return children;
  }

  // Avoid duplicate screen-reader announcements when the tooltip text repeats
  // the trigger's own `aria-label` (per WAI-ARIA / modern-web-guidance).
  const childAriaLabel = children.props['aria-label'];
  const repeatsAccessibleName =
    Boolean(childAriaLabel) &&
    normalizeText(childAriaLabel) === normalizeText(content);

  const existingDescribedBy = children.props['aria-describedby'];
  const describedBy = repeatsAccessibleName
    ? existingDescribedBy
    : [existingDescribedBy, tooltipId].filter(Boolean).join(' ') || undefined;

  const triggerProps = {
    ref: mergeRefs(children.ref, triggerRef),
    'aria-describedby': describedBy,
    // Suppress duplicate browser-native `title` tooltip when wrapped.
    title: undefined,
    onPointerDown: (event) => {
      lastPointerTypeRef.current = event.pointerType || 'mouse';
      children.props.onPointerDown?.(event);
    },
    onPointerEnter: (event) => {
      if (event.pointerType !== 'touch') {
        scheduleOpen(HOVER_OPEN_DELAY_MS);
      }
      children.props.onPointerEnter?.(event);
    },
    onPointerLeave: (event) => {
      if (event.pointerType !== 'touch') {
        scheduleClose();
      }
      children.props.onPointerLeave?.(event);
    },
    onFocus: (event) => {
      // Show immediately on keyboard focus; skip synthetic focus after touch tap
      // unless this trigger explicitly toggles on click.
      const isKeyboardFocus =
        typeof event.target?.matches === 'function'
          ? event.target.matches(':focus-visible')
          : lastPointerTypeRef.current !== 'touch';
      if (isKeyboardFocus) {
        scheduleOpen(0);
      }
      children.props.onFocus?.(event);
    },
    onBlur: (event) => {
      hideNow();
      children.props.onBlur?.(event);
    },
    onClick: (event) => {
      if (toggleOnClick) {
        if (isOpen) {
          hideNow(false);
        } else {
          openNow();
        }
      } else if (lastPointerTypeRef.current === 'touch') {
        hideNow(false);
      }
      children.props.onClick?.(event);
    },
  };

  if (toggleOnClick && children.props['aria-expanded'] === undefined) {
    triggerProps['aria-expanded'] = isOpen;
  }

  return (
    <>
      {cloneElement(children, triggerProps)}
      <div
        ref={tooltipRef}
        id={tooltipId}
        role='tooltip'
        popover='manual'
        data-state={isOpen ? 'open' : 'closed'}
        data-side={resolvedSide}
        className='AppTooltip'
        onPointerEnter={() => {
          pointerInsideTipRef.current = true;
          clearTimers();
        }}
        onPointerLeave={() => {
          pointerInsideTipRef.current = false;
          scheduleClose();
        }}
      >
        {content}
      </div>
    </>
  );
}

export default Tooltip;
