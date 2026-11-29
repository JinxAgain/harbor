import { simklRequest } from "../client";
import { getSession } from "../session";
import { activeProfileId } from "@/lib/active-profile-id";
import type { WatchlistStatus } from "../list-status";
import { registerSimklUnifiedBridge, subscribeActivitiesMutation } from "./gate";
import {
  emptyCache,
  getLocalCache,
  getMutatedSimklIdsSince,
  getSimklCacheCounts,
  getSimklCacheVersion,
  hydrateLocalCache,
  indexItem,
  pruneItem,
  saveLocalCache,
  SIMKL_CACHE_SCHEMA_VERSION,
  simklItemAliasKeys,
  simklItemIsMovie,
  type RawIds,
  type SimklCache,
  type SimklCacheItem,
} from "./store";
import { addCachedEpisodesByTarget, removeCachedEpisodesByTarget } from "./targets";

export type SimklSyncPhase =
  | "idle"
  | "checking"
  | "syncing-shows"
  | "syncing-movies"
  | "syncing-anime"
  | "syncing-ratings"
  | "syncing-delta"
  | "pruning"
  | "error";

export type SimklSyncState = {
  phase: SimklSyncPhase;
  syncing: boolean;
  lastSync: string | null;
  lastSyncedAt: string | null;
  counts: { movies: number; shows: number; anime: number; total: number };
  error: string | null;
};

interface RawEpisode {
  number?: number;
  watched_at?: string | null;
  tvdb?: { season?: number; episode?: number };
}

interface RawSeason {
  number?: number;
  episodes?: RawEpisode[];
}

interface RawNode {
  title?: string;
  year?: number | null;
  ids?: RawIds;
  poster?: string | null;
}

interface RawEntry {
  status?: string;
  added_to_watchlist_at?: string;
  last_watched_at?: string | null;
  anime_type?: string | null;
  user_rating?: number | null;
  rating?: number | null;
  next_to_watch?: string | null;
  total_episodes_count?: number | null;
  not_aired_episodes_count?: number | null;
  watched_episodes_count?: number | null;
  movie?: RawNode;
  show?: RawNode;
  anime?: RawNode;
  seasons?: RawSeason[];
}

const WATCHING_REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;

interface RawAllItems {
  movies?: RawEntry[];
  shows?: RawEntry[];
  anime?: RawEntry[];
}

interface RawRatingEntry {
  rating?: number | null;
  user_rating?: number | null;
  movie?: { ids?: RawIds };
  show?: { ids?: RawIds };
  anime?: { ids?: RawIds };
}

interface RawRatingsResponse {
  movies?: RawRatingEntry[];
  shows?: RawRatingEntry[];
  anime?: RawRatingEntry[];
}

let syncState: SimklSyncState = {
  phase: "idle",
  syncing: false,
  lastSync: null,
  lastSyncedAt: null,
  counts: { movies: 0, shows: 0, anime: 0, total: 0 },
  error: null,
};
const syncStateListeners = new Set<() => void>();
let activeSyncPromise: Promise<SimklCache> | null = null;
let syncSession: ReturnType<typeof getSession> = null;
let syncProfile: string | null = null;
let syncGeneration = 0;
let lastActivitiesCheckAt = 0;
let lastActivitiesCheckProfile: string | null = null;
let lastActivitiesCheckSession: ReturnType<typeof getSession> = null;

function updateSyncState(patch: Partial<SimklSyncState>): void {
  syncState = { ...syncState, ...patch };
  for (const fn of syncStateListeners) fn();
}

export function resetSyncState(): void {
  syncGeneration += 1;
  activeSyncPromise = null;
  syncSession = null;
  syncProfile = null;
  lastActivitiesCheckAt = 0;
  lastActivitiesCheckProfile = null;
  lastActivitiesCheckSession = null;
  syncState = {
    phase: "idle",
    syncing: false,
    lastSync: null,
    lastSyncedAt: null,
    counts: { movies: 0, shows: 0, anime: 0, total: 0 },
    error: null,
  };
  for (const fn of syncStateListeners) fn();
}

export function getSimklSyncState(): SimklSyncState {
  return syncState;
}

export function subscribeSimklSyncState(fn: () => void): () => void {
  syncStateListeners.add(fn);
  return () => {
    syncStateListeners.delete(fn);
  };
}

function isStatus(s: string | undefined): s is WatchlistStatus {
  return (
    s === "watching" || s === "plantowatch" || s === "hold" || s === "completed" || s === "dropped"
  );
}

