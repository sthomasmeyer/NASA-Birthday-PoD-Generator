import React, { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { readImageResourceDuration, sanitizeCredit } from '../api/apod';
import {
  FloppyDiskIcon,
  GlobeIcon,
  TelescopeIcon,
} from './ui/SourceIcons';
import { Tooltip } from './ui/tooltip';
import '../styles/PoDListItem.css';

// WHY: Track already-viewed hero media URLs in a bounded Set so revisiting an
// image in the same session honestly reports `CACHED` instead of pretending
// NASA's servers answered in `<1 ms`.
const MAX_VIEWED_MEDIA = 256;
const BROWSER_CACHE_THRESHOLD_MS = 10;
const viewedMediaUrls = new Set();

function recordViewedMedia(url) {
  if (!url) return;
  if (viewedMediaUrls.has(url)) return;
  if (viewedMediaUrls.size >= MAX_VIEWED_MEDIA) {
    const oldest = viewedMediaUrls.values().next().value;
    if (oldest !== undefined) viewedMediaUrls.delete(oldest);
  }
  viewedMediaUrls.add(url);
}

function formatTelemetryMs(ms) {
  if (ms === null || ms === undefined || Number.isNaN(ms)) return '…';
  if (ms < 1) return '<1 ms';
  if (ms < 10) return `${ms.toFixed(1)} ms`;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

/*
 * StageImage — Keyed Hero Frame With Doherty-Threshold Loading State
 * ---------------------------------------------------------------------------
 * Mounted with `key={pod.imageUrl}` so switching years unmounts the previous
 * year's `<img>` immediately instead of letting the browser keep painting a
 * stale photo while NASA's image CDN delivers the next frame. Warm/preloaded
 * images flip to `loaded` synchronously before first paint via `useLayoutEffect`.
 */
function StageImage({ src, alt, date, onMeasured }) {
  const imgRef = useRef(null);
  const startMsRef = useRef(performance.now());
  const reportedRef = useRef(false);
  const [status, setStatus] = useState('loading');

  useLayoutEffect(() => {
    const img = imgRef.current;
    if (img && img.complete && img.naturalWidth > 0) {
      setStatus('loaded');
      if (!reportedRef.current) {
        reportedRef.current = true;
        const alreadyViewed = viewedMediaUrls.has(src);
        const resourceMs = alreadyViewed ? null : readImageResourceDuration(src);
        recordViewedMedia(src);
        if (
          !alreadyViewed &&
          resourceMs !== null &&
          resourceMs >= BROWSER_CACHE_THRESHOLD_MS
        ) {
          onMeasured?.({ src, elapsedMs: resourceMs, mode: 'preloaded' });
        } else {
          onMeasured?.({ src, elapsedMs: null, mode: 'cached' });
        }
      }
    }
  }, [src, onMeasured]);

  if (status === 'error') {
    return (
      <div className='PoDListItem-stage--empty instrument-badge'>
        IMAGE UNAVAILABLE // VIEW ON NASA ARCHIVE BELOW
      </div>
    );
  }

  return (
    <div className='PoDListItem-image-wrapper'>
      {status === 'loading' && (
        <span
          className='PoDListItem-image-status instrument-badge'
          aria-live='polite'
        >
          ACQUIRING IMAGERY // {date}
        </span>
      )}
      <img
        ref={imgRef}
        src={src}
        alt={alt}
        decoding='async'
        className={status === 'loaded' ? 'is-loaded' : 'is-loading'}
        onLoad={() => {
          setStatus('loaded');
          if (!reportedRef.current) {
            reportedRef.current = true;
            const alreadyViewed = viewedMediaUrls.has(src);
            const mountElapsed = Math.max(
              0.1,
              performance.now() - startMsRef.current
            );
            const resourceMs = readImageResourceDuration(src);
            const trueElapsed =
              resourceMs !== null && resourceMs > mountElapsed
                ? resourceMs
                : mountElapsed;
            recordViewedMedia(src);
            if (alreadyViewed || trueElapsed < BROWSER_CACHE_THRESHOLD_MS) {
              onMeasured?.({ src, elapsedMs: null, mode: 'cached' });
            } else {
              onMeasured?.({
                src,
                elapsedMs: trueElapsed,
                mode:
                  resourceMs !== null && resourceMs > mountElapsed + 20
                    ? 'preloaded'
                    : 'live',
              });
            }
          }
        }}
        onError={() => setStatus('error')}
        {...{ fetchpriority: 'high' }}
      />
    </div>
  );
}

function StageVideo({ src, poster, onMeasured }) {
  const startMsRef = useRef(performance.now());
  const reportedRef = useRef(false);

  const reportReady = () => {
    if (reportedRef.current) return;
    reportedRef.current = true;
    const elapsed = Math.max(0.1, performance.now() - startMsRef.current);
    onMeasured?.({
      src,
      elapsedMs: elapsed < BROWSER_CACHE_THRESHOLD_MS ? null : elapsed,
      mode: elapsed < BROWSER_CACHE_THRESHOLD_MS ? 'cached' : 'live',
    });
  };

  return (
    <div className='PoDListItem-video-wrapper'>
      <video
        controls
        preload='metadata'
        poster={poster || undefined}
        onLoadedMetadata={reportReady}
        onLoadedData={reportReady}
      >
        <source src={src} type='video/mp4' />
      </video>
    </div>
  );
}

function StageIframe({ src, title, onMeasured }) {
  const startMsRef = useRef(performance.now());
  const reportedRef = useRef(false);

  return (
    <div className='PoDListItem-video-wrapper'>
      <iframe
        src={src}
        title={title}
        loading='lazy'
        referrerPolicy='strict-origin-when-cross-origin'
        allow='accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture'
        allowFullScreen
        onLoad={() => {
          if (reportedRef.current) return;
          reportedRef.current = true;
          onMeasured?.({
            src,
            elapsedMs: Math.max(0.1, performance.now() - startMsRef.current),
            mode: 'live',
          });
        }}
      />
    </div>
  );
}

function DataSourceChip({ dataTelemetry }) {
  if (!dataTelemetry) return null;

  const { source, elapsedMs, detail } = dataTelemetry;
  const timeLabel = formatTelemetryMs(elapsedMs);

  let Icon = GlobeIcon;
  let tooltipText = '';
  let ariaLabel = '';

  if (source === 'local') {
    Icon = FloppyDiskIcon;
    tooltipText = `Text and metadata loaded from browser Local Storage (${detail || 'IndexedDB'}) with zero network requests.`;
    ariaLabel = `Metadata loaded from Local Storage in ${timeLabel}`;
  } else if (source === 'edge') {
    Icon = GlobeIcon;
    tooltipText = `Text and metadata loaded from Cloudflare Edge CDN${detail ? ` (${detail})` : ''}.`;
    ariaLabel = `Metadata loaded from Cloudflare Edge CDN in ${timeLabel}`;
  } else {
    Icon = TelescopeIcon;
    tooltipText = "Text and metadata fetched directly from NASA's servers.";
    ariaLabel = `Metadata fetched from NASA Origin in ${timeLabel}`;
  }

  return (
    <Tooltip content={tooltipText} placement='top' toggleOnClick>
      <button
        type='button'
        className={`PoDListItem-source-chip PoDListItem-source-chip--${source} numeric-readout`}
        aria-label={ariaLabel}
      >
        <Icon size={13} />
        <span>{timeLabel}</span>
      </button>
    </Tooltip>
  );
}

function PoDListItem({
  pod,
  isLoading,
  selectedYear,
  birthday,
  positionIndex,
  totalCount,
  prevYear,
  nextYear,
  onSelectYear,
  onPrefetchYear,
  dataTelemetry,
}) {
  const [mediaTiming, setMediaTiming] = useState({
    src: null,
    elapsedMs: null,
    mode: 'live',
  });

  const handleMediaMeasured = useCallback((measurement) => {
    setMediaTiming(measurement);
  }, []);

  if (isLoading || !pod) {
    const fallbackDate = birthday
      ? `${selectedYear}-${String(birthday.month).padStart(2, '0')}-${String(
          birthday.day
        ).padStart(2, '0')}`
      : `${selectedYear}`;

    return (
      <article className='PoDListItem PoDListItem--skeleton' aria-busy='true'>
        <div className='PoDListItem-stage-column'>
          <div className='PoDListItem-stage PoDListItem-stage--loading'>
            <span className='PoDListItem-loading-label instrument-badge'>
              ACQUIRING TELEMETRY // {fallbackDate}
            </span>
          </div>
        </div>
        <div className='PoDListItem-plaque'>
          <div className='PoDListItem-plaque-header'>
            <span className='PoDListItem-date instrument-badge'>
              {fallbackDate} // LOADING ARCHIVE
            </span>
            <h2 className='PoDListItem-title'>
              Retrieving NASA observation for {selectedYear}…
            </h2>
          </div>
          <p className='PoDListItem-explanation PoDListItem-explanation--muted'>
            Connecting to NASA Science astronomy archives to fetch high-resolution
            imagery and astronomer field notes.
          </p>
        </div>
      </article>
    );
  }

  const activeMediaSrc =
    pod.mediaType === 'video' && pod.videoUrl
      ? pod.videoUrl
      : pod.mediaType === 'iframe' && pod.iframeUrl
        ? pod.iframeUrl
        : pod.imageUrl || null;

  const activeMediaTiming =
    activeMediaSrc && mediaTiming.src === activeMediaSrc ? mediaTiming : null;

  const isCachedMedia = activeMediaTiming?.mode === 'cached';
  const mediaTimeLabel = activeMediaSrc
    ? isCachedMedia
      ? 'CACHED'
      : formatTelemetryMs(activeMediaTiming?.elapsedMs ?? null)
    : null;

  const mediaTooltipText =
    pod.mediaType === 'iframe' && pod.iframeUrl
      ? 'Embedded videos stream directly from the host linked by NASA.'
      : isCachedMedia
        ? "Originally fetched from NASA's servers, now served instantly from your browser's cache."
        : activeMediaTiming?.mode === 'preloaded'
          ? "Fetched directly from NASA's servers (preloaded ahead of time into your browser cache)."
          : "Images and videos are fetched directly from NASA's servers.";

  const mediaAriaLabel = isCachedMedia
    ? "Media originally from NASA's servers, served from browser cache"
    : `Media fetched from NASA servers in ${mediaTimeLabel}`;

  const renderMedia = () => {
    if (pod.mediaType === 'video' && pod.videoUrl) {
      return (
        <StageVideo
          key={pod.videoUrl}
          src={pod.videoUrl}
          poster={pod.posterUrl}
          onMeasured={handleMediaMeasured}
        />
      );
    }

    if (pod.mediaType === 'iframe' && pod.iframeUrl) {
      return (
        <StageIframe
          key={pod.iframeUrl}
          src={pod.iframeUrl}
          title={pod.title}
          onMeasured={handleMediaMeasured}
        />
      );
    }

    if (pod.imageUrl) {
      return (
        <StageImage
          key={pod.imageUrl}
          src={pod.imageUrl}
          alt={pod.alt || pod.title}
          date={pod.date}
          onMeasured={handleMediaMeasured}
        />
      );
    }

    return (
      <div className='PoDListItem-stage--empty instrument-badge'>
        MEDIA PREVIEW UNAVAILABLE // VIEW ON NASA ARCHIVE BELOW
      </div>
    );
  };

  const displayCredit = pod.credit ? sanitizeCredit(pod.credit) : '';

  return (
    <article className='PoDListItem'>
      <div className='PoDListItem-stage-column'>
        <div className='PoDListItem-stage'>{renderMedia()}</div>

        <div className='PoDListItem-stage-footer'>
          <div className='PoDListItem-stage-bar'>
            {activeMediaSrc && (
              <Tooltip content={mediaTooltipText} placement='top' toggleOnClick>
                <button
                  type='button'
                  className='PoDListItem-source-chip PoDListItem-source-chip--origin numeric-readout'
                  aria-label={mediaAriaLabel}
                >
                  <TelescopeIcon size={13} />
                  <span>{mediaTimeLabel}</span>
                </button>
              </Tooltip>
            )}

            {pod.permalink && (
              <div className='PoDListItem-links'>
                <a
                  href={pod.permalink}
                  target='_blank'
                  rel='noopener noreferrer'
                  className='PoDListItem-ext-link instrument-badge'
                >
                  NASA ARCHIVE ↗
                  <span className='visually-hidden'> (opens in a new tab)</span>
                </a>
              </div>
            )}
          </div>

          {displayCredit && (
            <p className='PoDListItem-credit'>{displayCredit}</p>
          )}
        </div>
      </div>

      <div className='PoDListItem-plaque'>
        <div className='PoDListItem-plaque-header'>
          <div className='PoDListItem-meta-row'>
            <span className='PoDListItem-date instrument-badge'>
              {pod.date} // YEAR {positionIndex} OF {totalCount}
            </span>
            <DataSourceChip dataTelemetry={dataTelemetry} />
          </div>
          <h2 className='PoDListItem-title'>{pod.title}</h2>
        </div>

        <div className='PoDListItem-prose-container'>
          {pod.explanation?.trim() ? (
            <p className='PoDListItem-explanation'>{pod.explanation}</p>
          ) : (
            <p className='PoDListItem-explanation PoDListItem-explanation--muted'>
              No astronomer explanation was archived by NASA for this date.
            </p>
          )}
        </div>

        <div className='PoDListItem-plaque-footer'>
          <button
            type='button'
            className='PoDListItem-nav-btn instrument-badge'
            disabled={prevYear === null}
            onMouseEnter={() => prevYear && onPrefetchYear?.(prevYear)}
            onFocus={() => prevYear && onPrefetchYear?.(prevYear)}
            onClick={() => prevYear !== null && onSelectYear(prevYear)}
          >
            ← {prevYear ? `${prevYear} OBSERVATION` : 'NEWEST'}
          </button>

          <span className='PoDListItem-key-hint instrument-badge'>
            ← / → KEYS
          </span>

          <button
            type='button'
            className='PoDListItem-nav-btn instrument-badge'
            disabled={nextYear === null}
            onMouseEnter={() => nextYear && onPrefetchYear?.(nextYear)}
            onFocus={() => nextYear && onPrefetchYear?.(nextYear)}
            onClick={() => nextYear !== null && onSelectYear(nextYear)}
          >
            {nextYear ? `${nextYear} OBSERVATION` : 'OLDEST'} →
          </button>
        </div>
      </div>
    </article>
  );
}

export default PoDListItem;
