/*
 * Chronological Observatory Controller: Hedged Edge/Local Archive & Lazy Lab
 * ---------------------------------------------------------------------------
 * Launches Local IndexedDB and Cloudflare R2 Edge CDN reads concurrently
 * (hedged request: aborts Edge if Local resolves fresh first, otherwise Edge
 * is already in flight). Lazy-loads the Latency Lab modal only on demand.
 */

import { lazy, Suspense, useState, useEffect, useCallback, useRef } from 'react';
import Banner from './components/Banner';
import BirthdayForm from './components/BirthdayForm';
import PoDList from './components/PoDList';
import RateLimitError from './components/RateLimitError';
import {
  ORIGIN_WAVE_SIZE,
  fetchApodByDate,
  fetchEdgeShard,
  fetchLocalShard,
  getApodCalendarToday,
  getCachedApodByDate,
  getValidApodYears,
  preloadApodImage,
  repairCachedRecordUrls,
} from './api/apod';
import {
  getLocalArchiveStats,
  isLocalDbReady,
  peekLocalShardRam,
} from './api/localArchive';
import './App.css';

const loadLatencyLabModal = () => import('./components/LatencyLabModal');
const LatencyLabModal = lazy(loadLatencyLabModal);

const THEME_STORAGE_KEY = 'nasa-apod-theme';
// WHY: When a date is missing `latestExpectedYear` (e.g., today before the
// daily R2 cron publishes, or a skipped APOD year), trust the locally stored
// shard for 15 minutes so revisiting the date hits Local Storage instead of
// bouncing back to Edge on every switch.
const RECENT_SHARD_TTL_MS = 15 * 60 * 1000;

function getInitialTheme() {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    return saved === 'light' || saved === 'dark' ? saved : 'dark';
  } catch {
    return 'dark';
  }
}

function buildInitialStateForDate(month, day, preferredYear = null) {
  const validYears = getValidApodYears(month, day);
  const initialMap = {};
  for (const year of validYears) {
    const cached = getCachedApodByDate(year, month, day);
    initialMap[year] = cached !== undefined ? cached : 'loading';
  }

  const canKeepPreferred =
    preferredYear !== null &&
    validYears.includes(preferredYear) &&
    initialMap[preferredYear] !== 'unavailable';

  const initialSelected = canKeepPreferred
    ? preferredYear
    : validYears.find((y) => initialMap[y] !== 'unavailable') ||
      validYears[0] ||
      null;

  return { validYears, initialMap, initialSelected };
}

function mapShardRecordsToYears(validYears, records) {
  const byYear = new Map();
  for (const rawRec of records) {
    const rec = repairCachedRecordUrls(rawRec);
    if (rec && typeof rec.year === 'number') {
      byYear.set(rec.year, rec);
    }
  }
  const mapped = {};
  for (const year of validYears) {
    mapped[year] = byYear.get(year) || 'unavailable';
  }
  return mapped;
}

function pickSelectedYear(validYears, yearMap, preferredYear) {
  if (
    preferredYear !== null &&
    validYears.includes(preferredYear) &&
    yearMap[preferredYear] !== 'unavailable'
  ) {
    return preferredYear;
  }
  return (
    validYears.find((y) => yearMap[y] !== 'unavailable') ||
    validYears[0] ||
    null
  );
}