function getLatestTimestamp(...dates: Array<string | null | undefined>): string | null {
  let latest: string | null = null;
  let latestMs = -Infinity;
  for (const current of dates) {
    if (!current) continue;
    const ms = Date.parse(current);
    if (Number.isFinite(ms)) {
      if (ms > latestMs) {
        latestMs = ms;
        latest = current;
      }
    } else if (latest === null || current > latest) {
      latest = current;
    }
  }
  return latest;
}

function parseAndMergeEntry(cache: SimklCache, entry: RawEntry, type: "movie" | "show" | "anime") {
  const node =
    type === "movie"
      ? entry.movie
      : type === "anime"
        ? entry.anime || entry.show || entry.movie
        : entry.show;
  if (!node || !node.ids || !node.ids.simkl) return;

  const simklId = node.ids.simkl;
  const simklIdStr = String(simklId);

  let status: WatchlistStatus = "plantowatch";
  if (entry.status && isStatus(entry.status)) {
    status = entry.status;
  }

  const hasRatingField = entry.user_rating !== undefined || entry.rating !== undefined;
  let userRating: number | null = null;
  if (entry.user_rating != null) {
    userRating = entry.user_rating;
  } else if (entry.rating != null) {
    userRating = entry.rating;
  }

  let watchedEpisodes: string[] | undefined;
  let episodeWatchedAt: Record<string, number> | undefined;
  let tvdbEpisodes: string[] | undefined;
  let tvdbEpisodeWatchedAt: Record<string, number> | undefined;
  if (type !== "movie" && entry.seasons) {
    const eps: string[] = [];
    const epTimes: Record<string, number> = {};
    const tvdbEps: string[] = [];
    const tvdbTimes: Record<string, number> = {};
    for (const s of entry.seasons) {
      if (s.number == null) continue;
      for (const ep of s.episodes ?? []) {
        if (ep.number == null) continue;
        // Preserve watched episodes even when Simkl omits per-episode watched_at timestamps.
        const key = `${s.number}:${ep.number}`;
        eps.push(key);
        const at = ep.watched_at ? Date.parse(ep.watched_at) : NaN;
        const validAt = Number.isFinite(at) && at > 0 ? at : null;
        if (validAt !== null) epTimes[key] = validAt;
        if (type === "anime" && ep.tvdb?.season != null && ep.tvdb?.episode != null) {
          const tvdbKey = `${ep.tvdb.season}:${ep.tvdb.episode}`;
          tvdbEps.push(tvdbKey);
          if (validAt !== null) tvdbTimes[tvdbKey] = validAt;
        }
      }
    }
    watchedEpisodes = eps;
    episodeWatchedAt = epTimes;
    if (type === "anime") {
      tvdbEpisodes = tvdbEps;
      tvdbEpisodeWatchedAt = tvdbTimes;
    }
  }

  const existing = cache.items[simklIdStr];
  const orphanRating = existing == null ? cache.orphanRatings?.[simklIdStr] : undefined;
  if (orphanRating !== undefined && cache.orphanRatings) {
    delete cache.orphanRatings[simklIdStr];
  }
  const clearedByPlanToWatch = status === "plantowatch" && !entry.seasons;
  const lastWatchedAt = entry.last_watched_at ?? existing?.lastWatchedAt ?? null;
  const addedAt = entry.added_to_watchlist_at ?? existing?.addedAt ?? null;
  const item: SimklCacheItem = {
    simklId,
    type,
    animeType: entry.anime_type ?? existing?.animeType ?? null,
    title: node.title ?? existing?.title ?? "",
    year: node.year ?? existing?.year ?? null,
    status,
    userRating: hasRatingField ? userRating : (existing?.userRating ?? orphanRating ?? null),
    watchedAt: entry.last_watched_at ?? entry.added_to_watchlist_at ?? existing?.watchedAt ?? null,
    lastWatchedAt,
    addedAt,
    watchedEpisodes: clearedByPlanToWatch
      ? undefined
      : (watchedEpisodes ?? existing?.watchedEpisodes),
    episodeWatchedAt: clearedByPlanToWatch
      ? undefined
      : (episodeWatchedAt ?? existing?.episodeWatchedAt),
    tvdbEpisodes: clearedByPlanToWatch ? undefined : (tvdbEpisodes ?? existing?.tvdbEpisodes),
    tvdbEpisodeWatchedAt: clearedByPlanToWatch
      ? undefined
      : (tvdbEpisodeWatchedAt ?? existing?.tvdbEpisodeWatchedAt),
    nextToWatch:
      "next_to_watch" in entry
        ? (entry.next_to_watch ?? null)
        : clearedByPlanToWatch
          ? undefined
          : existing?.nextToWatch,
    totalEpisodesCount:
      typeof entry.total_episodes_count === "number"
        ? entry.total_episodes_count
        : existing?.totalEpisodesCount,
    notAiredEpisodesCount:
      "not_aired_episodes_count" in entry
        ? typeof entry.not_aired_episodes_count === "number"
          ? entry.not_aired_episodes_count
          : 0
        : existing?.notAiredEpisodesCount,
    watchedEpisodesCount:
      typeof entry.watched_episodes_count === "number"
        ? entry.watched_episodes_count
        : clearedByPlanToWatch
          ? undefined
          : existing?.watchedEpisodesCount,
    poster:
      (entry.anime?.poster || entry.show?.poster || entry.movie?.poster) ??
      existing?.poster ??
      null,
    ids: { ...existing?.ids, ...node.ids, simkl: simklId },
  };

  cache.items[simklIdStr] = item;
  indexItem(cache, item, node.ids);
}

