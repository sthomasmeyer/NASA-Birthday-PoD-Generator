/*
 * Persistent Local Archive Store (IndexedDB v2 + In-Memory Mirrors)
 * ---------------------------------------------------------------------------
 * Single client persistence layer storing normalized APOD calendar shards
 * (`MM-DD`) and isolated single-date records (`YYYY-MM-DD`). Streams
 * pre-sharded `v1/archive-shards.ndjson` one shard per line so full 31-year
 * hydration never triggers a multi-megabyte main-thread JSON.parse stall.
 */

const DB_NAME = 'nasa-apod-observatory-v1';
const DB_VERSION = 2;
const SHARDS_STORE = 'shards';
const DATES_STORE = 'dates';
const META_STORE = 'meta';
const META_KEY = 'archive-status';
const TOTAL_SHARDS = 366;
// WHY: IndexedDB already serves any single shard off disk in ~1–3 ms. Keep the
// in-memory mirror bounded as a small LRU so syncing all 366 shards (~11,500
// records) never pins tens of megabytes of unused JS objects in V8 heap.
const MAX_RAM_SHARDS = 24;
const MAX_RAM_DATES = 64;

const localShardRamMirror = new Map();
const localDateRamMirror = new Map();
let dbPromise = null;
let dbReady = false;
let openSeq = 0;

function touchRamCache(map, key, value, maxEntries) {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }
  map.set(key, value);
}

export function isLocalDbReady() {
  return dbReady;
}

export function peekLocalShardRam(month, day) {
  const shardId = formatShardId(month, day);
  const hit = localShardRamMirror.get(shardId);
  if (!hit) return null;
  touchRamCache(localShardRamMirror, shardId, hit, MAX_RAM_SHARDS);
  return hit;
}

function yieldToMain() {
  if (typeof globalThis.scheduler?.yield === 'function') {
    return globalThis.scheduler.yield();
  }
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export function formatShardId(month, day) {
  return `${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function formatIsoDate(year, month, day) {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(
    2,
    '0'
  )}-${String(day).padStart(2, '0')}`;
}

function openDatabase() {
  if (typeof window === 'undefined' || !('indexedDB' in window)) {
    return Promise.resolve(null);
  }
  if (dbPromise) return dbPromise;

  const mySeq = ++openSeq;
  dbPromise = new Promise((resolve) => {
    let settled = false;
    const finish = (db) => {
      if (settled) return;
      settled = true;
      resolve(db);
    };

    try {
      const request = window.indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(SHARDS_STORE)) {
          db.createObjectStore(SHARDS_STORE, { keyPath: 'shardId' });
        }
        if (!db.objectStoreNames.contains(DATES_STORE)) {
          db.createObjectStore(DATES_STORE, { keyPath: 'date' });
        }
        if (!db.objectStoreNames.contains(META_STORE)) {
          db.createObjectStore(META_STORE, { keyPath: 'key' });
        }
      };

      request.onsuccess = () => {
        const db = request.result;
        // WHY: If `onblocked` already resolved `null` and a newer open began,
        // close this late handle immediately instead of leaking an IDB connection.
        if (settled || mySeq !== openSeq) {
          db.close();
          return;
        }
        db.onversionchange = () => {
          db.close();
          if (mySeq === openSeq) {
            dbPromise = null;
            dbReady = false;
          }
        };
        db.onclose = () => {
          if (mySeq === openSeq) {
            dbPromise = null;
            dbReady = false;
          }
        };
        dbReady = true;
        finish(db);
      };

      request.onerror = () => {
        if (mySeq === openSeq) {
          dbPromise = null;
          dbReady = false;
        }
        finish(null);
      };

      request.onblocked = () => {
        if (mySeq === openSeq) {
          dbPromise = null;
          dbReady = false;
        }
        finish(null);
      };
    } catch {
      if (mySeq === openSeq) {
        dbPromise = null;
        dbReady = false;
      }
      finish(null);
    }
  });

  return dbPromise;
}