function App() {
  const [theme, setTheme] = useState(getInitialTheme);
  const [birthday, setBirthday] = useState(() => {
    const today = getApodCalendarToday();
    return { month: today.month, day: today.day };
  });

  const initialBootstrap = useRef(null);
  if (initialBootstrap.current === null) {
    initialBootstrap.current = buildInitialStateForDate(
      birthday.month,
      birthday.day
    );
  }

  const [years, setYears] = useState(initialBootstrap.current.validYears);
  const [podsByYear, setPodsByYear] = useState(
    initialBootstrap.current.initialMap
  );
  const [selectedYear, setSelectedYear] = useState(
    initialBootstrap.current.initialSelected
  );
  const [errorMessage, setErrorMessage] = useState(null);
  const [retryCount, setRetryCount] = useState(0);
  const [dataTelemetry, setDataTelemetry] = useState(null);

  const [isLatencyLabOpen, setIsLatencyLabOpen] = useState(false);
  const [hasMountedLab, setHasMountedLab] = useState(false);
  const [localArchiveStats, setLocalArchiveStats] = useState({
    supported: true,
    shardCount: 0,
    singleDateCount: 0,
    isFullArchive: false,
    recordCount: 0,
    syncedAt: null,
  });

  const selectedYearRef = useRef(selectedYear);
  selectedYearRef.current = selectedYear;

  const podsByYearRef = useRef(podsByYear);
  podsByYearRef.current = podsByYear;

  // WHY: Only read multi-store IndexedDB stats when the user hovers/opens the
  // Latency Lab; nothing on the primary Observatory view renders archive counts.
  const refreshLocalStats = useCallback(() => {
    getLocalArchiveStats()
      .then((stats) => setLocalArchiveStats(stats))
      .catch(() => {});
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    root.setAttribute('data-theme', theme);
    root.removeAttribute('data-archetype');
    root.removeAttribute('data-typography');
    try {
      localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // Ignore storage write errors in private browsing contexts.
    }
  }, [theme]);

  // Hedged read: launch IndexedDB and Cloudflare Edge concurrently so cold
  // visitors never pay IDB open latency before their first network byte.
  useEffect(() => {
    if (!birthday) return undefined;

    const overallController = new AbortController();
    const edgeController = new AbortController();
    const { signal } = overallController;

    const { validYears, initialMap, initialSelected } =
      buildInitialStateForDate(
        birthday.month,
        birthday.day,
        selectedYearRef.current
      );

    setYears(validYears);
    setPodsByYear(initialMap);
    setSelectedYear(initialSelected);
    setErrorMessage(null);

    if (validYears.length === 0) {
      return undefined;
    }

    const applyRecords = (records, telemetryInfo) => {
      const mapped = mapShardRecordsToYears(validYears, records);
      const nextSelected = pickSelectedYear(
        validYears,
        mapped,
        selectedYearRef.current
      );
      setPodsByYear(mapped);
      setSelectedYear(nextSelected);
      setDataTelemetry(telemetryInfo);
    };

    const latestExpectedYear = validYears[0];
    const nowMs = Date.now();
    const isLocalShardUsable = (records, fetchedAt) => {
      if (
        latestExpectedYear === undefined ||
        records.some((r) => r.year === latestExpectedYear)
      ) {
        return true;
      }
      return (
        typeof fetchedAt === 'number' &&
        nowMs - fetchedAt < RECENT_SHARD_TTL_MS
      );
    };

    // Fast path: check synchronous L1 RAM before touching the network stack so
    // revisited or synced dates never fire and cancel a wasted Edge HTTP call.
    const ramHit = peekLocalShardRam(birthday.month, birthday.day);
    if (
      ramHit?.records?.length > 0 &&
      isLocalShardUsable(ramHit.records, ramHit.fetchedAt)
    ) {
      applyRecords(ramHit.records, {
        source: 'local',
        elapsedMs: 0.05,
        detail: 'Browser RAM',
      });
      return undefined;
    }

    // Hedged read: on cold IDB, start Edge at t=0 so visitors never pay IDB
    // open latency. Once IDB is open, delay the Edge hedge 10ms so fast 1-3ms
    // IDB hits never fire and cancel an outbound request.
    let edgePromise = null;
    let hedgeTimerId = null;

    const startEdgeFetch = () => {
      if (!edgePromise) {
        edgePromise = fetchEdgeShard(birthday.month, birthday.day, {
          signal: edgeController.signal,
          // WHY: IndexedDB/RAM is our single local cache tier. Bypassing the
          // browser HTTP disk cache when we intentionally fall through to Edge
          // avoids duplicate storage and guarantees Green Globe timings reflect
          // a genuine Cloudflare Edge round trip.
          bypassBrowserCache: true,
        });
        edgePromise.catch(() => {});
      }
      return edgePromise;
    };

    if (!isLocalDbReady()) {
      startEdgeFetch();
    } else {
      hedgeTimerId = window.setTimeout(() => {
        hedgeTimerId = null;
        if (!signal.aborted) {
          startEdgeFetch();
        }
      }, 10);
    }

    const localPromise = fetchLocalShard(birthday.month, birthday.day).catch(
      () => ({ hit: false, records: [], fetchedAt: null, telemetry: { elapsedMs: 0 } })
    );

    (async () => {
      let staleLocalFallback = null;
      const localResult = await localPromise;
      if (signal.aborted) return;

      if (localResult.hit && localResult.records.length > 0) {
        if (isLocalShardUsable(localResult.records, localResult.fetchedAt)) {
          if (hedgeTimerId !== null) {
            window.clearTimeout(hedgeTimerId);
            hedgeTimerId = null;
          }
          edgeController.abort();
          applyRecords(localResult.records, {
            source: 'local',
            elapsedMs: localResult.telemetry.elapsedMs,
            detail: localResult.telemetry.storageTier
              ? `Browser ${localResult.telemetry.storageTier}`
              : 'Browser IndexedDB',
          });
          return;
        }
        staleLocalFallback = localResult;
      }

      if (hedgeTimerId !== null) {
        window.clearTimeout(hedgeTimerId);
        hedgeTimerId = null;
      }

      try {
        const edgeResult = await startEdgeFetch();
        if (signal.aborted) return;
        const { edgePop, cfCacheStatus, fromBrowserHttpCache } =
          edgeResult.telemetry;
        applyRecords(
          edgeResult.records,
          fromBrowserHttpCache
            ? {
                source: 'local',
                elapsedMs: edgeResult.telemetry.elapsedMs,
                detail: 'Browser HTTP Cache',
              }
            : {
                source: 'edge',
                elapsedMs: edgeResult.telemetry.elapsedMs,
                detail: edgePop
                  ? `${edgePop} POP · ${cfCacheStatus || 'CDN'}`
                  : 'Cloudflare Edge',
              }
        );
      } catch (edgeErr) {
        if (edgeErr?.name === 'AbortError' || signal.aborted) return;

        if (staleLocalFallback) {
          applyRecords(staleLocalFallback.records, {
            source: 'local',
            elapsedMs: staleLocalFallback.telemetry.elapsedMs,
            detail: 'Browser IndexedDB',
          });
          return;
        }

        // Graceful degradation: fall back to direct NASA Origin if Edge fails.
        const originStartMs = performance.now();
        let resolvedCount = 0;
        let recordedOriginTelemetry = false;
        const workingMap = { ...initialMap };
        for (let i = 0; i < validYears.length; i += ORIGIN_WAVE_SIZE) {
          if (signal.aborted) return;
          const wave = validYears.slice(i, i + ORIGIN_WAVE_SIZE);
          const waveResults = await Promise.all(
            wave.map(async (year) => {
              try {
                const record = await fetchApodByDate(
                  year,
                  birthday.month,
                  birthday.day,
                  { signal, priority: i === 0 ? 'high' : 'low' }
                );
                if (i === 0 && record?.imageUrl) {
                  preloadApodImage(record.imageUrl);
                }
                return [year, record || 'unavailable'];
              } catch (err) {
                if (err?.name === 'AbortError') return null;
                return [year, 'unavailable'];
              }
            })
          );
          if (signal.aborted) return;
          const valid = waveResults.filter(Boolean);
          resolvedCount += valid.filter(([, v]) => typeof v === 'object').length;
          if (valid.length > 0) {
            if (!recordedOriginTelemetry && resolvedCount > 0) {
              recordedOriginTelemetry = true;
              setDataTelemetry({
                source: 'origin',
                elapsedMs: performance.now() - originStartMs,
                detail: 'NASA Origin API',
              });
            }
            for (const [year, val] of valid) {
              workingMap[year] = val;
            }
            setPodsByYear((prev) => {
              const next = { ...prev };
              for (const [year, val] of valid) {
                next[year] = val;
              }
              return next;
            });
            if (workingMap[selectedYearRef.current] === 'unavailable') {
              const reconciled = pickSelectedYear(validYears, workingMap, null);
              selectedYearRef.current = reconciled;
              setSelectedYear(reconciled);
            }
          }
        }

        if (!signal.aborted && resolvedCount === 0) {
          setErrorMessage(
            'Unable to retrieve NASA Astronomy Picture of the Day records for that date. Please verify your connection and try again.'
          );
        }
      }
    })();

    return () => {
      if (hedgeTimerId !== null) {
        window.clearTimeout(hedgeTimerId);
      }
      overallController.abort();
      edgeController.abort();
    };
  }, [birthday, retryCount]);

  // WHY: Debounce neighbor image preloading by 160ms so rapid arrow-key
  // scrubbing never floods NASA's image CDN with abandoned intermediate JPEGs
  // that compete for bandwidth against the year the user actually stops on.
  useEffect(() => {
    if (!birthday || !selectedYear || years.length === 0) return undefined;

    const timerId = window.setTimeout(() => {
      const idx = years.indexOf(selectedYear);
      const neighborYears = [
        idx > 0 ? years[idx - 1] : null,
        idx >= 0 && idx < years.length - 1 ? years[idx + 1] : null,
        idx >= 0 && idx < years.length - 2 ? years[idx + 2] : null,
      ].filter(Boolean);

      const currentMap = podsByYearRef.current;
      for (const y of neighborYears) {
        const entry = currentMap[y];
        if (entry && typeof entry === 'object' && entry.imageUrl) {
          preloadApodImage(entry.imageUrl);
        }
      }
    }, 160);

    return () => window.clearTimeout(timerId);
  }, [selectedYear, birthday, years]);

  const handlePrefetchYear = useCallback(
    (year) => {
      if (!birthday || !year) return;
      const existing =
        podsByYearRef.current[year] ||
        getCachedApodByDate(year, birthday.month, birthday.day);
      if (existing && typeof existing === 'object' && existing.imageUrl) {
        preloadApodImage(existing.imageUrl);
      }
    },
    [birthday]
  );

  const handleDateChange = useCallback((month, day) => {
    const nextMonth = Number(month);
    const nextDay = Number(day);
    setBirthday((prev) => {
      if (prev && prev.month === nextMonth && prev.day === nextDay) {
        return prev;
      }
      return { month: nextMonth, day: nextDay };
    });
  }, []);

  const handleSelectYear = useCallback((nextYear) => {
    if (nextYear === selectedYearRef.current) return;
    setSelectedYear(nextYear);
    const cached = podsByYearRef.current[nextYear];
    if (cached && typeof cached === 'object') {
      setDataTelemetry({
        source: 'local',
        elapsedMs: 0.05,
        detail: 'Browser RAM',
      });
    }
  }, []);

  const handleSelectToday = useCallback(() => {
    const today = getApodCalendarToday();
    const todayYears = getValidApodYears(today.month, today.day);
    const newestYear = todayYears[0] || today.year;

    const alreadyOnTodayDate =
      birthday && birthday.month === today.month && birthday.day === today.day;

    // WHY: Sync `selectedYearRef` before `setBirthday` runs so the hydration
    // effect anchors on `newestYear` instead of retaining an older browsed year.
    selectedYearRef.current = newestYear;
    setSelectedYear(newestYear);
    if (alreadyOnTodayDate) {
      const cached = podsByYearRef.current[newestYear];
      if (cached && typeof cached === 'object') {
        setDataTelemetry({
          source: 'local',
          elapsedMs: 0.05,
          detail: 'Browser RAM',
        });
      }
      return;
    }
    setBirthday({ month: today.month, day: today.day });
  }, [birthday]);

  const handleToggleTheme = useCallback(() => {
    setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'));
  }, []);

  const handlePreloadLatencyLab = useCallback(() => {
    loadLatencyLabModal();
    refreshLocalStats();
  }, [refreshLocalStats]);

  const handleOpenLatencyLab = useCallback(() => {
    refreshLocalStats();
    setHasMountedLab(true);
    setIsLatencyLabOpen(true);
  }, [refreshLocalStats]);

  const handleCloseLatencyLab = useCallback(() => {
    setIsLatencyLabOpen(false);
  }, []);

  const handleRetry = useCallback(() => {
    setRetryCount((c) => c + 1);
  }, []);

  const handleSyncComplete = useCallback((stats) => {
    setLocalArchiveStats(stats);
  }, []);

  const hydratedCount = years.filter(
    (y) => podsByYear[y] && podsByYear[y] !== 'loading'
  ).length;

  return (
    <div className='App'>
      <div className='App-control-deck'>
        <Banner
          theme={theme}
          onToggleTheme={handleToggleTheme}
          onOpenLatencyLab={handleOpenLatencyLab}
          onPreloadLatencyLab={handlePreloadLatencyLab}
          dateControls={
            <BirthdayForm
              birthday={birthday}
              selectedYear={selectedYear}
              latestYear={years[0] ?? null}
              onDateChange={handleDateChange}
              onSelectToday={handleSelectToday}
            />
          }
        />
      </div>

      <main className='App-main' aria-label='Chronological Observatory Deck'>
        {errorMessage ? (
          <RateLimitError message={errorMessage} onRetry={handleRetry} />
        ) : (
          <PoDList
            years={years}
            selectedYear={selectedYear}
            onSelectYear={handleSelectYear}
            onPrefetchYear={handlePrefetchYear}
            podsByYear={podsByYear}
            birthday={birthday}
            hydratedCount={hydratedCount}
            dataTelemetry={dataTelemetry}
          />
        )}
      </main>

      {hasMountedLab && (
        <Suspense fallback={null}>
          <LatencyLabModal
            isOpen={isLatencyLabOpen}
            onClose={handleCloseLatencyLab}
            initialDate={birthday}
            initialYear={selectedYear}
            localArchiveStats={localArchiveStats}
            onRefreshLocalStats={refreshLocalStats}
            onSyncComplete={handleSyncComplete}
          />
        </Suspense>
      )}
    </div>
  );
}

export default App;