function mergeRatings(cache: SimklCache, ratings: RawRatingsResponse) {
  const mergeList = (list: RawRatingEntry[] | undefined, type: "movie" | "show" | "anime") => {
    for (const entry of list ?? []) {
      const node =
        type === "movie"
          ? entry.movie
          : type === "anime"
            ? entry.anime || entry.show || entry.movie
            : entry.show;
      if (!node?.ids?.simkl) continue;
      const simklId = node.ids.simkl;
      const simklIdStr = String(simklId);

      const score =
        entry.user_rating !== undefined ? (entry.user_rating ?? null) : (entry.rating ?? null);
      const existing = cache.items[simklIdStr];
      if (existing) {
        existing.userRating = score;
      } else if (score != null) {
        (cache.orphanRatings ??= {})[simklIdStr] = score;
      } else if (cache.orphanRatings) {
        delete cache.orphanRatings[simklIdStr];
      }
    }
  };
  mergeList(ratings.movies, "movie");
  mergeList(ratings.shows, "show");
  mergeList(ratings.anime, "anime");
}

function applyActivities(cache: SimklCache, activities: any) {
  const tvShowsRatedAt = activities.shows?.rated_at || activities.tv_shows?.rated_at;
  const ratingsTimestamp = getLatestTimestamp(
    activities.movies?.rated_at,
    tvShowsRatedAt,
    activities.anime?.rated_at,
  );
  cache.schemaVersion = SIMKL_CACHE_SCHEMA_VERSION;
  cache.lastSync = activities.all || new Date().toISOString();
  cache.activities = {
    movies: activities.movies?.all ?? null,
    shows: activities.shows?.all ?? activities.tv_shows?.all ?? null,
    anime: activities.anime?.all ?? null,
    ratings: ratingsTimestamp,
  };
}

function isHttp400(err: unknown): boolean {
  return Boolean(
    err &&
    typeof err === "object" &&
    "status" in err &&
    (err as { status?: number }).status === 400,
  );
}

async function pullFullType(kind: "shows" | "movies" | "anime"): Promise<RawAllItems> {
  if (kind === "anime") {
    return simklRequest<RawAllItems>(
      "/sync/all-items/anime/all?extended=full_anime_seasons&episode_watched_at=yes&next_watch_info=yes",
    ).catch((err) => {
      if (!isHttp400(err)) throw err;
      return simklRequest<RawAllItems>(
        "/sync/all-items/anime/all?extended=full&episode_watched_at=yes",
      ).catch((err2) => {
        if (!isHttp400(err2)) throw err2;
        return simklRequest<RawAllItems>("/sync/all-items/anime/all");
      });
    });
  }
  if (kind === "movies") {
    return simklRequest<RawAllItems>("/sync/all-items/movies/all?extended=full").catch((err) => {
      if (isHttp400(err)) {
        return simklRequest<RawAllItems>("/sync/all-items/movies/all");
      }
      throw err;
    });
  }
  return simklRequest<RawAllItems>(
    "/sync/all-items/shows/all?extended=full&episode_watched_at=yes&next_watch_info=yes",
  ).catch((err) => {
    if (!isHttp400(err)) throw err;
    return simklRequest<RawAllItems>(
      "/sync/all-items/shows/all?extended=full&episode_watched_at=yes",
    ).catch((err2) => {
      if (!isHttp400(err2)) throw err2;
      return simklRequest<RawAllItems>("/sync/all-items/shows/all");
    });
  });
}

