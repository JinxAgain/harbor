import { activeProfileId } from "@/lib/active-profile-id";
import { idbCacheDelete, idbCacheGet, idbCacheSet } from "@/lib/idb-cache";
import { setItemWithRecovery } from "@/lib/storage-recovery";
import type { WatchlistStatus } from "../list-status";

export const SIMKL_CACHE_SCHEMA_VERSION = 3;

export type SimklCacheItem = {
  simklId: number;
  type: "movie" | "show" | "anime";
  animeType?: string | null;
  title: string;
  year: number | null;
  status: WatchlistStatus;
  userRating: number | null;
  watchedAt: string | null;
  lastWatchedAt?: string | null;
  addedAt?: string | null;
  watchedEpisodes?: string[];
  episodeWatchedAt?: Record<string, number>;
  tvdbEpisodes?: string[];
  tvdbEpisodeWatchedAt?: Record<string, number>;
  nextToWatch?: string | null;
  totalEpisodesCount?: number | null;
  notAiredEpisodesCount?: number | null;
  watchedEpisodesCount?: number | null;
  poster?: string | null;
  ids?: RawIds;
};

export type SimklSeriesBadgeState =
  | { kind: "completed" }
  | { kind: "caught_up" }
  | { kind: "watching"; remaining: number | null };

export type SimklCache = {
  schemaVersion?: number;
  lastSync: string | null;
  lastWatchingRefresh?: string | null;
  activities: {
    movies: string | null;
    shows: string | null;
    anime: string | null;
    ratings: string | null;
  } | null;
  items: Record<string, SimklCacheItem>;
  imdbToSimkl: Record<string, number>;
  tmdbToSimkl: Record<string, number>;
  malToSimkl: Record<string, number>;
  kitsuToSimkl: Record<string, number>;
};

export interface RawIds {
  simkl?: number;
  imdb?: string;
  tmdb?: number | string;
  tvdb?: number | string;
  mal?: number | string;
  anidb?: number | string;
  kitsu?: number | string;
  anilist?: number | string;
}

const LEGACY_CACHE_KEY_BASE = "harbor.simkl.cache.v2";
const LEGACY_WATCHED_KEY_BASE = "harbor.simkl.watched.v1";
const IDB_KEY_BASE = "simkl.cache.v3";

function legacyCacheKey(profile = activeProfileId()): string {
  return `${LEGACY_CACHE_KEY_BASE}.${profile}`;
}

function legacyWatchedKey(profile = activeProfileId()): string {
  return `${LEGACY_WATCHED_KEY_BASE}.${profile}`;
}

export function simklIdbKey(profile = activeProfileId()): string {
  return `${IDB_KEY_BASE}.${profile}`;
}

let memoryCache: SimklCache | null = null;
let memoryCacheLoaded = false;
let memoryCacheProfile: string | null = null;
let cacheVersion = 0;
let storeGeneration = 0;
let writeTimeout: ReturnType<typeof setTimeout> | number | null = null;
let pendingWrite: { profile: string; key: string; data: SimklCache } | null = null;
const hydrationInflight = new Map<string, Promise<SimklCache | null>>();
const cacheSubs = new Set<() => void>();

type DerivedIndexes = {
  version: number;
  completedMovieIds: Set<string>;
  allWatchedIds: Set<string>;
  seriesBadges: Map<string, SimklSeriesBadgeState>;
  counts: { movies: number; shows: number; anime: number; total: number };
};
let derivedCache: DerivedIndexes | null = null;

function notifyCacheSubscribers(): void {
  cacheVersion += 1;
  derivedCache = null;
  for (const fn of cacheSubs) fn();
}

export function subscribeSimklCache(fn: () => void): () => void {
  cacheSubs.add(fn);
  return () => {
    cacheSubs.delete(fn);
  };
}

export function getSimklCacheVersion(): number {
  return cacheVersion;
}

function removeLegacyLocalKeys(profile: string): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.removeItem(legacyCacheKey(profile));
    localStorage.removeItem(legacyWatchedKey(profile));
  } catch {
    /* ignore */
  }
}

export function getLocalCache(): SimklCache | null {
  const profile = activeProfileId();
  if (memoryCacheLoaded && memoryCacheProfile === profile) return memoryCache;
  memoryCache = null;
  memoryCacheProfile = profile;
  if (typeof localStorage !== "undefined") {
    try {
      const raw = localStorage.getItem(legacyCacheKey(profile));
      if (raw) memoryCache = JSON.parse(raw) as SimklCache;
    } catch (e) {
      console.error("Failed to parse legacy SIMKL cache", e);
    }
  }
  memoryCacheLoaded = true;
  return memoryCache;
}

