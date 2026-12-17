/*
 * NASA APOD Data Layer: Multi-Tier Retrieval & Honest Wire Telemetry
 * ---------------------------------------------------------------------------
 * Exposes Local (IndexedDB/RAM), Cloudflare R2 Edge CDN (`v1/dates/` and
 * `v1/shards/`), and NASA WordPress Origin behind one normalized schema.
 * Captures network-stack timings via PerformanceObserver and attaches explicit
 * byte provenance (`wire` vs `decoded`) so CORS-hidden sizes are never faked.
 */

import {
  clearLocalArchive,
  formatIsoDate,
  formatShardId,
  getLocalDate,
  getLocalShard,
  putLocalDate,
  putLocalShard,
} from './localArchive.js';

export const EDGE_DATA_BASE = 'https://apod-data.thomasmeyer.space';
export const EDGE_ARCHIVE_NDJSON_URL = `${EDGE_DATA_BASE}/v1/archive-shards.ndjson`;
export const ORIGIN_WAVE_SIZE = 8;

const APOD_API_BASE = 'https://science.nasa.gov/wp-json/wp/v2/apod-basic';
const PLACEHOLDER_THUMB_FRAGMENT = 'news-thumbnail.png';
const AEM_RENDITION_FRAGMENT = '/jcr:content/renditions/';
const DYNAMIC_IMAGE_HOST = 'assets.science.nasa.gov/dynamicimage/';
const APOD_TIMEZONE = 'America/New_York';
const MAX_TIMING_REGISTRY = 400;
const MAX_MEMORY_RECORDS = 512;
const MAX_PRELOADED_IMAGES = 256;

// WHY: Hoist ICU DateTimeFormat and TextEncoder once at module load instead of
// reallocating them inside React render paths or per-fetch telemetry callbacks.
const APOD_DATE_FORMATTER = new Intl.DateTimeFormat('en-US', {
  timeZone: APOD_TIMEZONE,
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
});
const SHARED_TEXT_ENCODER =
  typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

function isUnusableImageUrl(url) {
  if (!url) return true;
  const lower = url.toLowerCase();
  return (
    lower.includes(PLACEHOLDER_THUMB_FRAGMENT) ||
    lower.includes(AEM_RENDITION_FRAGMENT)
  );
}

// WHY: NASA's Adobe Experience Manager (AEM) CMS occasionally exports either a
// 48x48 `cq5dam.thumbnail` rendition path OR an unresized 5–26 MB `/content/dam/`
// master asset into `hdurl` / `<img src>`. Promoting both shapes to
// `/dynamicimage/assets/<path>` routes imagery through NASA's CloudFront CDN
// where `?w=1800&fit=clip` and `?w=640&fit=clip` resize cleanly.
function promoteAemAssetUrl(url) {
  if (!url) return null;
  const renditionMatch = url.match(
    /^https?:\/\/assets\.science\.nasa\.gov\/content\/dam\/(.+?)\/jcr:content\/renditions\/.+$/i
  );
  if (renditionMatch) {
    return `https://assets.science.nasa.gov/dynamicimage/assets/${renditionMatch[1]}`;
  }
  const rawDamMatch = url.match(
    /^https?:\/\/assets\.science\.nasa\.gov\/content\/dam\/(.+\.(?:jpe?g|png|webp))(?:\?.*)?$/i
  );
  return rawDamMatch
    ? `https://assets.science.nasa.gov/dynamicimage/assets/${rawDamMatch[1]}`
    : null;
}

// WHY: Older IndexedDB caches or pre-TTL Edge copies may still hold AEM 48x48
// `cq5dam.thumbnail` URLs or raw multi-megabyte `/content/dam/` master URLs.
// Upgrading at the read boundary keeps happy-path reads zero-allocation while
// fixing stale caches immediately without forcing users to clear local storage.
export function repairCachedRecordUrls(record) {
  if (!record || !record.imageUrl) {
    return record;
  }
  const promoted = promoteAemAssetUrl(record.imageUrl);
  if (!isUnusableImageUrl(record.imageUrl) && !promoted) {
    return record;
  }
  const masterUrl =
    promoted ||
    (!isUnusableImageUrl(record.hdImageUrl)
      ? promoteAemAssetUrl(record.hdImageUrl) || record.hdImageUrl
      : null);
  if (!masterUrl) return record;
  return {
    ...record,
    imageUrl: buildSizedImageUrl(masterUrl, 1800),
    thumbUrl: buildSizedImageUrl(masterUrl, 640),
    posterUrl: buildSizedImageUrl(masterUrl, 1600),
    hdImageUrl: masterUrl,
  };
}