async function pullWatchingList(kind: "shows" | "anime"): Promise<RawAllItems> {
  if (kind === "anime") {
    return simklRequest<RawAllItems>(
      "/sync/all-items/anime/watching?extended=full_anime_seasons&episode_watched_at=yes&next_watch_info=yes",
    ).catch((err) => {
      if (!isHttp400(err)) throw err;
      return simklRequest<RawAllItems>(
        "/sync/all-items/anime/watching?extended=full&episode_watched_at=yes",
      ).catch((err2) => {
        if (!isHttp400(err2)) throw err2;
        return simklRequest<RawAllItems>("/sync/all-items/anime/watching");
      });
    });
  }
  return simklRequest<RawAllItems>(
    "/sync/all-items/shows/watching?extended=full&episode_watched_at=yes&next_watch_info=yes",
  ).catch((err) => {
    if (isHttp400(err)) {
      return simklRequest<RawAllItems>("/sync/all-items/shows/watching");
    }
    throw err;
  });
}

function isItemMovie(item: SimklCacheItem): boolean {
  if (typeof simklItemIsMovie === "function") return simklItemIsMovie(item);
  return item.type === "movie" || (item.type === "anime" && item.animeType === "movie");
}

function hasWatchingSeries(cache: SimklCache): boolean {
  for (const item of Object.values(cache.items)) {
    if (!isItemMovie(item) && item.status === "watching") return true;
  }
  return false;
}

function isWatchingRefreshDue(cache: SimklCache, nowMs = Date.now()): boolean {
  if (!hasWatchingSeries(cache)) return false;
  if (!cache.lastWatchingRefresh) return true;
  const ts = Date.parse(cache.lastWatchingRefresh);
  return !Number.isFinite(ts) || nowMs - ts >= WATCHING_REFRESH_INTERVAL_MS;
}

type RefreshedWatchingBatch = {
  refreshedIds: Set<number>;
  entries: Array<{ type: "show" | "anime"; entry: RawEntry }>;
};

async function pullCompletedType(kind: "shows" | "anime"): Promise<RawAllItems | null> {
  const fullPath =
    kind === "anime"
      ? "/sync/all-items/anime/completed?extended=full_anime_seasons&episode_watched_at=yes"
      : "/sync/all-items/shows/completed?extended=full&episode_watched_at=yes";
  return simklRequest<RawAllItems>(fullPath)
    .catch((err) => {
      if (!isHttp400(err)) throw err;
      return simklRequest<RawAllItems>(`/sync/all-items/${kind}/completed`);
    })
    .catch(() => null);
}

async function refreshWatchingProgress(cache: SimklCache): Promise<RefreshedWatchingBatch> {
  const [showsData, animeData] = await Promise.all([
    pullWatchingList("shows"),
    pullWatchingList("anime"),
  ]);
  const refreshedIds = new Set<number>();
  const entries: Array<{ type: "show" | "anime"; entry: RawEntry }> = [];
  for (const entry of showsData?.shows ?? []) {
    const id = entry.show?.ids?.simkl;
    if (typeof id === "number") refreshedIds.add(id);
    entries.push({ type: "show", entry });
    parseAndMergeEntry(cache, entry, "show");
  }
  for (const entry of animeData?.anime ?? []) {
    const node = entry.anime || entry.show || entry.movie;
    const id = node?.ids?.simkl;
    if (typeof id === "number") refreshedIds.add(id);
    entries.push({ type: "anime", entry });
    parseAndMergeEntry(cache, entry, "anime");
  }

  // Reconcile previously-watching shows that disappeared from the watching list
  // (e.g., auto-completed by Simkl after series finale without user activity).
  let vanishedShows = false;
  let vanishedAnime = false;
  const vanishedIds = new Set<number>();
  for (const item of Object.values(cache.items)) {
    if (!isItemMovie(item) && item.status === "watching" && !refreshedIds.has(item.simklId)) {
      vanishedIds.add(item.simklId);
      if (item.type === "anime") vanishedAnime = true;
      else vanishedShows = true;
    }
  }
  if (vanishedIds.size > 0) {
    const [completedShows, completedAnime] = await Promise.all([
      vanishedShows ? pullCompletedType("shows") : Promise.resolve(null),
      vanishedAnime ? pullCompletedType("anime") : Promise.resolve(null),
    ]);
    for (const entry of completedShows?.shows ?? []) {
      const id = entry.show?.ids?.simkl;
      if (typeof id === "number" && vanishedIds.has(id)) {
        entries.push({ type: "show", entry });
        parseAndMergeEntry(cache, entry, "show");
      }
    }
    for (const entry of completedAnime?.anime ?? []) {
      const node = entry.anime || entry.show || entry.movie;
      const id = node?.ids?.simkl;
      if (typeof id === "number" && vanishedIds.has(id)) {
        entries.push({ type: "anime", entry });
        parseAndMergeEntry(cache, entry, "anime");
      }
    }
  }

  cache.lastWatchingRefresh = new Date().toISOString();
  return { refreshedIds, entries };
}