function clearWriteTimer(): void {
  if (writeTimeout === null) return;
  if (typeof window !== "undefined" && typeof window.clearTimeout === "function") {
    window.clearTimeout(writeTimeout as number);
  } else {
    clearTimeout(writeTimeout as ReturnType<typeof setTimeout>);
  }
  writeTimeout = null;
}

function flushPendingWrite(): void {
  clearWriteTimer();
  const pw = pendingWrite;
  pendingWrite = null;
  if (!pw) return;
  if (typeof indexedDB !== "undefined") {
    void idbCacheSet(pw.key, { at: Date.now(), data: pw.data }).catch((e) => {
      console.error("Failed to save SIMKL cache to IndexedDB", e);
    });
    removeLegacyLocalKeys(pw.profile);
    return;
  }
  if (typeof window === "undefined" || typeof localStorage === "undefined") return;
  try {
    const lsKey = legacyCacheKey(pw.profile);
    const fullPayload = serializeCacheForStorage(pw.data, false);
    const ok = setItemWithRecovery(lsKey, fullPayload);
    if (!ok) {
      const slimPayload = serializeCacheForStorage(pw.data, true);
      setItemWithRecovery(lsKey, slimPayload);
    }
  } catch (e) {
    console.error("Failed to save SIMKL cache asynchronously", e);
  }
}

export function hydrateLocalCache(): Promise<SimklCache | null> {
  const profile = activeProfileId();
  if (memoryCacheLoaded && memoryCacheProfile === profile && memoryCache !== null) {
    return Promise.resolve(memoryCache);
  }
  const existing = hydrationInflight.get(profile);
  if (existing) return existing;

  const task = (async (): Promise<SimklCache | null> => {
    const gen = storeGeneration;
    try {
      const entry = await idbCacheGet(simklIdbKey(profile)).catch(() => null);
      if (activeProfileId() !== profile) return null;
      if (gen !== storeGeneration) return memoryCache;
      const fromIdb =
        entry?.data && typeof entry.data === "object" ? (entry.data as SimklCache) : null;
      if (fromIdb) {
        memoryCache = fromIdb;
        memoryCacheLoaded = true;
        memoryCacheProfile = profile;
        removeLegacyLocalKeys(profile);
        notifyCacheSubscribers();
        return fromIdb;
      }

      // Migrate legacy v2 cache from localStorage into IndexedDB once.
      const legacy = getLocalCache();
      if (activeProfileId() !== profile) return null;
      if (gen !== storeGeneration) return memoryCache;
      if (legacy) {
        await idbCacheSet(simklIdbKey(profile), { at: Date.now(), data: legacy }).catch(() => {});
        if (activeProfileId() !== profile) return null;
        if (gen !== storeGeneration) return memoryCache;
        removeLegacyLocalKeys(profile);
        notifyCacheSubscribers();
        return legacy;
      }

      memoryCache = null;
      memoryCacheLoaded = true;
      memoryCacheProfile = profile;
      return null;
    } finally {
      hydrationInflight.delete(profile);
    }
  })();

  hydrationInflight.set(profile, task);
  return task;
}

export function serializeCacheForStorage(
  cache: SimklCache,
  slimCompletedEpisodes: boolean,
): string {
  if (!slimCompletedEpisodes) return JSON.stringify(cache);
  const slimItems: Record<string, SimklCacheItem> = {};
  for (const [k, item] of Object.entries(cache.items)) {
    if (item.watchedEpisodes && (item.status === "completed" || item.status === "dropped")) {
      const { watchedEpisodes: _, ...rest } = item;
      slimItems[k] = rest;
    } else {
      slimItems[k] = item;
    }
  }
  return JSON.stringify({ ...cache, items: slimItems });
}

