import type { SimklTarget } from "../types";
import type { WatchlistStatus } from "../list-status";
import { getSimklUnifiedBridge } from "./gate";
import {
  getLocalCache,
  indexItem,
  pruneItem,
  saveLocalCache,
  type RawIds,
  type SimklCache,
  type SimklCacheItem,
} from "./store";

function targetIds(target: SimklTarget): RawIds | undefined {
  const ids =
    target.kind === "episode"
      ? target.show.ids
      : target.kind === "anime-episode"
        ? target.anime.ids
        : target.ids;
  return ids as RawIds;
}

function targetType(target: SimklTarget): "movie" | "show" | "anime" {
  if (target.kind === "movie") return "movie";
  if (target.kind === "anime" || target.kind === "anime-episode") return "anime";
  return "show";
}

function cachedTargetId(cache: SimklCache, target: SimklTarget): number | undefined {
  const ids = targetIds(target);
  if (!ids) return undefined;
  if (ids.simkl != null) return ids.simkl;
  // Detail pages normally carry provider IDs, while cached items use SIMKL IDs.
  // Keep movie and TV namespaces separate when resolving the same TMDB number.
  return (
    (ids.imdb ? cache.imdbToSimkl[ids.imdb] : undefined) ??
    (ids.tmdb != null
      ? cache.tmdbToSimkl[`${targetType(target) === "movie" ? "movie" : "tv"}:${ids.tmdb}`]
      : undefined) ??
    (ids.mal != null ? cache.malToSimkl[String(ids.mal)] : undefined) ??
    (ids.kitsu != null ? cache.kitsuToSimkl[String(ids.kitsu)] : undefined)
  );
}

export function updateCachedStatus(
  simklId: number,
  type: "movie" | "show" | "anime",
  title: string,
  year: number | null,
  status: WatchlistStatus | null,
  externalIds?: RawIds,
) {
  const cache = getLocalCache();
  if (!cache) return;

  const simklIdStr = String(simklId);
  if (status === null) {
    pruneItem(cache, simklId);
  } else {
    const existing = cache.items[simklIdStr];
    const nowIso = new Date().toISOString();
    const item: SimklCacheItem = {
      simklId,
      type,
      animeType: existing?.animeType ?? null,
      title: title || existing?.title || "",
      year: year ?? existing?.year ?? null,
      status,
      userRating: existing?.userRating ?? null,
      watchedAt: status === "completed" ? nowIso : (existing?.watchedAt ?? nowIso),
      lastWatchedAt: status === "completed" ? nowIso : (existing?.lastWatchedAt ?? null),
      addedAt: existing?.addedAt ?? nowIso,
      watchedEpisodes: existing?.watchedEpisodes,
      episodeWatchedAt: existing?.episodeWatchedAt,
      tvdbEpisodes: existing?.tvdbEpisodes,
      tvdbEpisodeWatchedAt: existing?.tvdbEpisodeWatchedAt,
      poster: existing?.poster ?? null,
      ids: existing?.ids,
    };
    cache.items[simklIdStr] = item;
    if (externalIds) {
      indexItem(cache, item, externalIds);
    }
  }

  saveLocalCache(cache);
}

export function updateCachedStatusByTarget(target: SimklTarget, status: WatchlistStatus | null) {
  const cache = getLocalCache();
  if (!cache) return;
  const ids = targetIds(target);
  const simklId = cachedTargetId(cache, target);
  if (simklId == null) {
    if (status !== null) {
      void getSimklUnifiedBridge?.()
        ?.syncCache()
        .catch(() => {});
    }
    return;
  }
  updateCachedStatus(simklId, targetType(target), "", null, status, ids);
}