async function bootstrapCache(
  activities: any,
  guard: (patch: Partial<SimklSyncState>) => void,
): Promise<SimklCache> {
  const cache = emptyCache();

  guard({ phase: "syncing-shows" });
  const showsData = await pullFullType("shows");
  for (const entry of showsData?.shows ?? []) {
    parseAndMergeEntry(cache, entry, "show");
  }

  guard({ phase: "syncing-movies" });
  const moviesData = await pullFullType("movies");
  for (const entry of moviesData?.movies ?? []) {
    parseAndMergeEntry(cache, entry, "movie");
  }

  guard({ phase: "syncing-anime" });
  const animeData = await pullFullType("anime");
  for (const entry of animeData?.anime ?? []) {
    parseAndMergeEntry(cache, entry, "anime");
  }

  guard({ phase: "syncing-ratings" });
  let ratingsFailed = false;
  try {
    const ratingsData = await simklRequest<RawRatingsResponse>("/sync/ratings");
    mergeRatings(cache, ratingsData ?? {});
  } catch {
    ratingsFailed = true;
  }

  if (activities) {
    applyActivities(cache, activities);
    if (ratingsFailed && cache.activities) {
      cache.activities.ratings = null;
    }
  } else {
    cache.schemaVersion = SIMKL_CACHE_SCHEMA_VERSION;
  }
  cache.lastWatchingRefresh = new Date().toISOString();

  return cache;
}

async function pullDelta(dateFrom: string): Promise<RawAllItems> {
  return simklRequest<RawAllItems>(
    `/sync/all-items?date_from=${dateFrom}&extended=full_anime_seasons&episode_watched_at=yes&next_watch_info=yes`,
  ).catch((err) => {
    if (!isHttp400(err)) throw err;
    return simklRequest<RawAllItems>(
      `/sync/all-items?date_from=${dateFrom}&extended=full&episode_watched_at=yes`,
    ).catch((err2) => {
      if (!isHttp400(err2)) throw err2;
      return simklRequest<RawAllItems>(`/sync/all-items?date_from=${dateFrom}`);
    });
  });
}

