/*
 * Latency Lab Modal: Unbiased 1-vs-1 Simultaneous Telemetry Instrument
 * ---------------------------------------------------------------------------
 * Native top-layer <dialog> racing Local Storage (RAM/IndexedDB), Cloudflare
 * R2 Edge CDN (`v1/dates/YYYY-MM-DD.json`), and NASA WordPress Origin side by
 * side for one exact calendar date. Uses W3C Resource Timing network duration,
 * explicit byte provenance (`wire` vs `decoded`), a zero-React-render rAF
 * chronometer, and one unified <RaceLane> component.
 */

import React, {
  memo,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import {
  EDGE_ARCHIVE_NDJSON_URL,
  clearAllClientCaches,
  clearPerformanceTimingBuffer,
  fetchApodByDate,
  fetchEdgeDate,
  fetchLocalDate,
  getValidApodYears,
} from '../api/apod';
import { syncFullArchiveToLocal } from '../api/localArchive';
import { getDaysInMonth } from './BirthdayForm';
import {
  FloppyDiskIcon,
  GlobeIcon,
  TelescopeIcon,
} from './ui/SourceIcons';
import { Tooltip } from './ui/tooltip';
import '../styles/LatencyLabModal.css';

const MONTHS = [
  { value: 1, label: '01 - Jan' },
  { value: 2, label: '02 - Feb' },
  { value: 3, label: '03 - Mar' },
  { value: 4, label: '04 - Apr' },
  { value: 5, label: '05 - May' },
  { value: 6, label: '06 - Jun' },
  { value: 7, label: '07 - Jul' },
  { value: 8, label: '08 - Aug' },
  { value: 9, label: '09 - Sep' },
  { value: 10, label: '10 - Oct' },
  { value: 11, label: '11 - Nov' },
  { value: 12, label: '12 - Dec' },
];

function PlayRaceIcon() {
  return (
    <svg width='13' height='13' viewBox='0 0 24 24' fill='currentColor' aria-hidden='true'>
      <polygon points='6 4 20 12 6 20 6 4' />
    </svg>
  );
}

function ShuffleDateIcon() {
  return (
    <svg width='14' height='14' viewBox='0 0 24 24' fill='none' stroke='currentColor' strokeWidth='2' strokeLinecap='round' strokeLinejoin='round' aria-hidden='true'>
      <polyline points='16 3 21 3 21 8' />
      <line x1='4' y1='20' x2='21' y2='3' />
      <polyline points='21 16 21 21 16 21' />
      <line x1='15' y1='15' x2='21' y2='21' />
      <line x1='4' y1='4' x2='9' y2='9' />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='currentColor' strokeWidth='2' strokeLinecap='round' strokeLinejoin='round' aria-hidden='true'>
      <line x1='18' y1='6' x2='6' y2='18' />
      <line x1='6' y1='6' x2='18' y2='18' />
    </svg>
  );
}

function ChevronIcon() {
  return (
    <svg
      className='LatencyQA-chevron'
      width='14'
      height='14'
      viewBox='0 0 24 24'
      fill='none'
      stroke='currentColor'
      strokeWidth='2'
      strokeLinecap='round'
      strokeLinejoin='round'
      aria-hidden='true'
    >
      <polyline points='9 18 15 12 9 6' />
    </svg>
  );
}

function QaItem({ question, children }) {
  return (
    <details className='LatencyQA'>
      <summary className='LatencyQA-summary'>
        <ChevronIcon />
        <span className='LatencyQA-tag instrument-badge'>Q</span>
        <span className='LatencyQA-question'>{question}</span>
      </summary>
      <div className='LatencyQA-answer'>{children}</div>
    </details>
  );
}

function formatMs(ms) {
  if (ms === null || ms === undefined || Number.isNaN(ms)) return '—';
  if (ms < 1) return `${ms.toFixed(2)} ms`;
  if (ms < 10) return `${ms.toFixed(1)} ms`;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

function formatByteQuantity(bytes) {
  if (bytes === null || bytes === undefined) return '—';
  if (bytes === 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function formatBytesWithProvenance(bytesObj, encoding = null) {
  if (!bytesObj || bytesObj.value === null || bytesObj.value === undefined) {
    return '—';
  }
  if (bytesObj.kind === 'cache') {
    return '0 B (browser cache)';
  }
  if (bytesObj.kind === 'unknown') {
    return 'WIRE HIDDEN';
  }
  const qty = formatByteQuantity(bytesObj.value);
  if (bytesObj.kind === 'decoded') {
    return `≈ ${qty} decoded (wire hidden)`;
  }
  if (bytesObj.value === 0) {
    return '0 B WIRE';
  }
  return encoding ? `${qty} ${encoding} wire` : `${qty} wire`;
}

function countRecordWords(record) {
  if (!record?.explanation) return 0;
  const trimmed = record.explanation.trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

function getPerceptionZone(ms) {
  if (ms === null || ms === undefined) return { id: 'pending', label: 'IDLE' };
  if (ms <= 16.7) return { id: 'instant', label: 'INSTANT' };
  if (ms <= 100) return { id: 'fluid', label: 'SPEED OF THOUGHT' };
  if (ms <= 300) return { id: 'noticeable', label: 'NOTICEABLE' };
  if (ms <= 1000) return { id: 'sluggish', label: 'HESITATION' };
  return { id: 'slow', label: 'BREAKS FLOW' };
}

function resolveInitialYear(month, day, preferredYear) {
  const valid = getValidApodYears(month, day);
  if (preferredYear && valid.includes(preferredYear)) return preferredYear;
  return valid[0] || 2026;
}

function createInitialLane(id, requests = 1) {
  return {
    id,
    status: 'running', // 'running' | 'done' | 'empty' | 'error'
    elapsedMs: null,
    requests,
    bytes: { value: null, kind: 'unknown' },
    encoding: null,
    record: null,
    wordCount: 0,
    meta: {},
  };
}

function createEmptyRace() {
  return {
    local: {
      ...createInitialLane('local', 0),
      bytes: { value: 0, kind: 'wire' },
      meta: { storageTier: null },
    },
    edge: {
      ...createInitialLane('edge', 1),
      meta: { edgePop: null, cfCacheStatus: null, ttfbMs: null },
    },
    origin: {
      ...createInitialLane('origin', 1),
      bytes: { value: 0, kind: 'wire' },
      meta: {},
    },
  };
}

function getLaneBadge(lane) {
  if (lane.status === 'done') return getPerceptionZone(lane.elapsedMs);
  if (lane.status === 'empty') {
    return {
      id: 'pending',
      label: lane.id === 'local' ? 'NOT CACHED' : '404 / EMPTY',
    };
  }
  if (lane.status === 'error') return { id: 'slow', label: 'ERROR' };
  return {
    id: 'pending',
    label: lane.id === 'local' ? 'READING' : 'FETCHING',
  };
}

/*
 * Unified RaceLane component rendering Local, Edge CDN, and NASA Origin from
 * one shared contract. Live elapsed time updates directly via `clockRef`
 * inside rAF so the lane never re-renders at 60 fps during an active race.
 */
const RaceLane = memo(function RaceLane({
  lane,
  clockRef,
  localArchiveStats,
  syncProgress,
  onSyncFullArchive,
}) {
  const { id } = lane;
  const badge = getLaneBadge(lane);

  const headerConfig = (() => {
    if (id === 'local') {
      const storageTier =
        lane.meta.storageTier && lane.meta.storageTier !== 'NONE'
          ? lane.meta.storageTier
          : 'IDB';
      return {
        name: 'LOCAL STORAGE',
        subtitle: `BROWSER ${storageTier} · 0 HTTP`,
        subtitleTooltip:
          storageTier === 'RAM'
            ? "Read directly from your browser's active memory (RAM) with zero network requests."
            : "IDB stands for IndexedDB, your browser's built-in local database on disk—zero network requests required.",
        Icon: FloppyDiskIcon,
        ariaLabel: 'Local Browser Storage Lane',
      };
    }
    if (id === 'edge') {
      const pop = lane.meta.edgePop;
      const cacheStatus = lane.meta.cfCacheStatus;
      const popLabel = pop
        ? `${pop} POP · ${cacheStatus || 'CDN'}`
        : 'CLOUDFLARE EDGE · 1 HTTP';
      const statusDetail =
        cacheStatus === 'HIT'
          ? 'HIT means it was already cached there.'
          : cacheStatus === 'MISS'
            ? 'MISS means it pulled from R2 storage and cached a copy.'
            : 'POP means Point of Presence (a nearby edge data center).';
      return {
        name: 'EDGE CDN (R2)',
        subtitle: popLabel,
        subtitleTooltip: pop
          ? `${pop} is the airport code for the nearby Cloudflare data center (POP) that served this request. ${statusDetail}`
          : 'Pre-built static JSON served from a nearby Cloudflare edge server in one HTTP request.',
        Icon: GlobeIcon,
        ariaLabel: 'Cloudflare R2 Edge CDN Lane',
      };
    }
    return {
      name: 'NASA ORIGIN',
      subtitle: 'SCIENCE.NASA.GOV · 1 HTTP',
      subtitleTooltip:
        "Live JSON fetched directly from NASA's science.nasa.gov API over one HTTP request.",
      Icon: TelescopeIcon,
      ariaLabel: 'NASA Origin API Lane',
    };
  })();

  const { Icon } = headerConfig;

  const requestsLabel =
    id === 'local'
      ? '0 HTTP'
      : id === 'edge'
        ? '1 HTTP'
        : `${Math.max(1, lane.requests)} HTTP`;

  const thirdStatLabel = lane.record
    ? `${lane.wordCount.toLocaleString()} WORDS`
    : id === 'local'
      ? `${localArchiveStats.shardCount}/366 SHARDS`
      : lane.status === 'running'
        ? 'LOADING'
        : '0 WORDS';

  const clockText =
    lane.status === 'done'
      ? formatMs(lane.elapsedMs)
      : lane.status === 'empty'
        ? id === 'local'
          ? 'NOT CACHED'
          : '404'
        : lane.status === 'error'
          ? 'ERROR'
          : '0 ms';

  return (
    <section
      className={`LatencyLane LatencyLane--${id}`}
      aria-label={headerConfig.ariaLabel}
    >
      <div className='LatencyLane-head'>
        <div className='LatencyLane-title-row'>
          <span className={`LatencyLane-icon LatencyLane-icon--${id}`}>
            <Icon />
          </span>
          <div>
            <h2 className='LatencyLane-name'>{headerConfig.name}</h2>
            {headerConfig.subtitleTooltip ? (
              <Tooltip
                content={headerConfig.subtitleTooltip}
                placement='bottom'
                toggleOnClick
              >
                <button
                  type='button'
                  className='LatencyLane-sub LatencyLane-sub--hint instrument-badge'
                >
                  {headerConfig.subtitle}
                </button>
              </Tooltip>
            ) : (
              <p className='LatencyLane-sub instrument-badge'>
                {headerConfig.subtitle}
              </p>
            )}
          </div>
        </div>
        <span
          className={`LatencyLane-pill LatencyLane-pill--${badge.id} instrument-badge`}
        >
          {badge.label}
        </span>
      </div>

      <div className='LatencyLane-clock-block'>
        <strong ref={clockRef} className='LatencyLane-clock numeric-readout'>
          {clockText}
        </strong>
        <div className='LatencyLane-stats instrument-badge'>
          <span>{requestsLabel}</span>
          <span>{formatBytesWithProvenance(lane.bytes, lane.encoding)}</span>
          <span>{thirdStatLabel}</span>
        </div>
      </div>

      <div className='LatencyLane-feed'>
        {!lane.record ? (
          <div className='LatencyLane-empty'>
            {id === 'local' && lane.status === 'empty' ? (
              <>
                <p>
                  Not cached locally yet. <strong>EDGE CDN</strong> just saved a
                  copy to IndexedDB for next time—click{' '}
                  <strong>RUN LIVE RACE</strong> again or stream all 366 shards
                  once (~5 MB).
                </p>
                <button
                  type='button'
                  className='LatencyModal-btn LatencyModal-btn--subtle instrument-badge'
                  onClick={onSyncFullArchive}
                  disabled={Boolean(syncProgress)}
                >
                  SYNC ALL 366 SHARDS (~5 MB)
                </button>
              </>
            ) : lane.status === 'empty' ? (
              <p>
                {id === 'edge'
                  ? 'Edge returned 404 (this date may not have been ingested by the 06:15 UTC cron yet).'
                  : 'NASA Origin returned 404 for this date.'}
              </p>
            ) : lane.status === 'error' ? (
              <p>{lane.meta.error || 'Request failed.'}</p>
            ) : (
              <p>
                {id === 'edge'
                  ? 'Fetching pre-built JSON from Cloudflare edge…'
                  : id === 'origin'
                    ? 'Waiting on response from science.nasa.gov…'
                    : 'Reading local IndexedDB…'}
              </p>
            )}
          </div>
        ) : (
          <article className='LatencyFeed-item'>
            <div className='LatencyFeed-item-head instrument-badge'>
              <span className='LatencyFeed-year'>{lane.record.date}</span>
              <span
                className={`LatencyFeed-time ${
                  id === 'origin' ? 'LatencyFeed-time--origin' : ''
                }`}
              >
                {formatMs(lane.elapsedMs)}
              </span>
            </div>
            <h3 className='LatencyFeed-title'>{lane.record.title}</h3>
            <p className='LatencyFeed-prose'>{lane.record.explanation}</p>
          </article>
        )}
      </div>
    </section>
  );
});

function LatencyLabModal({
  isOpen,
  onClose,
  initialDate,
  initialYear,
  localArchiveStats,
  onRefreshLocalStats,
  onSyncComplete,
}) {
  const titleId = useId();
  const dialogRef = useRef(null);
  const wasOpenRef = useRef(false);
  const raceControllerRef = useRef(null);
  const syncControllerRef = useRef(null);
  const rafIdRef = useRef(null);

  // Direct DOM refs for the 3 chronometers (zero React re-renders per frame).
  const localClockRef = useRef(null);
  const edgeClockRef = useRef(null);
  const originClockRef = useRef(null);
  const runningClockStateRef = useRef({
    startedAtMs: 0,
    local: false,
    edge: false,
    origin: false,
  });

  const [labDate, setLabDate] = useState(() => {
    const base = initialDate || { month: 7, day: 20 };
    return {
      month: base.month,
      day: base.day,
      year: resolveInitialYear(base.month, base.day, initialYear),
    };
  });

  const validYearsForDay = getValidApodYears(labDate.month, labDate.day);

  const [race, setRace] = useState(() => createEmptyRace());
  const [syncProgress, setSyncProgress] = useState(null);

  const isRacing =
    race.local.status === 'running' ||
    race.edge.status === 'running' ||
    race.origin.status === 'running';

  const stopLiveClock = useCallback(() => {
    if (rafIdRef.current !== null) {
      window.cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!isRacing) {
      stopLiveClock();
    }
  }, [isRacing, stopLiveClock]);

  const startRace = useCallback(
    (month, day, year) => {
      raceControllerRef.current?.abort();
      stopLiveClock();
      clearPerformanceTimingBuffer();

      const controller = new AbortController();
      const { signal } = controller;
      raceControllerRef.current = controller;

      const allYears = getValidApodYears(month, day);
      const safeYear = allYears.includes(year) ? year : allYears[0];

      setRace(createEmptyRace());

      const t0 = performance.now();
      runningClockStateRef.current = {
        startedAtMs: t0,
        local: true,
        edge: true,
        origin: true,
      };

      // Drive live stopwatches directly via DOM textContent inside rAF so
      // 60 fps clock ticks never contend with fetch callbacks on the main thread.
      const tickClock = () => {
        if (signal.aborted) return;
        const state = runningClockStateRef.current;
        if (!state.local && !state.edge && !state.origin) {
          rafIdRef.current = null;
          return;
        }
        const elapsedText = formatMs(performance.now() - state.startedAtMs);
        if (state.local && localClockRef.current) {
          localClockRef.current.textContent = elapsedText;
        }
        if (state.edge && edgeClockRef.current) {
          edgeClockRef.current.textContent = elapsedText;
        }
        if (state.origin && originClockRef.current) {
          originClockRef.current.textContent = elapsedText;
        }
        rafIdRef.current = window.requestAnimationFrame(tickClock);
      };
      rafIdRef.current = window.requestAnimationFrame(tickClock);

      // LANE 1: LOCAL (Browser RAM / IndexedDB — 0 HTTP)
      fetchLocalDate(safeYear, month, day)
        .then(({ hit, record, telemetry }) => {
          if (signal.aborted) return;
          runningClockStateRef.current.local = false;
          setRace((prev) => ({
            ...prev,
            local: {
              ...prev.local,
              status: hit && record ? 'done' : 'empty',
              elapsedMs: telemetry.elapsedMs,
              requests: 0,
              bytes: telemetry.bytes,
              record: hit && record ? record : null,
              wordCount: hit && record ? countRecordWords(record) : 0,
              meta: { storageTier: telemetry.storageTier },
            },
          }));
        })
        .catch(() => {
          if (signal.aborted) return;
          runningClockStateRef.current.local = false;
          setRace((prev) => ({
            ...prev,
            local: { ...prev.local, status: 'empty' },
          }));
        });

      // LANE 2: EDGE CDN (Cloudflare R2 — `v1/dates/YYYY-MM-DD.json`)
      fetchEdgeDate(safeYear, month, day, {
        signal,
        bypassBrowserCache: true,
      })
        .then(({ record, notFound, persistPromise, telemetry }) => {
          if (signal.aborted) return;
          runningClockStateRef.current.edge = false;
          const missing = Boolean(notFound || !record);
          setRace((prev) => ({
            ...prev,
            edge: {
              ...prev.edge,
              status: missing ? 'empty' : 'done',
              elapsedMs: telemetry.elapsedMs,
              requests: telemetry.requests,
              bytes: telemetry.bytes,
              encoding: telemetry.encoding,
              record: missing ? null : record,
              wordCount: missing ? 0 : countRecordWords(record),
              meta: {
                edgePop: telemetry.edgePop,
                cfCacheStatus: telemetry.cfCacheStatus,
                ttfbMs: telemetry.ttfbMs,
              },
            },
          }));
          persistPromise?.then(() => onRefreshLocalStats?.());
        })
        .catch((err) => {
          if (err?.name === 'AbortError' || signal.aborted) return;
          runningClockStateRef.current.edge = false;
          setRace((prev) => ({
            ...prev,
            edge: {
              ...prev.edge,
              status: 'error',
              elapsedMs: performance.now() - t0,
              meta: { ...prev.edge.meta, error: 'Edge object unreachable' },
            },
          }));
        });

      // LANE 3: NASA ORIGIN (WordPress REST API — 1 HTTP)
      (async () => {
        let totalBytes = 0;
        let totalRequests = 0;
        let networkDurationMs = 0;
        let sawDecodedFallback = false;
        let sawUnknownBytes = false;

        try {
          const record = await fetchApodByDate(safeYear, month, day, {
            signal,
            bypassCache: true,
            priority: 'high',
            onResponseMetrics: ({ bytes, byteKind, requests, durationMs }) => {
              totalBytes += bytes;
              totalRequests += requests;
              networkDurationMs += durationMs || 0;
              if (byteKind === 'decoded') {
                sawDecodedFallback = true;
              } else if (byteKind === 'unknown') {
                sawUnknownBytes = true;
              }
            },
          });

          if (signal.aborted) return;
          runningClockStateRef.current.origin = false;

          const byteKind = sawDecodedFallback
            ? 'decoded'
            : totalBytes === 0 && sawUnknownBytes
              ? 'unknown'
              : 'wire';
          const finishMs =
            networkDurationMs > 0 ? networkDurationMs : performance.now() - t0;

          setRace((prev) => ({
            ...prev,
            origin: {
              ...prev.origin,
              status: record ? 'done' : 'empty',
              elapsedMs: finishMs,
              requests: totalRequests || 1,
              bytes: { value: totalBytes, kind: byteKind },
              record: record || null,
              wordCount: record ? countRecordWords(record) : 0,
            },
          }));
        } catch (err) {
          if (err?.name === 'AbortError' || signal.aborted) return;
          runningClockStateRef.current.origin = false;
          setRace((prev) => ({
            ...prev,
            origin: {
              ...prev.origin,
              status: 'error',
              elapsedMs: performance.now() - t0,
              meta: { error: 'Origin request failed' },
            },
          }));
        }
      })();
    },
    [stopLiveClock, onRefreshLocalStats]
  );

  // Sync native top-layer <dialog> strictly on `closed -> open` / `open -> closed`.
  useEffect(() => {
    const dialog = dialogRef.current;
    const wasOpen = wasOpenRef.current;
    wasOpenRef.current = isOpen;
    if (!dialog) return undefined;

    if (isOpen && !wasOpen) {
      const base = initialDate || { month: 7, day: 20 };
      const year = resolveInitialYear(base.month, base.day, initialYear);
      setLabDate({ month: base.month, day: base.day, year });
      if (!dialog.open) {
        dialog.showModal();
      }
      startRace(base.month, base.day, year);
    } else if (!isOpen && wasOpen && dialog.open) {
      dialog.close();
    }

    return undefined;
  }, [isOpen, initialDate, initialYear, startRace]);

  // Native close listener + Safari fallback for `closedby="any"` light dismiss.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return undefined;

    const handleClose = () => {
      dialog.returnValue = '';
      raceControllerRef.current?.abort();
      stopLiveClock();
      onClose?.();
    };

    dialog.addEventListener('close', handleClose);

    let cleanupFallback = null;
    if (
      typeof HTMLDialogElement !== 'undefined' &&
      !('closedBy' in HTMLDialogElement.prototype)
    ) {
      let pressedOutside = false;
      const isOutside = (e) => {
        const r = dialog.getBoundingClientRect();
        return (
          e.clientX < r.left ||
          e.clientX > r.right ||
          e.clientY < r.top ||
          e.clientY > r.bottom
        );
      };
      const onPointerDown = (e) => {
        pressedOutside = isOutside(e);
      };
      const onPointerUp = (e) => {
        if (pressedOutside && isOutside(e) && dialog.open) {
          dialog.close();
        }
        pressedOutside = false;
      };
      dialog.addEventListener('pointerdown', onPointerDown);
      dialog.addEventListener('pointerup', onPointerUp);
      cleanupFallback = () => {
        dialog.removeEventListener('pointerdown', onPointerDown);
        dialog.removeEventListener('pointerup', onPointerUp);
      };
    }

    return () => {
      dialog.removeEventListener('close', handleClose);
      cleanupFallback?.();
    };
  }, [onClose, stopLiveClock]);

  useEffect(() => {
    return () => {
      raceControllerRef.current?.abort();
      syncControllerRef.current?.abort();
      stopLiveClock();
    };
  }, [stopLiveClock]);

  const handleMonthChange = (e) => {
    const nextMonth = Number(e.target.value);
    const maxDay = getDaysInMonth(nextMonth);
    const nextDay = Math.min(labDate.day, maxDay);
    const nextYear = resolveInitialYear(nextMonth, nextDay, labDate.year);
    setLabDate({ month: nextMonth, day: nextDay, year: nextYear });
    startRace(nextMonth, nextDay, nextYear);
  };

  const handleDayChange = (e) => {
    const nextDay = Number(e.target.value);
    const nextYear = resolveInitialYear(labDate.month, nextDay, labDate.year);
    setLabDate({ month: labDate.month, day: nextDay, year: nextYear });
    startRace(labDate.month, nextDay, nextYear);
  };

  const handleYearChange = (e) => {
    const nextYear = Number(e.target.value);
    setLabDate((prev) => ({ ...prev, year: nextYear }));
    startRace(labDate.month, labDate.day, nextYear);
  };

  const handleRandomDate = () => {
    const month = Math.floor(Math.random() * 12) + 1;
    const maxDay = getDaysInMonth(month);
    const day = Math.floor(Math.random() * maxDay) + 1;
    const years = getValidApodYears(month, day);
    const year = years[Math.floor(Math.random() * years.length)] || years[0];
    setLabDate({ month, day, year });
    startRace(month, day, year);
  };

  const handleSyncFullArchive = useCallback(async () => {
    if (syncControllerRef.current) return;
    const controller = new AbortController();
    syncControllerRef.current = controller;

    try {
      const stats = await syncFullArchiveToLocal(EDGE_ARCHIVE_NDJSON_URL, {
        signal: controller.signal,
        onProgress: (p) => setSyncProgress(p),
      });
      setSyncProgress(null);
      onSyncComplete?.(stats);
      startRace(labDate.month, labDate.day, labDate.year);
    } catch (err) {
      if (err?.name !== 'AbortError') console.error(err);
      setSyncProgress(null);
    } finally {
      syncControllerRef.current = null;
    }
  }, [labDate.month, labDate.day, labDate.year, onSyncComplete, startRace]);

  const handleClearLocal = async () => {
    await clearAllClientCaches();
    onRefreshLocalStats?.();
    startRace(labDate.month, labDate.day, labDate.year);
  };

  const dayOptions = Array.from(
    { length: getDaysInMonth(labDate.month) },
    (_, i) => i + 1
  );

  const cachedTotalCount =
    localArchiveStats.shardCount + (localArchiveStats.singleDateCount || 0);

  return (
    <dialog
      ref={dialogRef}
      className='LatencyModal'
      aria-labelledby={titleId}
      {...{ closedby: 'any' }}
    >
      <div className='LatencyModal-shell'>
        <header className='LatencyModal-header'>
          <h1 id={titleId} className='LatencyModal-title'>
            Latency Lab — Measuring Distance in Milliseconds
          </h1>

          <button
            type='button'
            className='LatencyModal-close'
            onClick={() => dialogRef.current?.close()}
            aria-label='Close Latency Lab'
          >
            <CloseIcon />
          </button>
        </header>

        <div className='LatencyModal-intro'>
          <section
            className='LatencyModal-glossary'
            aria-label='Definition of latency'
          >
            <p className='LatencyGlossary-entry'>
              <dfn className='LatencyGlossary-term'>latency</dfn>{' '}
              <span className='LatencyGlossary-pos'>(n.)</span>{' '}
              <span className='LatencyGlossary-dash' aria-hidden='true'>
                —
              </span>{' '}
              A measurement of delay in a system. Network latency is the amount
              of time it takes for data to travel from one point to another
              across a network. A network with high latency will have slower
              response times, while a low-latency network will have faster
              response times.
            </p>
          </section>

          <QaItem question="Why aren't there any images in the Latency Lab?">
            <p>
              <strong>First and foremost, ethics and copyright.</strong> While
              some of these Astronomy Picture of the Day images are U.S.
              government public domain, taken by NASA telescopes, others are
              copyrighted works by independent astrophotographers who licensed
              NASA (not third-party apps) to host their photos and videos. My
              Cloudflare R2 edge storage mirrors lightweight, structured
              metadata: dates, titles, descriptions, etc. By design, it never
              re-hosts copies of anyone&apos;s photography or video.
            </p>
            <p>
              With that in mind, we can&apos;t run an honest experiment if{' '}
              <em>every</em> single one of the three data sources we&apos;ve
              carefully set up is reliant on the NASA servers hosting these
              images and videos. The only way to provide a true, accurate sense
              of how data flows from <strong>Local Storage</strong>,{' '}
              <strong>Cloudflare Edge servers</strong>, and{' '}
              <strong>NASA servers</strong> to this app is to focus on the
              lightweight, structured metadata we can actually fetch from each
              of these sources.
            </p>
          </QaItem>
        </div>

        <div className='LatencyModal-toolbar'>
          <div
            className='LatencyModal-date-group'
            role='group'
            aria-label='Race Target Date'
          >
            <select
              className='LatencyModal-select numeric-readout'
              value={labDate.month}
              onChange={handleMonthChange}
              aria-label='Race Month'
            >
              {MONTHS.map((m) => (
                <option key={m.value} value={m.value}>
                  {m.label}
                </option>
              ))}
            </select>

            <select
              className='LatencyModal-select LatencyModal-select--day numeric-readout'
              value={labDate.day}
              onChange={handleDayChange}
              aria-label='Race Day'
            >
              {dayOptions.map((d) => (
                <option key={d} value={d}>
                  {String(d).padStart(2, '0')}
                </option>
              ))}
            </select>

            <select
              className='LatencyModal-select LatencyModal-select--year numeric-readout'
              value={labDate.year}
              onChange={handleYearChange}
              aria-label='Race Year'
            >
              {validYearsForDay.map((y) => (
                <option key={y} value={y}>
                  {y}
                </option>
              ))}
            </select>

            <button
              type='button'
              className='LatencyModal-btn LatencyModal-btn--secondary instrument-badge'
              onClick={handleRandomDate}
            >
              <ShuffleDateIcon />
              <span>RANDOM</span>
            </button>

            <button
              type='button'
              autoFocus
              className='LatencyModal-btn LatencyModal-btn--primary instrument-badge'
              onClick={() =>
                startRace(labDate.month, labDate.day, labDate.year)
              }
            >
              <PlayRaceIcon />
              <span>{isRacing ? 'RESTART RACE' : 'RUN LIVE RACE'}</span>
            </button>
          </div>

          <div className='LatencyModal-run-group'>
            {!localArchiveStats.isFullArchive && !syncProgress && (
              <Tooltip
                content='Save all 31 years of APOD metadata (~5 MB) to Local Storage.'
                placement='top'
              >
                <button
                  type='button'
                  className='LatencyModal-btn LatencyModal-btn--subtle instrument-badge'
                  onClick={handleSyncFullArchive}
                >
                  SYNC 31-YR LOCAL (~5 MB)
                </button>
              </Tooltip>
            )}

            {cachedTotalCount > 0 && !syncProgress && (
              <button
                type='button'
                className='LatencyModal-btn LatencyModal-btn--ghost instrument-badge'
                onClick={handleClearLocal}
              >
                CLEAR LOCAL ({cachedTotalCount})
              </button>
            )}
          </div>
        </div>

        {syncProgress && (
          <div className='LatencyModal-sync-bar' role='status' aria-live='polite'>
            <div className='LatencyModal-sync-meta instrument-badge'>
              <span>SAVING 31-YEAR ARCHIVE TO LOCAL STORAGE</span>
              <span>
                {syncProgress.detail} ({syncProgress.percent}%)
              </span>
            </div>
            <div className='LatencyModal-sync-track'>
              <div
                className='LatencyModal-sync-fill'
                style={{ transform: `scaleX(${syncProgress.percent / 100})` }}
              />
            </div>
          </div>
        )}

        <div className='LatencyModal-arena'>
          <RaceLane
            lane={race.local}
            clockRef={localClockRef}
            localArchiveStats={localArchiveStats}
            syncProgress={syncProgress}
            onSyncFullArchive={handleSyncFullArchive}
          />
          <RaceLane
            lane={race.edge}
            clockRef={edgeClockRef}
            localArchiveStats={localArchiveStats}
            syncProgress={syncProgress}
            onSyncFullArchive={handleSyncFullArchive}
          />
          <RaceLane
            lane={race.origin}
            clockRef={originClockRef}
            localArchiveStats={localArchiveStats}
            syncProgress={syncProgress}
            onSyncFullArchive={handleSyncFullArchive}
          />
        </div>

        <footer
          className='LatencyModal-footer'
          aria-label='Human Perception Speed Scale'
        >
          <div className='LatencyModal-scale instrument-badge'>
            <span className='LatencyModal-scale-chip'>≤16 ms Instant</span>
            <span className='LatencyModal-scale-chip'>≤100 ms Speed of Thought</span>
            <span className='LatencyModal-scale-chip'>100–300 ms Noticeable</span>
            <span className='LatencyModal-scale-chip'>&gt;1,000 ms Breaks Flow</span>
          </div>
        </footer>

        <section
          className='LatencyModal-qa-section'
          aria-label='Questions and Answers'
        >
          <div className='LatencyModal-qa-list'>
            <QaItem question='If Local Storage is so much faster, why not sync the entire archive immediately on page load?'>
              <p>
                First-load speed and user bandwidth matter more than preloading
                31 years of calendar dates most visitors will never click.
                Streaming all 11,500+ records costs <code>~4.7 MB</code> over
                the wire (<code>~20 MB</code> uncompressed in IndexedDB).
                Forcing that download on arrival would stall mobile or metered
                connections and compete for bandwidth with today&apos;s NASA
                photograph.
              </p>
              <p>
                This NASA APOD Observatory uses{' '}
                <strong>lazy, demand-driven caching</strong>. It&apos;s designed
                to automatically fetch the calendar date you&apos;re viewing (
                <code>~15 KB</code> from the Edge CDN) and cache it locally.
                Every repeat visit is instant (<code>0 HTTP</code>), while
                syncing all 31 years is an explicit opt-in via{' '}
                <strong>SYNC 31-YR LOCAL (~5 MB)</strong> above.
              </p>
            </QaItem>

            <QaItem question='Why do Edge CDN and NASA Origin server responses get much faster when I re-run the same date, and why is NASA Origin occasionally faster than Edge CDN?'>
              <p>
                In short, <strong>pull-through edge caching</strong>. When you
                click <strong>RANDOM</strong>, the nearest Cloudflare edge
                server probably doesn&apos;t have that file in its local cache
                yet (<code>MISS</code>), so it pulls the pre-built static JSON
                from my R2 storage bucket. NASA&apos;s own edge cache (WordPress
                VIP) will also likely miss and has to run WordPress/PHP plus a
                database query to fetch the relevant data.
              </p>
              <p>
                If you immediately click <strong>RUN LIVE RACE</strong> on the
                same date, both caches should be warm: the Edge CDN drops to a
                local POP <code>HIT</code> (<code>~40–60 ms</code>), and
                NASA&apos;s short-lived cache layers produce a meaningfully
                faster response. While both caches are hot, you&apos;re racing
                two nearby global CDNs head-to-head, so whichever edge server
                sits closer to your ISP can win by a few milliseconds. Click{' '}
                <strong>RANDOM</strong> (or wait a couple of minutes for
                NASA&apos;s caches to cool) to see the cold-miss gap return.
              </p>
            </QaItem>

            <QaItem
              question={`Why is there an airport code (e.g., ${
                race.edge.meta.edgePop || 'DFW'
              }) under Edge CDN, and what does POP · HIT mean?`}
            >
              <p>
                Every Cloudflare response includes a{' '}
                <strong>3-letter IATA airport code</strong> associated with the
                physical data center that answered your browser (e.g.,{' '}
                <code>DFW</code>, <code>ORD</code>, <code>LHR</code>, or{' '}
                <code>NRT</code>). Naming data centers after nearby airports is
                a decades-old Internet tradition shared by Cloudflare, AWS,
                Google, and even NASA&apos;s own web servers because airport
                codes are globally unique and immediately tell engineers where
                on Earth a packet traveled.
              </p>
              <p>
                <strong>POP</strong> stands for{' '}
                <strong>Point of Presence</strong>—one of the 300+
                Cloudflare-managed neighborhood edge data centers around the
                world. Using a routing technique called <strong>Anycast</strong>
                , one web address automatically steers your device to the
                closest healthy POP instead of sending your request across the
                country. <strong>HIT</strong> means that nearby POP already had
                a cached copy ready in memory; <strong>MISS</strong> means it
                was the first recent request at that POP, so it fetched the
                static file from my R2 storage bucket and saved a copy locally
                for the next 24 hours.
              </p>
            </QaItem>
          </div>
        </section>
      </div>
    </dialog>
  );
}

export default LatencyLabModal;