const memoryCache = new Map();
const inFlightRequests = new Map();
const preloadedImageUrls = new Set();
const resourceTimingByUrl = new Map();

// WHY: The default browser Resource Timing buffer caps at 250 entries and drops
// new entries silently once full. Observing entries into a bounded Map keeps
// network-stack timings accurate across long sessions.
if (typeof PerformanceObserver !== 'undefined') {
  try {
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (!entry?.name) continue;
        if (resourceTimingByUrl.size >= MAX_TIMING_REGISTRY) {
          const oldestKey = resourceTimingByUrl.keys().next().value;
          if (oldestKey) resourceTimingByUrl.delete(oldestKey);
        }
        resourceTimingByUrl.set(entry.name, entry);
      }
    });
    observer.observe({ type: 'resource', buffered: true });
  } catch {
    // Fallback to performance.getEntriesByName when buffered resource observer is unsupported.
  }
}

export function clearPerformanceTimingBuffer() {
  resourceTimingByUrl.clear();
  if (
    typeof performance !== 'undefined' &&
    typeof performance.clearResourceTimings === 'function'
  ) {
    try {
      performance.clearResourceTimings();
    } catch {
      // Ignore in restricted contexts.
    }
  }
}

function readLatestResourceTiming(url, minStartMs = 0) {
  const observed = resourceTimingByUrl.get(url);
  if (observed && observed.startTime >= minStartMs - 2) {
    return observed;
  }

  if (
    typeof performance !== 'undefined' &&
    typeof performance.getEntriesByName === 'function'
  ) {
    const entries = performance.getEntriesByName(url, 'resource');
    if (entries && entries.length > 0) {
      const last = entries[entries.length - 1];
      if (last.startTime >= minStartMs - 2) {
        return last;
      }
    }
  }
  return null;
}

// WHY: Per the W3C Resource Timing model (notably in WebKit/Safari), the
// browser queues a task to append the entry after `response.text()` resolves.
// Yielding one macrotask only when the synchronous read misses avoids false
// `decoded (wire hidden)` / `ttfb: null` fallbacks without slowing happy paths.
async function resolveResourceTiming(url, minStartMs = 0) {
  const immediate = readLatestResourceTiming(url, minStartMs);
  if (immediate) return immediate;
  if (typeof setTimeout === 'undefined') return null;
  await new Promise((resolve) => setTimeout(resolve, 0));
  return readLatestResourceTiming(url, minStartMs);
}

export function readImageResourceDuration(url) {
  if (!url) return null;
  const entry = readLatestResourceTiming(url, 0);
  if (!entry) return null;
  const duration =
    entry.responseEnd > entry.startTime
      ? entry.responseEnd - entry.startTime
      : entry.duration;
  return Number.isFinite(duration) && duration > 0 ? duration : null;
}

function measureByteProvenance(timing, rawText = null) {
  if (timing && timing.transferSize === 0 && timing.decodedBodySize > 0) {
    return {
      value: 0,
      kind: 'cache',
      decodedBytes: timing.decodedBodySize,
    };
  }
  if (timing && timing.transferSize > 0) {
    return {
      value: timing.transferSize,
      kind: 'wire',
      decodedBytes: timing.decodedBodySize || 0,
    };
  }
  if (timing && timing.encodedBodySize > 0) {
    return {
      value: timing.encodedBodySize,
      kind: 'wire',
      decodedBytes: timing.decodedBodySize || 0,
    };
  }
  const decodedBytes =
    rawText && SHARED_TEXT_ENCODER
      ? SHARED_TEXT_ENCODER.encode(rawText).byteLength
      : 0;
  return {
    value: decodedBytes,
    kind: decodedBytes > 0 ? 'decoded' : 'unknown',
    decodedBytes,
  };
}

function extractCloudflarePop(cfRay) {
  if (!cfRay || typeof cfRay !== 'string') return null;
  const parts = cfRay.split('-');
  return parts.length > 1 ? parts[parts.length - 1].toUpperCase() : null;
}