export function saveLocalCache(cache: SimklCache) {
  const profile = activeProfileId();
  const key = simklIdbKey(profile);
  // Snapshot the top-level cache reference on every save so React Object.is checks
  // and reference-based selectors invalidate even after in-place mutators.
  const snapshot: SimklCache = { ...cache };
  storeGeneration += 1;
  memoryCache = snapshot;
  memoryCacheLoaded = true;
  memoryCacheProfile = profile;
  pendingWrite = { profile, key, data: snapshot };
  notifyCacheSubscribers();

  if (typeof indexedDB !== "undefined") {
    if (writeTimeout !== null) return;
    writeTimeout = setTimeout(() => {
      flushPendingWrite();
    }, 250);
    return;
  }

  if (typeof window === "undefined" || typeof localStorage === "undefined") {
    pendingWrite = null;
    return;
  }
  if (writeTimeout !== null) return;
  writeTimeout = window.setTimeout(() => {
    flushPendingWrite();
  }, 1000);
}

export function clearLocalCache() {
  const profile = activeProfileId();
  clearWriteTimer();
  pendingWrite = null;
  storeGeneration += 1;
  memoryCache = null;
  memoryCacheLoaded = true;
  memoryCacheProfile = profile;
  hydrationInflight.delete(profile);
  removeLegacyLocalKeys(profile);
  if (typeof indexedDB !== "undefined") {
    void idbCacheDelete(simklIdbKey(profile)).catch(() => {});
  }
  notifyCacheSubscribers();
}

export function resetForProfile() {
  flushPendingWrite();
  storeGeneration += 1;
  memoryCache = null;
  memoryCacheLoaded = false;
  memoryCacheProfile = null;
  notifyCacheSubscribers();
}

export function emptyCache(): SimklCache {
  return {
    schemaVersion: SIMKL_CACHE_SCHEMA_VERSION,
    lastSync: null,
    activities: null,
    items: {},
    imdbToSimkl: {},
    tmdbToSimkl: {},
    malToSimkl: {},
    kitsuToSimkl: {},
  };
}

export function indexItem(cache: SimklCache, item: SimklCacheItem, ids: RawIds | undefined) {
  if (!ids) return;
  item.ids = { ...item.ids, ...ids, simkl: item.simklId };
  const simklId = item.simklId;
  if (ids.imdb) {
    cache.imdbToSimkl[ids.imdb] = simklId;
  }
  if (ids.tmdb != null) {
    const tmdbKey = simklItemIsMovie(item) ? `movie:${ids.tmdb}` : `tv:${ids.tmdb}`;
    cache.tmdbToSimkl[tmdbKey] = simklId;
  }
  if (ids.mal != null) {
    cache.malToSimkl[String(ids.mal)] = simklId;
  }
  if (ids.kitsu != null) {
    cache.kitsuToSimkl[String(ids.kitsu)] = simklId;
  }
}

export function pruneItem(cache: SimklCache, simklId: number) {
  const item = cache.items[String(simklId)];
  delete cache.items[String(simklId)];
  if (item?.ids) {
    if (item.ids.imdb && cache.imdbToSimkl[item.ids.imdb] === simklId) {
      delete cache.imdbToSimkl[item.ids.imdb];
    }
    if (item.ids.tmdb != null) {
      const tmdbKey = simklItemIsMovie(item) ? `movie:${item.ids.tmdb}` : `tv:${item.ids.tmdb}`;
      if (cache.tmdbToSimkl[tmdbKey] === simklId) delete cache.tmdbToSimkl[tmdbKey];
    }
    if (item.ids.mal != null && cache.malToSimkl[String(item.ids.mal)] === simklId) {
      delete cache.malToSimkl[String(item.ids.mal)];
    }
    if (item.ids.kitsu != null && cache.kitsuToSimkl[String(item.ids.kitsu)] === simklId) {
      delete cache.kitsuToSimkl[String(item.ids.kitsu)];
    }
    return;
  }
  for (const key of Object.keys(cache.imdbToSimkl)) {
    if (cache.imdbToSimkl[key] === simklId) delete cache.imdbToSimkl[key];
  }
  for (const key of Object.keys(cache.tmdbToSimkl)) {
    if (cache.tmdbToSimkl[key] === simklId) delete cache.tmdbToSimkl[key];
  }
  for (const key of Object.keys(cache.malToSimkl)) {
    if (cache.malToSimkl[key] === simklId) delete cache.malToSimkl[key];
  }
  for (const key of Object.keys(cache.kitsuToSimkl)) {
    if (cache.kitsuToSimkl[key] === simklId) delete cache.kitsuToSimkl[key];
  }
}

function validNumId(v: number | string | undefined): string | null {
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : null;
  if (typeof v === "string" && v.trim() !== "") return v.trim();
  return null;
}

