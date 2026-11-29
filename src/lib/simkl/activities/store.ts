import { activeProfileId } from "@/lib/active-profile-id";
import { idbCacheDelete, idbCacheGet, idbCacheSet, idbCacheSetResult } from "@/lib/idb-cache";
import { setItemWithRecovery } from "@/lib/storage-recovery";
import type { WatchlistStatus } from "../list-status";

async function writeIdbEntry(key: string, entry: { at: number; data: unknown }): Promise<boolean> {
  if (typeof idbCacheSetResult === "function") {
    return idbCacheSetResult(key, entry);
  }
  await idbCacheSet(key, entry);
  return true;
}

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
  lastSyncedAt?: string | null;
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
  tvdbToSimkl?: Record<string, number>;
  malToSimkl: Record<string, number>;
  kitsuToSimkl: Record<string, number>;
  anilistToSimkl?: Record<string, number>;
  anidbToSimkl?: Record<string, number>;
  orphanRatings?: Record<string, number>;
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
let idbHydratedProfile: string | null = null;
let cacheVersion = 0;
let storeGeneration = 0;
let writeTimeout: ReturnType<typeof setTimeout> | number | null = null;
let pendingWrite: { profile: string; key: string; data: SimklCache } | null = null;
const hydrationInflight = new Map<string, Promise<SimklCache | null>>();
const cacheSubs = new Set<() => void>();
let mutationJournal: Array<{ version: number; simklId: number; deleted: boolean }> = [];
const MAX_MUTATION_JOURNAL = 500;
const profilePurgeEpoch = new Map<string, number>();

function bumpProfilePurgeEpoch(profile: string): void {
  profilePurgeEpoch.set(profile, (profilePurgeEpoch.get(profile) ?? 0) + 1);
}

export function getMutatedSimklIdsSince(sinceVersion: number): Map<number, boolean> {
  const out = new Map<number, boolean>();
  for (const entry of mutationJournal) {
    if (entry.version > sinceVersion) {
      out.set(entry.simklId, entry.deleted);
    }
  }
  return out;
}

type DerivedIndexes = {
  version: number;
  source: SimklCache | null;
  completedMovieIds: Set<string>;
  completedSeriesIds: Set<string>;
  allWatchedIds: Set<string>;
  seriesBadges: Map<string, SimklSeriesBadgeState>;
  seriesStatuses: Map<string, WatchlistStatus>;
  counts: { movies: number; shows: number; anime: number; total: number };
};
let derivedCache: DerivedIndexes | null = null;

function notifyCacheSubscribers(mutation?: { simklId: number; deleted?: boolean }): void {
  cacheVersion += 1;
  derivedCache = null;
  if (mutation) {
    mutationJournal.push({
      version: cacheVersion,
      simklId: mutation.simklId,
      deleted: mutation.deleted === true,
    });
    if (mutationJournal.length > MAX_MUTATION_JOURNAL) {
      mutationJournal = mutationJournal.slice(-MAX_MUTATION_JOURNAL);
    }
  }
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
  derivedCache = null;
  memoryCacheProfile = profile;
  if (typeof localStorage !== "undefined") {
    try {
      const raw = localStorage.getItem(legacyCacheKey(profile));
      if (raw) memoryCache = ensureTvdbIndex(JSON.parse(raw) as SimklCache);
    } catch (e) {
      console.error("Failed to parse legacy SIMKL cache", e);
    }
  }
  memoryCacheLoaded = true;
  return memoryCache;
}