export function addCachedEpisodesByTarget(
  ids: RawIds,
  season: number,
  episodes: number[],
  watchedAtMs = Date.now(),
) {
  if (episodes.length === 0) return;
  const cache = getLocalCache();
  if (!cache) return;
  const simklId =
    ids.simkl ??
    (ids.imdb ? cache.imdbToSimkl[ids.imdb] : undefined) ??
    (ids.tmdb != null ? cache.tmdbToSimkl[`tv:${ids.tmdb}`] : undefined) ??
    (ids.mal != null ? cache.malToSimkl[String(ids.mal)] : undefined) ??
    (ids.kitsu != null ? cache.kitsuToSimkl[String(ids.kitsu)] : undefined);
  if (simklId == null) {
    void getSimklUnifiedBridge?.()
      ?.syncCache()
      .catch(() => {});
    return;
  }

  const existing = cache.items[String(simklId)];
  if (!existing) {
    void getSimklUnifiedBridge?.()
      ?.syncCache()
      .catch(() => {});
    return;
  }

  const set = new Set(existing.watchedEpisodes ?? []);
  const times = { ...existing.episodeWatchedAt };
  for (const ep of episodes) {
    const key = `${season}:${ep}`;
    set.add(key);
    times[key] = watchedAtMs;
  }
  const iso = new Date(watchedAtMs).toISOString();
  cache.items[String(simklId)] = {
    ...existing,
    status: existing.status === "plantowatch" ? "watching" : existing.status,
    watchedAt: iso,
    lastWatchedAt: iso,
    watchedEpisodes: [...set],
    episodeWatchedAt: times,
  };
  saveLocalCache(cache);
}

export function removeCachedEpisodesByTarget(ids: RawIds, season: number, episodes: number[]) {
  if (episodes.length === 0) return;
  const cache = getLocalCache();
  if (!cache) return;
  const simklId =
    ids.simkl ??
    (ids.imdb ? cache.imdbToSimkl[ids.imdb] : undefined) ??
    (ids.tmdb != null ? cache.tmdbToSimkl[`tv:${ids.tmdb}`] : undefined) ??
    (ids.mal != null ? cache.malToSimkl[String(ids.mal)] : undefined) ??
    (ids.kitsu != null ? cache.kitsuToSimkl[String(ids.kitsu)] : undefined);
  if (simklId == null) return;

  const existing = cache.items[String(simklId)];
  if (!existing) return;
  if (!existing.watchedEpisodes && !existing.tvdbEpisodes) return;

  const removeKeys = new Set(episodes.map((ep) => `${season}:${ep}`));
  const nextEpisodes = existing.watchedEpisodes
    ? existing.watchedEpisodes.filter((k) => !removeKeys.has(k))
    : undefined;
  const nextTimes = existing.episodeWatchedAt ? { ...existing.episodeWatchedAt } : undefined;
  if (nextTimes) {
    for (const k of removeKeys) delete nextTimes[k];
  }
  const nextTvdbEpisodes = existing.tvdbEpisodes
    ? existing.tvdbEpisodes.filter((k) => !removeKeys.has(k))
    : undefined;
  const nextTvdbTimes = existing.tvdbEpisodeWatchedAt
    ? { ...existing.tvdbEpisodeWatchedAt }
    : undefined;
  if (nextTvdbTimes) {
    for (const k of removeKeys) delete nextTvdbTimes[k];
  }
  // Downgrade completed shows to watching when all tracked episodes are removed so
  // the empty-list completed fallback does not immediately re-mark all aired episodes.
  const nextStatus =
    existing.status === "completed" && (nextEpisodes?.length ?? 0) === 0
      ? "watching"
      : existing.status;

  cache.items[String(simklId)] = {
    ...existing,
    status: nextStatus,
    watchedEpisodes: nextEpisodes,
    episodeWatchedAt: nextTimes,
    tvdbEpisodes: nextTvdbEpisodes,
    tvdbEpisodeWatchedAt: nextTvdbTimes,
  };
  saveLocalCache(cache);
}

export function updateCachedRatingByTarget(target: SimklTarget, rating: number | null) {
  const cache = getLocalCache();
  if (!cache) return;

  const ids = targetIds(target);
  const simklId = cachedTargetId(cache, target);
  if (simklId == null) return;

  const simklIdStr = String(simklId);
  const existing = cache.items[simklIdStr];
  if (existing) {
    existing.userRating = rating;
  } else {
    const item: SimklCacheItem = {
      simklId,
      type: targetType(target),
      title: "",
      year: null,
      status: "completed",
      userRating: rating,
      watchedAt: new Date().toISOString(),
    };
    cache.items[simklIdStr] = item;
    indexItem(cache, item, ids);
  }

  saveLocalCache(cache);
}

export function getCachedRatingByTarget(target: SimklTarget): number | null {
  const cache = getLocalCache();
  if (!cache) return null;
  const simklId = cachedTargetId(cache, target);
  if (simklId == null) return null;
  return cache.items[String(simklId)]?.userRating ?? null;
}