export function simklItemIsMovie(item: SimklCacheItem): boolean {
  return item.type === "movie" || (item.type === "anime" && item.animeType === "movie");
}

export function simklItemPrimaryId(item: SimklCacheItem, preferAnimeNative = false): string {
  const ids = item.ids;
  if (ids) {
    if (simklItemIsMovie(item)) {
      if (ids.imdb) return ids.imdb;
      const tmdb = validNumId(ids.tmdb);
      if (tmdb) return `tmdb:movie:${tmdb}`;
      return `simkl:${item.simklId}`;
    }
    if (preferAnimeNative && item.type === "anime") {
      const kitsu = validNumId(ids.kitsu);
      if (kitsu) return `kitsu:${kitsu}`;
      const mal = validNumId(ids.mal);
      if (mal) return `mal:${mal}`;
      const anilist = validNumId(ids.anilist);
      if (anilist) return `anilist:${anilist}`;
      const anidb = validNumId(ids.anidb);
      if (anidb) return `anidb:${anidb}`;
    }
    if (ids.imdb) return ids.imdb;
    const tmdb = validNumId(ids.tmdb);
    if (tmdb) return `tmdb:tv:${tmdb}`;
    const kitsu = validNumId(ids.kitsu);
    if (kitsu) return `kitsu:${kitsu}`;
    const mal = validNumId(ids.mal);
    if (mal) return `mal:${mal}`;
    const anilist = validNumId(ids.anilist);
    if (anilist) return `anilist:${anilist}`;
    const anidb = validNumId(ids.anidb);
    if (anidb) return `anidb:${anidb}`;
  }
  return `simkl:${item.simklId}`;
}

export function simklItemAliasKeys(item: SimklCacheItem, cache?: SimklCache): string[] {
  const keys: string[] = [];
  const ids = item.ids;
  const isMovie = simklItemIsMovie(item);
  if (ids) {
    if (ids.imdb) keys.push(ids.imdb);
    const tmdb = validNumId(ids.tmdb);
    if (tmdb) keys.push(`tmdb:${isMovie ? "movie" : "tv"}:${tmdb}`);
    const mal = validNumId(ids.mal);
    if (mal) keys.push(`mal:${mal}`);
    const kitsu = validNumId(ids.kitsu);
    if (kitsu) keys.push(`kitsu:${kitsu}`);
    const anilist = validNumId(ids.anilist);
    if (anilist) keys.push(`anilist:${anilist}`);
    const anidb = validNumId(ids.anidb);
    if (anidb) keys.push(`anidb:${anidb}`);
  } else if (cache) {
    // Fallback for legacy v2 entries persisted without item.ids.
    const simklId = item.simklId;
    for (const [k, v] of Object.entries(cache.imdbToSimkl)) if (v === simklId) keys.push(k);
    for (const [k, v] of Object.entries(cache.tmdbToSimkl)) {
      if (v === simklId) keys.push(`tmdb:${k}`);
    }
    for (const [k, v] of Object.entries(cache.malToSimkl)) if (v === simklId) keys.push(`mal:${k}`);
    for (const [k, v] of Object.entries(cache.kitsuToSimkl))
      if (v === simklId) keys.push(`kitsu:${k}`);
  }
  if (keys.length === 0) keys.push(`simkl:${item.simklId}`);
  return keys;
}

export function computeSimklItemBadge(item: SimklCacheItem): SimklSeriesBadgeState | null {
  if (simklItemIsMovie(item)) {
    return item.status === "completed" ? { kind: "completed" } : null;
  }
  if (item.status === "completed") return { kind: "completed" };
  if (item.status !== "watching") return null;

  const aired =
    typeof item.totalEpisodesCount === "number" && typeof item.notAiredEpisodesCount === "number"
      ? Math.max(0, item.totalEpisodesCount - item.notAiredEpisodesCount)
      : null;
  const watchedCount =
    typeof item.watchedEpisodesCount === "number"
      ? item.watchedEpisodesCount
      : (item.watchedEpisodes?.length ?? 0);

  if (item.nextToWatch === null) {
    return { kind: "caught_up" };
  }
  if (typeof item.nextToWatch === "string" && item.nextToWatch.length > 0) {
    const remaining = aired != null ? Math.max(1, aired - watchedCount) : null;
    return { kind: "watching", remaining };
  }
  if (aired != null && aired > 0 && watchedCount >= aired) {
    return { kind: "caught_up" };
  }
  if (aired != null && aired > watchedCount) {
    return { kind: "watching", remaining: aired - watchedCount };
  }
  return { kind: "watching", remaining: null };
}