async function performDeltaSync(
  cache: SimklCache,
  activities: any,
  guard: (patch: Partial<SimklSyncState>) => void,
): Promise<SimklCache> {
  const currentLastSync = cache.lastSync;
  if (activities.all && activities.all === currentLastSync) {
    return cache;
  }

  guard({ phase: "syncing-delta" });
  const dateFrom = currentLastSync ? encodeURIComponent(currentLastSync) : "";
  const deltaData = await pullDelta(dateFrom);

  for (const entry of deltaData?.shows ?? []) {
    parseAndMergeEntry(cache, entry, "show");
  }
  for (const entry of deltaData?.movies ?? []) {
    parseAndMergeEntry(cache, entry, "movie");
  }
  for (const entry of deltaData?.anime ?? []) {
    parseAndMergeEntry(cache, entry, "anime");
  }

  const moviesRemoved = activities.movies?.removed_from_list;
  const tvShowsRemoved =
    activities.shows?.removed_from_list || activities.tv_shows?.removed_from_list;
  const animeRemoved = activities.anime?.removed_from_list;

  const isRemovedSinceLastSync = (removedDate: string | null | undefined) => {
    if (!removedDate || !currentLastSync) return false;
    const removedMs = Date.parse(removedDate);
    const lastMs = Date.parse(currentLastSync);
    if (Number.isFinite(removedMs) && Number.isFinite(lastMs)) {
      return removedMs > lastMs;
    }
    return removedDate > currentLastSync;
  };

  const hasRemovals =
    isRemovedSinceLastSync(moviesRemoved) ||
    isRemovedSinceLastSync(tvShowsRemoved) ||
    isRemovedSinceLastSync(animeRemoved);

  if (hasRemovals) {
    guard({ phase: "pruning" });
    const idsOnlyData = await simklRequest<RawAllItems>(
      "/sync/all-items?extended=simkl_ids_only",
    ).catch((err) => {
      if (isHttp400(err)) {
        return simklRequest<RawAllItems>("/sync/all-items");
      }
      throw err;
    });

    const validShape =
      idsOnlyData != null &&
      typeof idsOnlyData === "object" &&
      (Array.isArray(idsOnlyData.movies) ||
        Array.isArray(idsOnlyData.shows) ||
        Array.isArray(idsOnlyData.anime));
    if (!validShape) {
      throw new Error("Invalid SIMKL ids-only pruning payload");
    }

    const validIds = new Set<number>();
    const addIds = (entries: RawEntry[] | undefined, type: "movie" | "show" | "anime") => {
      for (const e of entries ?? []) {
        const node =
          type === "movie" ? e.movie : type === "anime" ? e.anime || e.show || e.movie : e.show;
        if (node?.ids?.simkl) {
          validIds.add(node.ids.simkl);
        }
      }
    };
    addIds(idsOnlyData.movies, "movie");
    addIds(idsOnlyData.shows, "show");
    addIds(idsOnlyData.anime, "anime");

    for (const simklIdStr of Object.keys(cache.items)) {
      const item = cache.items[simklIdStr];
      if (!validIds.has(item.simklId)) {
        pruneItem(cache, item.simklId);
      }
    }
  }

  const tvShowsRatedAt = activities.shows?.rated_at || activities.tv_shows?.rated_at;
  const nextRatings = getLatestTimestamp(
    activities.movies?.rated_at,
    tvShowsRatedAt,
    activities.anime?.rated_at,
  );
  if (nextRatings && nextRatings !== cache.activities?.ratings) {
    guard({ phase: "syncing-ratings" });
    const ratingsQuery = cache.activities?.ratings
      ? `?date_from=${encodeURIComponent(cache.activities.ratings)}`
      : "";
    const ratingsData = await simklRequest<RawRatingsResponse>(`/sync/ratings${ratingsQuery}`);
    mergeRatings(cache, ratingsData ?? {});
  }

  applyActivities(cache, activities);
  // Newly aired episodes do not bump /sync/activities, so periodically refresh
  // in-progress shows to update next_to_watch and unwatched aired counts.
  if (isWatchingRefreshDue(cache)) {
    await refreshWatchingProgress(cache).catch(() => {});
  }
  return cache;
}

function reconcileMidSyncMutations(cache: SimklCache, beforeVersion: number): void {
  const currentVersion = getSimklCacheVersion?.() ?? 0;
  if (currentVersion === beforeVersion) return;
  const mutations = getMutatedSimklIdsSince?.(beforeVersion);
  const latest = getLocalCache();
  if (!mutations || mutations.size === 0) return;
  for (const [simklId, deleted] of mutations) {
    const idStr = String(simklId);
    if (deleted) {
      pruneItem(cache, simklId);
      if (cache.orphanRatings) delete cache.orphanRatings[idStr];
      continue;
    }
    const latestItem = latest?.items[idStr];
    if (latestItem) {
      cache.items[idStr] = structuredClone(latestItem);
      indexItem(cache, cache.items[idStr], latestItem.ids);
    } else if (latest?.orphanRatings && idStr in latest.orphanRatings) {
      (cache.orphanRatings ??= {})[idStr] = latest.orphanRatings[idStr];
    } else if (cache.orphanRatings && idStr in cache.orphanRatings) {
      delete cache.orphanRatings[idStr];
    }
  }
}

function isNewerIso(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const ams = Date.parse(a);
  const bms = Date.parse(b);
  if (Number.isFinite(ams) && Number.isFinite(bms)) return ams > bms;
  return a > b;
}