function ensureTvdbIndex(cache: SimklCache): SimklCache {
  if (cache.tvdbToSimkl) return cache;
  const tvdbToSimkl: Record<string, number> = {};
  for (const item of Object.values(cache.items ?? {})) {
    const tvdb = validNumId(item.ids?.tvdb);
    if (tvdb) {
      const ns = simklItemIsMovie(item) ? "movie" : "tv";
      tvdbToSimkl[`${ns}:${tvdb}`] = item.simklId;
    }
  }
  cache.tvdbToSimkl = tvdbToSimkl;
  return cache;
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

function writeLocalStorageBackup(profile: string, data: SimklCache): void {
  if (typeof window === "undefined" || typeof localStorage === "undefined") return;
  try {
    const lsKey = legacyCacheKey(profile);
    const fullPayload = serializeCacheForStorage(data, false);
    const ok = setItemWithRecovery(lsKey, fullPayload);
    if (!ok) {
      const slimPayload = serializeCacheForStorage(data, true);
      setItemWithRecovery(lsKey, slimPayload);
    }
  } catch (e) {
    console.error("Failed to save SIMKL cache asynchronously", e);
  }
}

function flushPendingWrite(): void {
  clearWriteTimer();
  const pw = pendingWrite;
  pendingWrite = null;
  if (!pw) return;
  const writeEpoch = profilePurgeEpoch.get(pw.profile) ?? 0;
  if (typeof indexedDB !== "undefined") {
    void writeIdbEntry(pw.key, { at: Date.now(), data: pw.data })
      .then((ok) => {
        if ((profilePurgeEpoch.get(pw.profile) ?? 0) !== writeEpoch) return;
        if (ok) {
          removeLegacyLocalKeys(pw.profile);
        } else {
          writeLocalStorageBackup(pw.profile, pw.data);
        }
      })
      .catch((e) => {
        if ((profilePurgeEpoch.get(pw.profile) ?? 0) !== writeEpoch) return;
        console.error("Failed to save SIMKL cache to IndexedDB", e);
        writeLocalStorageBackup(pw.profile, pw.data);
      });
    return;
  }
  writeLocalStorageBackup(pw.profile, pw.data);
}

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", flushPendingWrite);
}
if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushPendingWrite();
  });
}