function seriesBadgeRank(state: SimklSeriesBadgeState): number {
  if (state.kind === "watching") return 3;
  if (state.kind === "caught_up") return 2;
  return 1;
}

const ANIME_NATIVE_KEY = /^(kitsu|mal|anilist|anidb|simkl):/;

function getDerivedIndexes(cache: SimklCache | null): DerivedIndexes {
  if (!cache) {
    return {
      version: -1,
      completedMovieIds: new Set(),
      allWatchedIds: new Set(),
      seriesBadges: new Map(),
      counts: { movies: 0, shows: 0, anime: 0, total: 0 },
    };
  }
  if (derivedCache && derivedCache.version === cacheVersion && cache === memoryCache) {
    return derivedCache;
  }

  const completedMovieIds = new Set<string>();
  const allWatchedIds = new Set<string>();
  const seriesBadges = new Map<string, SimklSeriesBadgeState>();
  let movies = 0;
  let shows = 0;
  let anime = 0;

  for (const item of Object.values(cache.items)) {
    if (item.type === "movie") movies += 1;
    else if (item.type === "anime") anime += 1;
    else shows += 1;

    const isMovie = simklItemIsMovie(item);
    const isCompletedMovie = isMovie && item.status === "completed";
    const isWatchedEntry =
      item.status === "completed" ||
      ((item.watchedEpisodes?.length ?? 0) > 0 &&
        (item.status === "watching" || item.status === "hold" || item.status === "dropped"));
    const seriesBadge = !isMovie ? computeSimklItemBadge(item) : null;

    if (!isCompletedMovie && !isWatchedEntry && !seriesBadge) continue;
    const keys = simklItemAliasKeys(item, cache);
    if (isCompletedMovie) {
      for (const k of keys) completedMovieIds.add(k);
    }
    if (isWatchedEntry) {
      for (const k of keys) allWatchedIds.add(k);
    }
    if (seriesBadge) {
      for (const k of keys) {
        if (ANIME_NATIVE_KEY.test(k)) {
          seriesBadges.set(k, seriesBadge);
          continue;
        }
        // When multiple anime entries share a franchise key (e.g. S1 completed, S2 watching),
        // prefer active watching/caught-up over completed, and sum remaining counts if multiple
        // seasons are actively being watched.
        const prev = seriesBadges.get(k);
        if (!prev) {
          seriesBadges.set(k, seriesBadge);
        } else if (prev.kind === "watching" && seriesBadge.kind === "watching") {
          const remaining =
            prev.remaining != null && seriesBadge.remaining != null
              ? prev.remaining + seriesBadge.remaining
              : (prev.remaining ?? seriesBadge.remaining);
          seriesBadges.set(k, { kind: "watching", remaining });
        } else if (seriesBadgeRank(seriesBadge) > seriesBadgeRank(prev)) {
          seriesBadges.set(k, seriesBadge);
        }
      }
    }
  }

  const next: DerivedIndexes = {
    version: cacheVersion,
    completedMovieIds,
    allWatchedIds,
    seriesBadges,
    counts: { movies, shows, anime, total: movies + shows + anime },
  };
  if (cache === memoryCache) derivedCache = next;
  return next;
}

export function isSimklMovieCompleted(metaId: string, altId?: string | null): boolean {
  const cache = getLocalCache();
  if (!cache) return false;
  const idx = getDerivedIndexes(cache);
  return idx.completedMovieIds.has(metaId) || (!!altId && idx.completedMovieIds.has(altId));
}

export function getSimklSeriesBadge(
  metaId: string,
  altId?: string | null,
): SimklSeriesBadgeState | null {
  const cache = getLocalCache();
  if (!cache) return null;
  const idx = getDerivedIndexes(cache);
  return idx.seriesBadges.get(metaId) ?? (altId ? (idx.seriesBadges.get(altId) ?? null) : null);
}

export function getSimklAllWatchedIds(cache: SimklCache | null = getLocalCache()): Set<string> {
  return getDerivedIndexes(cache).allWatchedIds;
}

export function getSimklCacheCounts(cache: SimklCache | null = getLocalCache()): {
  movies: number;
  shows: number;
  anime: number;
  total: number;
} {
  return getDerivedIndexes(cache).counts;
}