export function syncWatchlistCache(opts?: {
  forceFull?: boolean;
  cooldownMs?: number;
}): Promise<SimklCache> {
  const ownerSession = getSession();
  const ownerProfile = activeProfileId();
  const forceFull = opts?.forceFull === true;
  const cooldownMs = opts?.cooldownMs ?? 0;
  if (!forceFull && cooldownMs > 0 && ownerSession) {
    const cached = getLocalCache();
    if (
      cached &&
      cached.lastSync &&
      cached.schemaVersion === SIMKL_CACHE_SCHEMA_VERSION &&
      !isWatchingRefreshDue(cached) &&
      lastActivitiesCheckProfile === ownerProfile &&
      lastActivitiesCheckSession === ownerSession &&
      Date.now() - lastActivitiesCheckAt < cooldownMs
    ) {
      return Promise.resolve(cached);
    }
  }
  if (
    !forceFull &&
    activeSyncPromise &&
    syncSession === ownerSession &&
    syncProfile === ownerProfile
  ) {
    return activeSyncPromise;
  }
  const myGen = ++syncGeneration;
  syncSession = ownerSession;
  syncProfile = ownerProfile;

  const guardState = (patch: Partial<SimklSyncState>) => {
    if (myGen === syncGeneration) updateSyncState(patch);
  };

  let request: Promise<SimklCache> | undefined;
  const supersededResult = () => {
    if (
      activeSyncPromise &&
      activeSyncPromise !== request &&
      syncSession === ownerSession &&
      syncProfile === ownerProfile
    ) {
      return activeSyncPromise;
    }
    return Promise.resolve(getLocalCache() ?? emptyCache());
  };

  request = (async () => {
    const priorCounts = getSimklCacheCounts?.(getLocalCache()) ?? {
      movies: 0,
      shows: 0,
      anime: 0,
      total: 0,
    };
    guardState({
      phase: "checking",
      syncing: true,
      error: null,
      counts: priorCounts,
    });
    try {
      const session = getSession();
      if (!session) {
        throw new Error("User not authenticated");
      }

      if (typeof hydrateLocalCache === "function") {
        await hydrateLocalCache();
      }
      if (myGen !== syncGeneration) {
        return supersededResult();
      }
      // Capture cache version before /sync/activities so local mutations made while
      // the activities check is in flight are detected and preserved on reconciliation.
      const beforeVersion = getSimklCacheVersion?.() ?? 0;
      const preActivitiesSaved = getLocalCache();
      if (getSession() !== ownerSession || activeProfileId() !== ownerProfile) {
        throw new Error("SIMKL session changed");
      }

      const activities = await simklRequest<any>("/sync/activities");
      if (myGen !== syncGeneration) {
        return supersededResult();
      }
      if (getSession() !== ownerSession || activeProfileId() !== ownerProfile) {
        throw new Error("SIMKL session changed");
      }
      lastActivitiesCheckAt = Date.now();
      lastActivitiesCheckProfile = ownerProfile;
      lastActivitiesCheckSession = ownerSession;

      const saved = getLocalCache() ?? preActivitiesSaved;
      const canSkipDelta =
        !forceFull &&
        saved &&
        saved.lastSync &&
        saved.schemaVersion === SIMKL_CACHE_SCHEMA_VERSION &&
        activities?.all &&
        activities.all === saved.lastSync;

      let cache: SimklCache;
      let shouldSave = !canSkipDelta;
      if (canSkipDelta && saved) {
        if (isWatchingRefreshDue(saved)) {
          const next = structuredClone(saved);
          const batch = await refreshWatchingProgress(next).catch(() => null);
          if (batch) {
            if ((getSimklCacheVersion?.() ?? 0) !== beforeVersion) {
              // Merge refreshed watching entries onto the latest cache so mid-flight
              // optimistic updates and deletions from the user are never overwritten.
              const latest = structuredClone(getLocalCache() ?? next);
              const mutations = getMutatedSimklIdsSince?.(beforeVersion);
              for (const { type, entry } of batch.entries) {
                const node =
                  type === "anime" ? entry.anime || entry.show || entry.movie : entry.show;
                const sid = node?.ids?.simkl;
                if (sid != null && mutations?.has(sid)) continue;
                const existing = sid != null ? latest.items[String(sid)] : undefined;
                if (isNewerIso(existing?.lastWatchedAt, entry.last_watched_at)) {
                  continue;
                }
                parseAndMergeEntry(latest, entry, type);
              }
              latest.lastWatchingRefresh = next.lastWatchingRefresh;
              cache = latest;
            } else {
              cache = next;
            }
            shouldSave = true;
          } else {
            cache = saved;
            shouldSave = false;
          }
        } else {
          cache = saved;
        }
      } else if (
        forceFull ||
        !saved ||
        !saved.lastSync ||
        saved.schemaVersion !== SIMKL_CACHE_SCHEMA_VERSION
      ) {
        cache = await bootstrapCache(activities, guardState);
        reconcileMidSyncMutations(cache, beforeVersion);
      } else {
        cache = saved ? structuredClone(saved) : emptyCache();
        if (activities) {
          cache = await performDeltaSync(cache, activities, guardState);
        }
        reconcileMidSyncMutations(cache, beforeVersion);
      }

      if (myGen !== syncGeneration) {
        return supersededResult();
      }
      if (getSession() !== ownerSession || activeProfileId() !== ownerProfile) {
        throw new Error("SIMKL session changed");
      }
      const syncedAt = new Date().toISOString();
      if (shouldSave) {
        cache.lastSyncedAt = syncedAt;
        saveLocalCache(cache);
      } else {
        cache.lastSyncedAt = syncedAt;
      }
      guardState({
        phase: "idle",
        syncing: false,
        lastSync: cache.lastSync,
        lastSyncedAt: syncedAt,
        counts: getSimklCacheCounts?.(cache) ?? {
          movies: 0,
          shows: 0,
          anime: 0,
          total: Object.keys(cache.items).length,
        },
        error: null,
      });
      return cache;
    } catch (err) {
      if (myGen === syncGeneration) {
        updateSyncState({
          phase: "error",
          syncing: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      throw err;
    } finally {
      if (
        syncSession === ownerSession &&
        syncProfile === ownerProfile &&
        activeSyncPromise === request
      ) {
        activeSyncPromise = null;
      }
    }
  })();

  activeSyncPromise = request;
  return request;
}

export async function getCachedSimklData(): Promise<{
  statuses: Map<string, WatchlistStatus>;
  watched: Map<string, Set<string>>;
}> {
  if (typeof hydrateLocalCache === "function") {
    await hydrateLocalCache();
  }
  let cache = getLocalCache();
  if (!cache || !cache.lastSync) {
    cache = await syncWatchlistCache().catch(() => null);
  }

  const statuses = new Map<string, WatchlistStatus>();
  const watched = new Map<string, Set<string>>();

  if (!cache) {
    return { statuses, watched };
  }

  const STATUS_PRIORITY: Record<WatchlistStatus, number> = {
    watching: 5,
    hold: 4,
    dropped: 3,
    completed: 2,
    plantowatch: 1,
  };

  for (const item of Object.values(cache.items)) {
    const keys =
      typeof simklItemAliasKeys === "function"
        ? simklItemAliasKeys(item, cache)
        : Object.entries(cache.imdbToSimkl)
            .filter(([, sId]) => sId === item.simklId)
            .map(([k]) => k);
    const isAnime = item.type === "anime";
    const nativeEps =
      item.watchedEpisodes && item.watchedEpisodes.length > 0
        ? new Set(item.watchedEpisodes)
        : null;
    const tvdbEps =
      item.tvdbEpisodes && item.tvdbEpisodes.length > 0 ? new Set(item.tvdbEpisodes) : null;
    for (const k of keys) {
      const isNative = /^(mal|kitsu|anilist|anidb|simkl):/.test(k);
      if (isNative) {
        statuses.set(k, item.status);
      } else {
        const prev = statuses.get(k);
        if (!prev || STATUS_PRIORITY[item.status] > STATUS_PRIORITY[prev]) {
          statuses.set(k, item.status);
        }
      }
      const keyEps = isAnime && !isNative ? tvdbEps : nativeEps;
      if (keyEps && keyEps.size > 0) {
        const prevSet = watched.get(k);
        if (prevSet) {
          for (const ep of keyEps) prevSet.add(ep);
        } else {
          watched.set(k, new Set(keyEps));
        }
      }
    }
  }

  return { statuses, watched };
}

registerSimklUnifiedBridge?.({
  getCache: () => getLocalCache(),
  getCacheVersion: () => getSimklCacheVersion?.() ?? 0,
  syncCache: (opts) => syncWatchlistCache({ cooldownMs: 20_000, ...opts }),
  onAddEpisodes: (ids, season, episodes) => {
    addCachedEpisodesByTarget?.(ids as RawIds, season, episodes);
  },
});

subscribeActivitiesMutation?.((mutation) => {
  lastActivitiesCheckAt = 0;
  if (mutation?.kind === "remove-episodes") {
    removeCachedEpisodesByTarget?.(mutation.ids as RawIds, mutation.season, mutation.episodes);
  }
});