export async function getLocalShard(month, day) {
  const shardId = formatShardId(month, day);
  if (localShardRamMirror.has(shardId)) {
    const hit = localShardRamMirror.get(shardId);
    touchRamCache(localShardRamMirror, shardId, hit, MAX_RAM_SHARDS);
    return { shard: hit, tier: 'RAM' };
  }

  const db = await openDatabase();
  if (!db) return { shard: null, tier: 'NONE' };

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(SHARDS_STORE, 'readonly');
      const req = tx.objectStore(SHARDS_STORE).get(shardId);
      req.onsuccess = () => {
        const result = req.result || null;
        if (result) {
          touchRamCache(localShardRamMirror, shardId, result, MAX_RAM_SHARDS);
        }
        resolve({ shard: result, tier: 'IDB' });
      };
      req.onerror = () => resolve({ shard: null, tier: 'IDB' });
    } catch {
      resolve({ shard: null, tier: 'NONE' });
    }
  });
}

export async function putLocalShard(month, day, shardPayload) {
  if (!shardPayload || !Array.isArray(shardPayload.records)) return;
  const shardId = formatShardId(month, day);
  const stored = {
    shardId,
    month: Number(month),
    day: Number(day),
    updatedAt: shardPayload.updatedAt || new Date().toISOString(),
    fetchedAt: Date.now(),
    records: shardPayload.records,
  };

  touchRamCache(localShardRamMirror, shardId, stored, MAX_RAM_SHARDS);

  const db = await openDatabase();
  if (!db) return;

  await new Promise((resolve) => {
    try {
      const tx = db.transaction(SHARDS_STORE, 'readwrite');
      tx.objectStore(SHARDS_STORE).put(stored);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

/**
 * Resolves a single exact YYYY-MM-DD record from RAM, a cached calendar shard,
 * or the isolated single-date IndexedDB store. Never mutates shard slots.
 */
export async function getLocalDate(year, month, day) {
  const isoDate = formatIsoDate(year, month, day);
  if (localDateRamMirror.has(isoDate)) {
    const hit = localDateRamMirror.get(isoDate);
    touchRamCache(localDateRamMirror, isoDate, hit, MAX_RAM_DATES);
    return { record: hit, tier: 'RAM' };
  }

  const shardId = formatShardId(month, day);
  if (localShardRamMirror.has(shardId)) {
    const match = localShardRamMirror
      .get(shardId)
      .records?.find((r) => r.date === isoDate);
    if (match) {
      touchRamCache(localDateRamMirror, isoDate, match, MAX_RAM_DATES);
      return { record: match, tier: 'RAM' };
    }
  }

  const db = await openDatabase();
  if (!db) return { record: null, tier: 'NONE' };

  return new Promise((resolve) => {
    try {
      const tx = db.transaction([DATES_STORE, SHARDS_STORE], 'readonly');
      let directMatch = null;
      let shardResult = null;

      const dateReq = tx.objectStore(DATES_STORE).get(isoDate);
      dateReq.onsuccess = () => {
        directMatch = dateReq.result || null;
      };

      const shardReq = tx.objectStore(SHARDS_STORE).get(shardId);
      shardReq.onsuccess = () => {
        shardResult = shardReq.result || null;
      };

      tx.oncomplete = () => {
        if (shardResult) {
          touchRamCache(
            localShardRamMirror,
            shardId,
            shardResult,
            MAX_RAM_SHARDS
          );
        }
        const resolved =
          directMatch ||
          shardResult?.records?.find((r) => r.date === isoDate) ||
          null;
        if (resolved) {
          touchRamCache(localDateRamMirror, isoDate, resolved, MAX_RAM_DATES);
        }
        resolve({ record: resolved, tier: 'IDB' });
      };
      tx.onerror = () => resolve({ record: null, tier: 'IDB' });
    } catch {
      resolve({ record: null, tier: 'NONE' });
    }
  });
}

export async function putLocalDate(record) {
  if (!record || typeof record.date !== 'string') return;
  touchRamCache(localDateRamMirror, record.date, record, MAX_RAM_DATES);

  const db = await openDatabase();
  if (!db) return;

  await new Promise((resolve) => {
    try {
      const tx = db.transaction(DATES_STORE, 'readwrite');
      tx.objectStore(DATES_STORE).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function getLocalArchiveStats() {
  const db = await openDatabase();
  if (!db) {
    return {
      supported: false,
      shardCount: localShardRamMirror.size,
      singleDateCount: localDateRamMirror.size,
      isFullArchive: false,
      recordCount: 0,
      syncedAt: null,
    };
  }

  return new Promise((resolve) => {
    try {
      const tx = db.transaction([SHARDS_STORE, DATES_STORE, META_STORE], 'readonly');
      const countReq = tx.objectStore(SHARDS_STORE).count();
      const dateCountReq = tx.objectStore(DATES_STORE).count();
      const metaReq = tx.objectStore(META_STORE).get(META_KEY);

      let shardCount = 0;
      let singleDateCount = 0;
      let meta = null;

      countReq.onsuccess = () => {
        shardCount = countReq.result || 0;
      };
      dateCountReq.onsuccess = () => {
        singleDateCount = dateCountReq.result || 0;
      };
      metaReq.onsuccess = () => {
        meta = metaReq.result || null;
      };

      tx.oncomplete = () => {
        resolve({
          supported: true,
          shardCount,
          singleDateCount,
          isFullArchive: Boolean(meta?.isFullArchive) || shardCount >= TOTAL_SHARDS,
          recordCount: meta?.recordCount || 0,
          syncedAt: meta?.syncedAt || null,
        });
      };
      tx.onerror = () => {
        resolve({
          supported: true,
          shardCount: localShardRamMirror.size,
          singleDateCount: localDateRamMirror.size,
          isFullArchive: false,
          recordCount: 0,
          syncedAt: null,
        });
      };
    } catch {
      resolve({
        supported: false,
        shardCount: localShardRamMirror.size,
        singleDateCount: localDateRamMirror.size,
        isFullArchive: false,
        recordCount: 0,
        syncedAt: null,
      });
    }
  });
}

async function persistShardBatch(db, batch) {
  if (batch.length === 0) return;

  if (db) {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(SHARDS_STORE, 'readwrite');
      const store = tx.objectStore(SHARDS_STORE);
      for (const item of batch) {
        store.put(item);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  // Refresh only already-hot RAM entries when IndexedDB holds the full set;
  // avoid pinning all 366 shards (~11,500 objects) in V8 heap forever.
  for (const item of batch) {
    if (!db || localShardRamMirror.has(item.shardId)) {
      touchRamCache(
        localShardRamMirror,
        item.shardId,
        item,
        db ? MAX_RAM_SHARDS : TOTAL_SHARDS
      );
    }
  }
}

/**
 * Streams `v1/archive-shards.ndjson` (one pre-sorted shard per line) at low
 * fetch priority, parsing and persisting shards incrementally without any
 * monolithic JSON.parse spike. Throttles UI progress to at most 1 callback/rAF.
 */
export async function syncFullArchiveToLocal(
  ndjsonUrl,
  { signal, onProgress } = {}
) {
  const t0 = performance.now();
  let lastReportPayload = null;
  let progressRafId = null;

  const scheduleProgress = (payload) => {
    lastReportPayload = payload;
    if (typeof window === 'undefined' || !onProgress) return;
    if (progressRafId !== null) return;
    progressRafId = window.requestAnimationFrame(() => {
      progressRafId = null;
      if (lastReportPayload) {
        onProgress(lastReportPayload);
      }
    });
  };

  onProgress?.({ phase: 'downloading', percent: 2, detail: 'Connecting to edge stream…' });

  try {
    const response = await fetch(ndjsonUrl, {
      signal,
      priority: 'low',
    });

    if (!response.ok) {
      throw new Error(`Archive stream failed (HTTP ${response.status})`);
    }

    const db = await openDatabase();
    const syncedAtMs = Date.now();
    const syncedAt = new Date(syncedAtMs).toISOString();
    const batchSize = 18;
    const pendingBatch = [];
    let storedShards = 0;
    let totalRecords = 0;

    const handleLine = async (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const parsed = JSON.parse(trimmed);
      const shardId =
        parsed.shardId || formatShardId(parsed.month, parsed.day);
      const records = Array.isArray(parsed.records) ? parsed.records : [];
      totalRecords += records.length;

      pendingBatch.push({
        shardId,
        month: Number(parsed.month),
        day: Number(parsed.day),
        updatedAt: parsed.updatedAt || syncedAt,
        fetchedAt: syncedAtMs,
        records,
      });

      if (pendingBatch.length >= batchSize) {
        const slice = pendingBatch.splice(0, pendingBatch.length);
        await persistShardBatch(db, slice);
        storedShards += slice.length;
        const pct = Math.min(98, Math.round((storedShards / TOTAL_SHARDS) * 98));
        scheduleProgress({
          phase: 'streaming',
          percent: Math.max(4, pct),
          detail: `${storedShards}/${TOTAL_SHARDS} shards stored`,
        });
        await yieldToMain();
      }
    };

    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let remainder = '';

      while (true) {
        if (signal?.aborted) {
          throw new DOMException('The operation was aborted.', 'AbortError');
        }
        const { done, value } = await reader.read();
        if (done) break;
        remainder += decoder.decode(value, { stream: true });

        let nlIdx = remainder.indexOf('\n');
        while (nlIdx !== -1) {
          const line = remainder.slice(0, nlIdx);
          remainder = remainder.slice(nlIdx + 1);
          await handleLine(line);
          nlIdx = remainder.indexOf('\n');
        }
      }

      remainder += decoder.decode();
      if (remainder.trim()) {
        await handleLine(remainder);
      }
    } else {
      const text = await response.text();
      for (const line of text.split('\n')) {
        if (signal?.aborted) {
          throw new DOMException('The operation was aborted.', 'AbortError');
        }
        await handleLine(line);
      }
    }

    if (pendingBatch.length > 0) {
      const tail = pendingBatch.splice(0, pendingBatch.length);
      await persistShardBatch(db, tail);
      storedShards += tail.length;
    }

    if (db) {
      await new Promise((resolve) => {
        const tx = db.transaction(META_STORE, 'readwrite');
        tx.objectStore(META_STORE).put({
          key: META_KEY,
          isFullArchive: storedShards >= TOTAL_SHARDS,
          recordCount: totalRecords,
          shardCount: storedShards,
          syncedAt,
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    }

    const elapsedMs = performance.now() - t0;
    onProgress?.({ phase: 'done', percent: 100, detail: 'Archive synced' });

    return {
      supported: Boolean(db),
      shardCount: storedShards,
      singleDateCount: localDateRamMirror.size,
      isFullArchive: storedShards >= TOTAL_SHARDS,
      recordCount: totalRecords,
      syncedAt,
      elapsedMs,
    };
  } finally {
    if (progressRafId !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(progressRafId);
    }
  }
}

export async function clearLocalArchive() {
  localShardRamMirror.clear();
  localDateRamMirror.clear();
  const db = await openDatabase();
  if (!db) return;

  await new Promise((resolve) => {
    try {
      const tx = db.transaction(
        [SHARDS_STORE, DATES_STORE, META_STORE],
        'readwrite'
      );
      tx.objectStore(SHARDS_STORE).clear();
      tx.objectStore(DATES_STORE).clear();
      tx.objectStore(META_STORE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}