export function hydrateLocalCache(): Promise<SimklCache | null> {
  const profile = activeProfileId();
  if (
    idbHydratedProfile === profile &&
    memoryCacheLoaded &&
    memoryCacheProfile === profile &&
    memoryCache !== null
  ) {
    return Promise.resolve(memoryCache);
  }
  const existing = hydrationInflight.get(profile);
  if (existing) return existing;

  let task: Promise<SimklCache | null> | null = null;
  task = (async (): Promise<SimklCache | null> => {
    const gen = storeGeneration;
    try {
      const entry = await idbCacheGet(simklIdbKey(profile)).catch(() => null);
      if (activeProfileId() !== profile) return null;
      if (gen !== storeGeneration) return memoryCache;
      const fromIdb =
        entry?.data && typeof entry.data === "object"
          ? ensureTvdbIndex(entry.data as SimklCache)
          : null;
      if (fromIdb) {
        memoryCache = fromIdb;
        memoryCacheLoaded = true;
        memoryCacheProfile = profile;
        idbHydratedProfile = profile;
        removeLegacyLocalKeys(profile);
        notifyCacheSubscribers();
        return fromIdb;
      }

      // Migrate legacy v2 cache from localStorage into IndexedDB once.
      const legacy = getLocalCache();
      if (activeProfileId() !== profile) return null;
      if (gen !== storeGeneration) return memoryCache;
      if (legacy) {
        const persisted = await writeIdbEntry(simklIdbKey(profile), {
          at: Date.now(),
          data: legacy,
        }).catch(() => false);
        if (activeProfileId() !== profile) return null;
        if (gen !== storeGeneration) return memoryCache;
        if (persisted) removeLegacyLocalKeys(profile);
        idbHydratedProfile = profile;
        notifyCacheSubscribers();
        return legacy;
      }

      memoryCache = null;
      memoryCacheLoaded = true;
      memoryCacheProfile = profile;
      idbHydratedProfile = profile;
      return null;
    } finally {
      if (hydrationInflight.get(profile) === task) {
        hydrationInflight.delete(profile);
      }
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
    if (item.watchedEpisodes && item.status === "completed") {
      const { watchedEpisodes: _, ...rest } = item;
      slimItems[k] = rest;
    } else {
      slimItems[k] = item;
    }
  }
  return JSON.stringify({ ...cache, items: slimItems });
}

export function saveLocalCache(
  cache: SimklCache,
  mutation?: { simklId: number; deleted?: boolean },
) {
  const profile = activeProfileId();
  const key = simklIdbKey(profile);
  // Snapshot the top-level cache reference on every save so React Object.is checks
  // and reference-based selectors invalidate even after in-place mutators.
  const snapshot: SimklCache = { ...cache };
  storeGeneration += 1;
  memoryCache = snapshot;
  memoryCacheLoaded = true;
  memoryCacheProfile = profile;
  idbHydratedProfile = profile;
  pendingWrite = { profile, key, data: snapshot };
  notifyCacheSubscribers(mutation);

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
  bumpProfilePurgeEpoch(profile);
  clearWriteTimer();
  pendingWrite = null;
  storeGeneration += 1;
  memoryCache = null;
  memoryCacheLoaded = true;
  memoryCacheProfile = profile;
  idbHydratedProfile = profile;
  mutationJournal = [];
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
  idbHydratedProfile = null;
  mutationJournal = [];
  hydrationInflight.clear();
  notifyCacheSubscribers();
}

export function purgeProfileCache(profileId: string): void {
  bumpProfilePurgeEpoch(profileId);
  if (pendingWrite?.profile === profileId) {
    clearWriteTimer();
    pendingWrite = null;
  }
  hydrationInflight.delete(profileId);
  if (memoryCacheProfile === profileId) {
    storeGeneration += 1;
    memoryCache = null;
    memoryCacheLoaded = false;
    memoryCacheProfile = null;
    idbHydratedProfile = null;
    mutationJournal = [];
    notifyCacheSubscribers();
  }
  removeLegacyLocalKeys(profileId);
  if (typeof indexedDB !== "undefined") {
    void idbCacheDelete(simklIdbKey(profileId)).catch(() => {});
  }
}

export function emptyCache(): SimklCache {
  return {
    schemaVersion: SIMKL_CACHE_SCHEMA_VERSION,
    lastSync: null,
    lastSyncedAt: null,
    activities: null,
    items: {},
    imdbToSimkl: {},
    tmdbToSimkl: {},
    tvdbToSimkl: {},
    malToSimkl: {},
    kitsuToSimkl: {},
    anilistToSimkl: {},
    anidbToSimkl: {},
    orphanRatings: {},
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
  if (ids.tvdb != null) {
    const tvdbKey = simklItemIsMovie(item) ? `movie:${ids.tvdb}` : `tv:${ids.tvdb}`;
    (cache.tvdbToSimkl ??= {})[tvdbKey] = simklId;
  }
  if (ids.mal != null) {
    cache.malToSimkl[String(ids.mal)] = simklId;
  }
  if (ids.kitsu != null) {
    cache.kitsuToSimkl[String(ids.kitsu)] = simklId;
  }
  if (ids.anilist != null) {
    (cache.anilistToSimkl ??= {})[String(ids.anilist)] = simklId;
  }
  if (ids.anidb != null) {
    (cache.anidbToSimkl ??= {})[String(ids.anidb)] = simklId;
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
      const movieKey = `movie:${item.ids.tmdb}`;
      const tvKey = `tv:${item.ids.tmdb}`;
      if (cache.tmdbToSimkl[movieKey] === simklId) delete cache.tmdbToSimkl[movieKey];
      if (cache.tmdbToSimkl[tvKey] === simklId) delete cache.tmdbToSimkl[tvKey];
    }
    if (item.ids.tvdb != null && cache.tvdbToSimkl) {
      const movieKey = `movie:${item.ids.tvdb}`;
      const tvKey = `tv:${item.ids.tvdb}`;
      if (cache.tvdbToSimkl[movieKey] === simklId) delete cache.tvdbToSimkl[movieKey];
      if (cache.tvdbToSimkl[tvKey] === simklId) delete cache.tvdbToSimkl[tvKey];
    }
    if (item.ids.mal != null && cache.malToSimkl[String(item.ids.mal)] === simklId) {
      delete cache.malToSimkl[String(item.ids.mal)];
    }
    if (item.ids.kitsu != null && cache.kitsuToSimkl[String(item.ids.kitsu)] === simklId) {
      delete cache.kitsuToSimkl[String(item.ids.kitsu)];
    }
    if (item.ids.anilist != null && cache.anilistToSimkl?.[String(item.ids.anilist)] === simklId) {
      delete cache.anilistToSimkl[String(item.ids.anilist)];
    }
    if (item.ids.anidb != null && cache.anidbToSimkl?.[String(item.ids.anidb)] === simklId) {
      delete cache.anidbToSimkl[String(item.ids.anidb)];
    }
    return;
  }
  for (const key of Object.keys(cache.imdbToSimkl)) {
    if (cache.imdbToSimkl[key] === simklId) delete cache.imdbToSimkl[key];
  }
  for (const key of Object.keys(cache.tmdbToSimkl)) {
    if (cache.tmdbToSimkl[key] === simklId) delete cache.tmdbToSimkl[key];
  }
  if (cache.tvdbToSimkl) {
    for (const key of Object.keys(cache.tvdbToSimkl)) {
      if (cache.tvdbToSimkl[key] === simklId) delete cache.tvdbToSimkl[key];
    }
  }
  for (const key of Object.keys(cache.malToSimkl)) {
    if (cache.malToSimkl[key] === simklId) delete cache.malToSimkl[key];
  }
  for (const key of Object.keys(cache.kitsuToSimkl)) {
    if (cache.kitsuToSimkl[key] === simklId) delete cache.kitsuToSimkl[key];
  }
  if (cache.anilistToSimkl) {
    for (const key of Object.keys(cache.anilistToSimkl)) {
      if (cache.anilistToSimkl[key] === simklId) delete cache.anilistToSimkl[key];
    }
  }
  if (cache.anidbToSimkl) {
    for (const key of Object.keys(cache.anidbToSimkl)) {
      if (cache.anidbToSimkl[key] === simklId) delete cache.anidbToSimkl[key];
    }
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
    const tvdb = validNumId(ids.tvdb);
    if (tvdb) {
      keys.push(`tvdb:${isMovie ? "movie" : "series"}:${tvdb}`);
    }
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
    if (cache.tvdbToSimkl) {
      for (const [k, v] of Object.entries(cache.tvdbToSimkl)) {
        if (v !== simklId) continue;
        const [kind, num] = k.split(":");
        if (num) {
          keys.push(`tvdb:${kind === "movie" ? "movie" : "series"}:${num}`);
        }
      }
    }
    for (const [k, v] of Object.entries(cache.malToSimkl)) if (v === simklId) keys.push(`mal:${k}`);
    for (const [k, v] of Object.entries(cache.kitsuToSimkl))
      if (v === simklId) keys.push(`kitsu:${k}`);
  }
  const simklKey = `simkl:${item.simklId}`;
  if (!keys.includes(simklKey)) keys.push(simklKey);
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
      : item.watchedEpisodes
        ? item.watchedEpisodes.filter((k) => Number(k.split(":")[0]) > 0).length
        : null;

  if (typeof item.nextToWatch === "string" && item.nextToWatch.length > 0) {
    const remaining =
      aired != null && watchedCount != null ? Math.max(1, aired - watchedCount) : null;
    return { kind: "watching", remaining };
  }
  if (item.nextToWatch === null) {
    // Simkl sets next_to_watch to null once the latest aired episode is watched,
    // even when earlier episodes were skipped. Only mark caught_up when no aired
    // regular episodes remain unwatched.
    if (aired != null && watchedCount != null && aired > watchedCount) {
      return { kind: "watching", remaining: aired - watchedCount };
    }
    return { kind: "caught_up" };
  }
  if (aired != null && watchedCount != null && aired > 0 && watchedCount >= aired) {
    return { kind: "caught_up" };
  }
  if (aired != null && watchedCount != null && aired > watchedCount) {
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
const STATUS_RANK: Record<WatchlistStatus, number> = {
  watching: 5,
  hold: 4,
  dropped: 3,
  completed: 2,
  plantowatch: 1,
};

function getDerivedIndexes(cache: SimklCache | null): DerivedIndexes {
  if (!cache) {
    return {
      version: -1,
      source: null,
      completedMovieIds: new Set(),
      completedSeriesIds: new Set(),
      allWatchedIds: new Set(),
      seriesBadges: new Map(),
      seriesStatuses: new Map(),
      counts: { movies: 0, shows: 0, anime: 0, total: 0 },
    };
  }
  if (
    derivedCache &&
    derivedCache.version === cacheVersion &&
    derivedCache.source === cache &&
    cache === memoryCache
  ) {
    return derivedCache;
  }

  const completedMovieIds = new Set<string>();
  const completedSeriesIds = new Set<string>();
  const allWatchedIds = new Set<string>();
  const seriesBadges = new Map<string, SimklSeriesBadgeState>();
  const seriesStatuses = new Map<string, WatchlistStatus>();
  let movies = 0;
  let shows = 0;
  let anime = 0;

  for (const item of Object.values(cache.items)) {
    if (item.type === "movie") movies += 1;
    else if (item.type === "anime") anime += 1;
    else shows += 1;

    const isMovie = simklItemIsMovie(item);
    const isCompletedMovie = isMovie && item.status === "completed";
    const isCompletedSeries = !isMovie && item.status === "completed";
    const isWatchedEntry =
      item.status === "completed" ||
      ((item.watchedEpisodes?.length ?? 0) > 0 &&
        (item.status === "watching" || item.status === "hold" || item.status === "dropped"));
    const seriesBadge = !isMovie ? computeSimklItemBadge(item) : null;

    if (!isCompletedMovie && !isWatchedEntry && !seriesBadge && isMovie) continue;
    const keys = simklItemAliasKeys(item, cache);
    if (isCompletedMovie) {
      for (const k of keys) completedMovieIds.add(k);
    }
    if (isCompletedSeries) {
      for (const k of keys) completedSeriesIds.add(k);
    }
    if (isWatchedEntry) {
      for (const k of keys) allWatchedIds.add(k);
    }
    if (!isMovie) {
      for (const k of keys) {
        if (ANIME_NATIVE_KEY.test(k)) {
          seriesStatuses.set(k, item.status);
        } else {
          const prevStatus = seriesStatuses.get(k);
          if (!prevStatus || STATUS_RANK[item.status] > STATUS_RANK[prevStatus]) {
            seriesStatuses.set(k, item.status);
          }
        }
      }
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
    source: cache,
    completedMovieIds,
    completedSeriesIds,
    allWatchedIds,
    seriesBadges,
    seriesStatuses,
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

export function getSimklSeriesStatus(
  metaId: string,
  altId?: string | null,
): WatchlistStatus | null {
  const cache = getLocalCache();
  if (!cache) return null;
  const idx = getDerivedIndexes(cache);
  return idx.seriesStatuses.get(metaId) ?? (altId ? (idx.seriesStatuses.get(altId) ?? null) : null);
}

export function getSimklCompletedIds(cache: SimklCache | null = getLocalCache()): Set<string> {
  const idx = getDerivedIndexes(cache);
  if (idx.completedSeriesIds.size === 0) return idx.completedMovieIds;
  const out = new Set(idx.completedMovieIds);
  for (const id of idx.completedSeriesIds) out.add(id);
  return out;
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