async function readEdgeTelemetry(response, url, rawText, startMs, fallbackElapsedMs) {
  const timing = await resolveResourceTiming(url, startMs);
  const bytes = measureByteProvenance(timing, rawText);
  const networkMs =
    timing && timing.responseEnd > timing.startTime
      ? timing.responseEnd - timing.startTime
      : fallbackElapsedMs;
  const ttfbMs =
    timing && timing.responseStart > timing.requestStart
      ? timing.responseStart - timing.requestStart
      : null;

  return {
    source: 'edge',
    elapsedMs: networkMs,
    ttfbMs,
    requests: 1,
    bytes: { value: bytes.value, kind: bytes.kind },
    rawBytes: bytes.decodedBytes,
    edgePop: extractCloudflarePop(response.headers.get('cf-ray')),
    cfCacheStatus:
      (response.headers.get('cf-cache-status') || '').toUpperCase() || null,
    encoding: response.headers.get('content-encoding') || null,
    fromBrowserHttpCache: bytes.kind === 'cache',
  };
}

export async function clearAllClientCaches() {
  memoryCache.clear();
  await clearLocalArchive();
}

export function isLeapYear(year) {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

// WHY: NASA APOD publishes daily on US Eastern time. Resolving "today" in
// America/New_York prevents Eastern Hemisphere clients from requesting
// tomorrow's unpublished date and hitting premature 404s.
export function getApodCalendarToday(now = new Date()) {
  const parts = APOD_DATE_FORMATTER.formatToParts(now);

  const values = {};
  for (const part of parts) {
    if (part.type !== 'literal') {
      values[part.type] = Number(part.value);
    }
  }

  return {
    year: values.year,
    month: values.month,
    day: values.day,
  };
}

// WHY: NASA's `apod-basic` endpoint ignores `?date=YYYY-MM-DD` and requires a
// 6-digit `YYMMDD` path slug; e.g., (1995, 7, 16) -> "950716".
export function formatApodSlug(year, month, day) {
  const yy = String(year).slice(-2);
  const mm = String(month).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  return `${yy}${mm}${dd}`;
}

export function getValidApodYears(month, day, now = new Date()) {
  const m = Number(month);
  const d = Number(day);
  const {
    year: currentYear,
    month: currentMonth,
    day: currentDay,
  } = getApodCalendarToday(now);

  const hasOccurredThisYear =
    m < currentMonth || (m === currentMonth && d <= currentDay);
  const latestYear = hasOccurredThisYear ? currentYear : currentYear - 1;

  // APOD launched on June 16, 1995, skipped June 17–19, and ran daily from
  // June 20, 1995 onward.
  const launchedIn1995 = m > 6 || (m === 6 && (d === 16 || d >= 20));
  const startYear = launchedIn1995 ? 1995 : 1996;

  const years = [];
  for (let year = latestYear; year >= startYear; year -= 1) {
    if (m === 2 && d === 29 && !isLeapYear(year)) {
      continue;
    }
    years.push(year);
  }

  return years;
}

function decodeHtmlEntities(text = '') {
  return String(text)
    .replace(/&nbsp;|\u00a0/g, ' ')
    .replace(/&#0*39;|&apos;|&#x27;/gi, "'")
    .replace(/&#8211;|&ndash;/gi, '–')
    .replace(/&#8212;|&mdash;/gi, '—')
    .replace(/&#8216;|&lsquo;/gi, '‘')
    .replace(/&#8217;|&rsquo;/gi, '’')
    .replace(/&#8220;|&ldquo;/gi, '“')
    .replace(/&#8221;|&rdquo;/gi, '”')
    .replace(/&quot;/gi, '"')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number(dec);
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : _;
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : _;
    });
}

export function sanitizeExplanation(rawHtml = '') {
  // WHY: NASA's raw `explanation` markup prefixes prose with an inline
  // "Explanation:" header and appends a "Tomorrow's picture:" footer containing
  // broken relative links to the legacy `apod.nasa.gov` server.
  const withoutFooter = String(rawHtml)
    .replace(
      /<br\s*\/?>\s*(?:<br\s*\/?>\s*)?<(?:strong|b)>\s*(?:Tomorrow['’]s picture|Gallery|Your Sky Surprise):[\s\S]*$/i,
      ''
    )
    .replace(/^[\s\S]*?<(?:strong|b)>\s*Explanation:\s*<\/(?:strong|b)>\s*/i, '');

  const plain = decodeHtmlEntities(
    withoutFooter
      .replace(/<(?:br|p)\b[^>]*>/gi, ' ')
      .replace(/<[^>]+>/g, '')
  );

  return plain
    .replace(/\s+([.,!?;:])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

export function sanitizeCredit(rawCredit = '') {
  let text = decodeHtmlEntities(
    String(rawCredit)
      .replace(/<(?:br|p)\b[^>]*>/gi, ' / ')
      .replace(/<[^>]+>/g, '')
  )
    .replace(/\s+/g, ' ')
    .trim();

  if (!text) return '';

  // WHY: A small handful of legacy NASA APOD entries had page footer markup
  // ("Tomorrow's picture:", nav bar, or "Authors & editors:") scraped into
  // the credit field; drop broken footer noise instead of showing nav links.
  if (
    /Tomorrow['’]s picture:|<\s*\|\s*Archive\s*\||Authors\s*&\s*editors:/i.test(
      text
    )
  ) {
    return '';
  }

  text = text.replace(/^[\/\-\s]+/, '');

  // Repair dangling "& Copyright:" / "& License:" left when an earlier regex
  // stripped "Image Credit" across a line break.
  text = text.replace(/^&\s*(Copyright|Licen[cs]e)\s*:?\s*/i, (_, kind) =>
    /^licen/i.test(kind) ? 'Credit & License: ' : 'Credit & Copyright: '
  );

  // Normalize image-credit prefixes to consistent labels while preserving
  // copyright notices and media-specific labels (Video/Illustration Credit).
  for (let pass = 0; pass < 3; pass += 1) {
    const next = text
      .replace(
        /^(?:Images?\s+)?Credits?\s*(?:&|and)\s*Copyright\s*:?\s*/i,
        'Credit & Copyright: '
      )
      .replace(
        /^(?:Images?\s+)?Credits?\s*(?:&|and)\s*Licen[cs]e\s*:?\s*/i,
        'Credit & License: '
      )
      .replace(/^(?:Images?\s+)?Credits?\s*:\s*/i, 'Credit: ')
      .replace(/^Images?\s+Credits?\s+(?!&|and\b)/i, 'Credit: ')
      .replace(
        /^Credit:\s+(?=(?:[A-Za-z][A-Za-z &\/-]{0,35}\s+)?Credits?\b)/i,
        ''
      );
    if (next === text) break;
    text = next;
  }

  text = text.replace(
    /^([A-Za-z][A-Za-z &\/-]{0,30}\s+Credits?\s*(?:&|and)\s*(?:Copyright|Licen[cs]e))\s+(?!:)/i,
    '$1: '
  );
  text = text.replace(/^Credits?\s+(?!&|(?:and|by|to|for|of)\b)/i, 'Credit: ');
  text = text.replace(
    /^Credit:\s+Credit(\s*&\s*(?:Copyright|License))?:\s*/i,
    (_, suffix) => `Credit${suffix || ''}: `
  );

  text = text
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .replace(/\s+([,;:.])/g, '$1')
    .replace(/;\s*\/\s*/g, '; ')
    .replace(/\s*\/\s*\/\s*/g, ' / ')
    .replace(/\s+/g, ' ')
    .replace(/[\s\/]+$/, '')
    .trim();

  if (!text || /^Credits?(?:\s*&\s*(?:Copyright|License))?:?$/i.test(text)) {
    return '';
  }

  const hasLabel =
    /^(?:[A-Za-z][A-Za-z &\/-]{0,35}\s+)?Credits?(?:\s*(?:&|and)\s*[^:]{1,28})?:/i.test(
      text
    );
  if (!hasLabel) {
    text = `Credit: ${text}`;
  }

  return text;
}

function normalizeProtocolUrl(url) {
  if (!url || typeof url !== 'string') return null;
  const trimmed = url.trim().replace(/&#0*38;|&amp;/g, '&');
  if (!trimmed) return null;
  const candidate = trimmed.startsWith('//') ? `https:${trimmed}` : trimmed;

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

// WHY: NASA's `dynamicimage` CDN often defaults to `?w=5252` or `?w=7200`
// (~1–3 MB per image). Requesting `?w=1800&fit=clip` for the primary stage and
// `?w=640&fit=clip` (~40 KB) for Contact Sheet cards cuts transfer and decode
// latency by 90–96% without sacrificing Retina crispness.
export function buildSizedImageUrl(url, targetWidth) {
  if (!url) return url;
  const normalizedUrl = promoteAemAssetUrl(url) || url;
  if (!normalizedUrl.includes(DYNAMIC_IMAGE_HOST)) {
    return normalizedUrl;
  }

  const basePath = normalizedUrl.split('?')[0];
  if (basePath.toLowerCase().endsWith('.gif')) {
    return normalizedUrl;
  }

  const widthMatch = normalizedUrl.match(/[?&]w=(\d+)/);
  const declaredWidth = widthMatch ? Number(widthMatch[1]) : 0;

  if (declaredWidth > 0 && declaredWidth <= targetWidth) {
    return normalizedUrl;
  }

  return `${basePath}?w=${targetWidth}&fit=clip`;
}

function extractYouTubeThumbnail(embedUrl) {
  if (!embedUrl) return null;
  const match = embedUrl.match(
    /(?:youtube(?:-nocookie)?\.com\/embed\/|youtu\.be\/)([a-zA-Z0-9_-]{11})/i
  );
  return match ? `https://i.ytimg.com/vi/${match[1]}/hqdefault.jpg` : null;
}

async function resolveVimeoThumbnail(embedUrl, signal) {
  if (!embedUrl || !embedUrl.includes('vimeo.com')) return null;
  try {
    const cleanVimeoUrl = embedUrl.split('?')[0];
    const oembedUrl = `https://vimeo.com/api/oembed.json?url=${encodeURIComponent(
      cleanVimeoUrl
    )}`;
    const res = await fetch(oembedUrl, { signal, priority: 'low' });
    if (!res.ok) return null;
    const data = await res.json();
    return normalizeProtocolUrl(data.thumbnail_url) || null;
  } catch {
    return null;
  }
}

export function normalizeApodRecord(raw, requestedYear) {
  if (!raw || typeof raw !== 'object') return null;

  // WHY: Pre-2015 entries and video posts in NASA's WordPress migration often
  // set top-level `hdurl` to a generic `news-thumbnail.png` graphic while
  // embedding the real `<img>`, `<source>`, or `<iframe>` URL in `basic_html`.
  const basicHtml = typeof raw.basic_html === 'string' ? raw.basic_html : '';
  const htmlImgMatch = basicHtml.match(/<img[^>]+src=["']([^"']+)["']/i);
  const htmlFullLinkMatch = basicHtml.match(
    /<a[^>]+href=["']([^"']+\.(?:jpg|jpeg|png|gif|webp))["'][^>]*>\s*<img/i
  );
  const htmlVideoSourceMatch = basicHtml.match(
    /<source[^>]+src=["']([^"']+)["']/i
  );
  const htmlIframeMatch = basicHtml.match(
    /<iframe[^>]+src=["']([^"']+)["']/i
  );

  const rawHdUrl = normalizeProtocolUrl(raw.hdurl);
  const hasValidHdUrl = !isUnusableImageUrl(rawHdUrl);

  const htmlImgUrl = normalizeProtocolUrl(htmlImgMatch?.[1]);
  const htmlFullImgUrl = normalizeProtocolUrl(htmlFullLinkMatch?.[1]);
  const usableHtmlImgUrl = !isUnusableImageUrl(htmlImgUrl) ? htmlImgUrl : null;
  const usableHtmlFullImgUrl = !isUnusableImageUrl(htmlFullImgUrl)
    ? htmlFullImgUrl
    : null;
  const promotedAemUrl =
    promoteAemAssetUrl(rawHdUrl) || promoteAemAssetUrl(htmlImgUrl);
  const videoUrl = normalizeProtocolUrl(htmlVideoSourceMatch?.[1]);
  const iframeUrl = normalizeProtocolUrl(htmlIframeMatch?.[1]);

  let mediaType = 'image';
  if (videoUrl) {
    mediaType = 'video';
  } else if (iframeUrl || raw.media_type === 'iframe') {
    mediaType = 'iframe';
  } else if (raw.media_type === 'video' && !usableHtmlImgUrl && !hasValidHdUrl) {
    mediaType = 'video';
  }

  const validImageUrl = hasValidHdUrl
    ? rawHdUrl
    : usableHtmlImgUrl || usableHtmlFullImgUrl || promotedAemUrl || null;
  const ytThumbUrl = extractYouTubeThumbnail(iframeUrl);
  const rawPosterUrl = validImageUrl || ytThumbUrl || null;

  const stageImageUrl = buildSizedImageUrl(
    mediaType === 'image' ? validImageUrl : rawPosterUrl,
    1800
  );
  const thumbUrl = buildSizedImageUrl(rawPosterUrl, 640);
  const posterUrl = buildSizedImageUrl(rawPosterUrl, 1600);
  const hdImageUrl = usableHtmlFullImgUrl || validImageUrl;

  const dateStr = raw.date || `${requestedYear}`;
  const year = Number(String(dateStr).slice(0, 4)) || requestedYear;

  return {
    date: dateStr,
    year,
    title: decodeHtmlEntities(
      raw.title || 'Untitled Cosmic Observation'
    ).trim(),
    mediaType,
    imageUrl: stageImageUrl,
    thumbUrl,
    hdImageUrl,
    videoUrl,
    iframeUrl,
    posterUrl,
    explanation: sanitizeExplanation(raw.explanation),
    credit: sanitizeCredit(raw.credit || raw.copyright || ''),
    alt: decodeHtmlEntities(
      raw.alt || raw.title || 'NASA Astronomy Picture of the Day'
    ).trim(),
    permalink: normalizeProtocolUrl(raw.permalink || raw.url),
  };
}

export function getCachedApodByDate(year, month, day) {
  const slug = formatApodSlug(year, month, day);
  return memoryCache.get(slug);
}

function setBoundedMemoryRecord(slug, value) {
  if (memoryCache.has(slug)) {
    memoryCache.delete(slug);
  } else if (memoryCache.size >= MAX_MEMORY_RECORDS) {
    const oldestKey = memoryCache.keys().next().value;
    if (oldestKey !== undefined) memoryCache.delete(oldestKey);
  }
  memoryCache.set(slug, value);
}

export function cacheShardRecordsInMemory(records) {
  if (!Array.isArray(records)) return;
  for (const record of records) {
    if (!record?.date || record.date.length < 10) continue;
    const year = Number(record.date.slice(0, 4));
    const month = Number(record.date.slice(5, 7));
    const day = Number(record.date.slice(8, 10));
    setBoundedMemoryRecord(formatApodSlug(year, month, day), record);
  }
}

export function preloadApodImage(url) {
  if (typeof window === 'undefined' || !url || preloadedImageUrls.has(url)) {
    return;
  }
  if (preloadedImageUrls.size >= MAX_PRELOADED_IMAGES) {
    const oldestUrl = preloadedImageUrls.values().next().value;
    if (oldestUrl !== undefined) preloadedImageUrls.delete(oldestUrl);
  }
  preloadedImageUrls.add(url);
  const img = new window.Image();
  img.decoding = 'async';
  // WHY: Keep speculative neighbor preloads at low priority so they never
  // compete with the active hero stage `<img fetchpriority="high">`.
  if ('fetchPriority' in img) {
    img.fetchPriority = 'low';
  }
  img.src = url;
}

function createAbortError() {
  return new DOMException('The operation was aborted.', 'AbortError');
}

/**
 * Fetches a single normalized APOD record in ONE HTTP request from Cloudflare
 * R2 (`v1/dates/YYYY-MM-DD.json`, ~0.8 KB Brotli). Returns `{ notFound: true }`
 * on HTTP 404 so callers distinguish missing dates from successful hits.
 */
export async function fetchEdgeDate(
  year,
  month,
  day,
  { signal, bypassBrowserCache = false } = {}
) {
  if (signal?.aborted) {
    throw createAbortError();
  }

  const isoDate = formatIsoDate(year, month, day);
  const url = `${EDGE_DATA_BASE}/v1/dates/${isoDate}.json`;
  const t0 = performance.now();

  const response = await fetch(url, {
    signal,
    cache: bypassBrowserCache ? 'no-store' : 'default',
  });

  if (response.status === 404) {
    const rawText = await response.text().catch(() => '');
    const fallbackMs = performance.now() - t0;
    const telemetry = await readEdgeTelemetry(
      response,
      url,
      rawText,
      t0,
      fallbackMs
    );
    return {
      record: null,
      notFound: true,
      persistPromise: null,
      telemetry,
    };
  }

  if (!response.ok) {
    throw new Error(`Edge date fetch failed for ${isoDate} (HTTP ${response.status})`);
  }

  const rawText = await response.text();
  const fallbackMs = performance.now() - t0;
  const record = repairCachedRecordUrls(JSON.parse(rawText));
  const telemetry = await readEdgeTelemetry(
    response,
    url,
    rawText,
    t0,
    fallbackMs
  );

  const persistPromise = record ? putLocalDate(record).catch(() => {}) : null;

  return {
    record,
    notFound: false,
    persistPromise,
    telemetry,
  };
}

/**
 * Fetches all historical records for a calendar date in ONE HTTP request from
 * Cloudflare R2 (`v1/shards/MM-DD.json`, ~15 KB Brotli).
 */
export async function fetchEdgeShard(
  month,
  day,
  { signal, bypassBrowserCache = false } = {}
) {
  if (signal?.aborted) {
    throw createAbortError();
  }

  const shardId = formatShardId(month, day);
  const url = `${EDGE_DATA_BASE}/v1/shards/${shardId}.json`;
  const t0 = performance.now();

  const response = await fetch(url, {
    signal,
    // WHY: `no-store` bypasses the browser's local HTTP cache without adding
    // `If-None-Match` or `Cache-Control` revalidation headers, keeping the
    // cross-origin GET a simple request (zero CORS OPTIONS preflight).
    cache: bypassBrowserCache ? 'no-store' : 'default',
  });

  if (!response.ok) {
    throw new Error(`Edge shard fetch failed for ${shardId} (HTTP ${response.status})`);
  }

  const payload = await response.json();
  const fallbackMs = performance.now() - t0;
  const records = Array.isArray(payload?.records)
    ? payload.records.map(repairCachedRecordUrls)
    : [];
  const telemetry = await readEdgeTelemetry(
    response,
    url,
    null,
    t0,
    fallbackMs
  );

  cacheShardRecordsInMemory(records);
  const persistPromise = putLocalShard(month, day, payload).catch(() => {});

  return {
    records,
    persistPromise,
    telemetry,
  };
}

/**
 * Reads a single exact YYYY-MM-DD record from browser RAM / IndexedDB with
 * zero network calls.
 */
export async function fetchLocalDate(year, month, day) {
  const t0 = performance.now();
  const { record, tier } = await getLocalDate(year, month, day);
  const elapsedMs = performance.now() - t0;
  const cleanRecord = record ? repairCachedRecordUrls(record) : null;

  return {
    hit: Boolean(cleanRecord),
    record: cleanRecord,
    telemetry: {
      source: 'local',
      elapsedMs,
      requests: 0,
      bytes: { value: 0, kind: 'wire' },
      storageTier: tier,
    },
  };
}

/**
 * Reads a calendar date's shard directly from browser RAM / IndexedDB with
 * zero network calls.
 */
export async function fetchLocalShard(month, day) {
  const t0 = performance.now();
  const { shard, tier } = await getLocalShard(month, day);
  const elapsedMs = performance.now() - t0;

  if (!shard || !Array.isArray(shard.records)) {
    return {
      hit: false,
      records: [],
      telemetry: {
        source: 'local',
        elapsedMs,
        requests: 0,
        bytes: { value: 0, kind: 'wire' },
        storageTier: tier,
      },
    };
  }

  const cleanRecords = shard.records.map(repairCachedRecordUrls);
  cacheShardRecordsInMemory(cleanRecords);

  return {
    hit: true,
    records: cleanRecords,
    fetchedAt: shard.fetchedAt || null,
    telemetry: {
      source: 'local',
      elapsedMs,
      requests: 0,
      bytes: { value: 0, kind: 'wire' },
      storageTier: tier,
    },
  };
}

function attachCallerSignal(entry, signal) {
  if (!signal) {
    entry.waiters += 1;
    return entry.promise.finally(() => {
      entry.waiters -= 1;
    });
  }

  if (signal.aborted) {
    return Promise.reject(createAbortError());
  }

  entry.waiters += 1;

  return new Promise((resolve, reject) => {
    // INVARIANT: Each caller attachment transitions once (`active -> settled |
    // aborted`) so `entry.waiters` is never decremented twice on abort races.
    let settled = false;

    const releaseWaiter = () => {
      if (settled) return false;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      entry.waiters -= 1;
      return true;
    };

    const onAbort = () => {
      if (!releaseWaiter()) return;
      if (entry.waiters <= 0) {
        entry.controller.abort();
      }
      reject(createAbortError());
    };

    signal.addEventListener('abort', onAbort, { once: true });

    entry.promise.then(
      (value) => {
        if (!releaseWaiter()) return;
        resolve(value);
      },
      (err) => {
        if (!releaseWaiter()) return;
        reject(err);
      }
    );
  });
}

export async function fetchApodByDate(
  year,
  month,
  day,
  { signal, bypassCache = false, priority, onResponseMetrics } = {}
) {
  if (signal?.aborted) {
    throw createAbortError();
  }

  const slug = formatApodSlug(year, month, day);

  if (!bypassCache && memoryCache.has(slug)) {
    const cached = memoryCache.get(slug);
    return cached === 'unavailable' ? null : cached;
  }

  if (!bypassCache && inFlightRequests.has(slug)) {
    return attachCallerSignal(inFlightRequests.get(slug), signal);
  }

  const controller = new AbortController();
  const entry = {
    controller,
    waiters: 0,
    promise: null,
  };

  entry.promise = (async () => {
    try {
      const fetchOptions = {
        signal: controller.signal,
      };
      if (priority) {
        fetchOptions.priority = priority;
      }
      if (bypassCache) {
        fetchOptions.cache = 'no-store';
      }

      const url = `${APOD_API_BASE}/${slug}`;
      const t0 = performance.now();
      const response = await fetch(url, fetchOptions);

      if (response.status === 404) {
        const fallbackMs = performance.now() - t0;
        const timing = await resolveResourceTiming(url, t0);
        const hasTimingSpan = Boolean(timing && timing.responseEnd > timing.startTime);
        const durationMs = hasTimingSpan
          ? timing.responseEnd - timing.startTime
          : fallbackMs;
        onResponseMetrics?.({
          bytes: timing && timing.transferSize > 0 ? timing.transferSize : 0,
          byteKind: timing && timing.transferSize > 0 ? 'wire' : 'unknown',
          requests: 1,
          durationMs,
          startTime: hasTimingSpan ? timing.startTime : null,
          responseEnd: hasTimingSpan ? timing.responseEnd : null,
        });
        if (!bypassCache) {
          setBoundedMemoryRecord(slug, 'unavailable');
        }
        return null;
      }

      if (!response.ok) {
        throw new Error(
          `NASA APOD request failed for ${slug} (HTTP ${response.status})`
        );
      }

      const rawText = await response.text();
      const fallbackMs = performance.now() - t0;
      const timing = await resolveResourceTiming(url, t0);
      const hasTimingSpan = Boolean(timing && timing.responseEnd > timing.startTime);
      const durationMs = hasTimingSpan
        ? timing.responseEnd - timing.startTime
        : fallbackMs;
      const byteMeasure = measureByteProvenance(timing, rawText);
      onResponseMetrics?.({
        bytes: byteMeasure.value,
        byteKind: byteMeasure.kind,
        requests: 1,
        durationMs,
        startTime: hasTimingSpan ? timing.startTime : null,
        responseEnd: hasTimingSpan ? timing.responseEnd : null,
      });

      const data = JSON.parse(rawText);
      const record = normalizeApodRecord(data, year);

      if (
        record &&
        record.mediaType === 'iframe' &&
        !record.posterUrl &&
        record.iframeUrl?.includes('vimeo.com')
      ) {
        const vimeoT0 = performance.now();
        const vimeoThumb = await resolveVimeoThumbnail(
          record.iframeUrl,
          controller.signal
        );
        // Report the extra Vimeo oEmbed round-trip honestly without claiming
        // decoded bytes for a CORS-opaque response.
        onResponseMetrics?.({
          bytes: 0,
          byteKind: 'unknown',
          requests: 1,
          durationMs: performance.now() - vimeoT0,
          startTime: null,
          responseEnd: null,
        });
        if (vimeoThumb) {
          record.posterUrl = vimeoThumb;
          record.imageUrl = vimeoThumb;
          record.thumbUrl = vimeoThumb;
        }
      }

      if (!bypassCache) {
        setBoundedMemoryRecord(slug, record || 'unavailable');
      }
      return record;
    } finally {
      if (!bypassCache) {
        inFlightRequests.delete(slug);
      }
    }
  })();

  if (!bypassCache) {
    inFlightRequests.set(slug, entry);
  }
  return attachCallerSignal(entry, signal);
}
