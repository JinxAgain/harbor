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

function resolveCachedId(
  cache: SimklCache,
  ids: RawIds | undefined,
  kind: "movie" | "show" | "anime",
): { simklId: number; viaFranchise: boolean } | undefined {
  if (!ids) return undefined;
  if (ids.simkl != null) return { simklId: ids.simkl, viaFranchise: false };
  if (ids.mal != null) {
    const id = cache.malToSimkl[String(ids.mal)];
    if (id != null) return { simklId: id, viaFranchise: false };
  }
  if (ids.kitsu != null) {
    const id = cache.kitsuToSimkl[String(ids.kitsu)];
    if (id != null) return { simklId: id, viaFranchise: false };
  }
  if (ids.anilist != null) {
    const id = cache.anilistToSimkl?.[String(ids.anilist)];
    if (id != null) return { simklId: id, viaFranchise: false };
    const want = String(ids.anilist);
    for (const item of Object.values(cache.items)) {
      if (item.ids?.anilist != null && String(item.ids.anilist) === want) {
        return { simklId: item.simklId, viaFranchise: false };
      }
    }
  }
  if (ids.anidb != null) {
    const id = cache.anidbToSimkl?.[String(ids.anidb)];
    if (id != null) return { simklId: id, viaFranchise: false };
    const want = String(ids.anidb);
    for (const item of Object.values(cache.items)) {
      if (item.ids?.anidb != null && String(item.ids.anidb) === want) {
        return { simklId: item.simklId, viaFranchise: false };
      }
    }
  }
  // Detail pages normally carry provider IDs, while cached items use SIMKL IDs.
  // Keep movie and TV namespaces separate when resolving the same TMDB number.
  if (ids.imdb) {
    const id = cache.imdbToSimkl[ids.imdb];
    if (id != null) return { simklId: id, viaFranchise: true };
  }
  if (ids.tmdb != null) {
    if (kind === "anime") {
      const tvId = cache.tmdbToSimkl[`tv:${ids.tmdb}`];
      if (tvId != null) return { simklId: tvId, viaFranchise: true };
      const movieId = cache.tmdbToSimkl[`movie:${ids.tmdb}`];
      if (movieId != null) return { simklId: movieId, viaFranchise: true };
    } else {
      const id = cache.tmdbToSimkl[`${kind === "movie" ? "movie" : "tv"}:${ids.tmdb}`];
      if (id != null) return { simklId: id, viaFranchise: true };
    }
  }
  return undefined;
}

function cachedTargetId(cache: SimklCache, target: SimklTarget): number | undefined {
  return resolveCachedId(cache, targetIds(target), targetType(target))?.simklId;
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
    const orphanRating = existing == null ? cache.orphanRatings?.[simklIdStr] : undefined;
    if (orphanRating !== undefined && cache.orphanRatings) {
      delete cache.orphanRatings[simklIdStr];
    }
    const nowIso = new Date().toISOString();
    const clearEpisodes = status === "plantowatch";
    const item: SimklCacheItem = {
      simklId,
      type: existing?.type ?? type,
      animeType: existing?.animeType ?? null,
      title: title || existing?.title || "",
      year: year ?? existing?.year ?? null,
      status,
      userRating: existing?.userRating ?? orphanRating ?? null,
      watchedAt: status === "completed" ? nowIso : (existing?.watchedAt ?? nowIso),
      lastWatchedAt: status === "completed" ? nowIso : (existing?.lastWatchedAt ?? null),
      addedAt: existing?.addedAt ?? nowIso,
      watchedEpisodes: clearEpisodes ? undefined : existing?.watchedEpisodes,
      episodeWatchedAt: clearEpisodes ? undefined : existing?.episodeWatchedAt,
      tvdbEpisodes: clearEpisodes ? undefined : existing?.tvdbEpisodes,
      tvdbEpisodeWatchedAt: clearEpisodes ? undefined : existing?.tvdbEpisodeWatchedAt,
      nextToWatch: clearEpisodes ? undefined : existing?.nextToWatch,
      totalEpisodesCount: existing?.totalEpisodesCount,
      notAiredEpisodesCount: existing?.notAiredEpisodesCount,
      watchedEpisodesCount: clearEpisodes ? undefined : existing?.watchedEpisodesCount,
      poster: existing?.poster ?? null,
      ids: existing?.ids,
    };
    cache.items[simklIdStr] = item;
    if (externalIds) {
      indexItem(cache, item, externalIds);
    }
  }

  saveLocalCache(cache, { simklId, deleted: status === null });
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
  const resolved = resolveCachedId(cache, ids, "show");
  const simklId = resolved?.simklId;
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

  // When an anime is addressed via a franchise IMDb/TMDB key, update tvdbEpisodes so
  // native anime season-1 coordinates in watchedEpisodes are not corrupted.
  const writeTvdbOnly = existing.type === "anime" && resolved?.viaFranchise === true;
  const set = new Set((writeTvdbOnly ? existing.tvdbEpisodes : existing.watchedEpisodes) ?? []);
  const prevSize = set.size;
  const times = { ...(writeTvdbOnly ? existing.tvdbEpisodeWatchedAt : existing.episodeWatchedAt) };
  for (const ep of episodes) {
    const key = `${season}:${ep}`;
    set.add(key);
    times[key] = watchedAtMs;
  }
  const addedCount = set.size - prevSize;
  const nextWatchedCount =
    !writeTvdbOnly &&
    season > 0 &&
    addedCount > 0 &&
    typeof existing.watchedEpisodesCount === "number"
      ? existing.watchedEpisodesCount + addedCount
      : undefined;
  let nextToWatch = existing.nextToWatch;
  if (
    !writeTvdbOnly &&
    season > 0 &&
    addedCount > 0 &&
    nextWatchedCount != null &&
    typeof existing.totalEpisodesCount === "number" &&
    typeof existing.notAiredEpisodesCount === "number"
  ) {
    const aired = Math.max(0, existing.totalEpisodesCount - existing.notAiredEpisodesCount);
    if (aired > 0 && nextWatchedCount >= aired) {
      nextToWatch = null;
    }
  }
  const iso = new Date(watchedAtMs).toISOString();
  const nextStatus =
    existing.status === "plantowatch" || existing.status === "hold" || existing.status === "dropped"
      ? "watching"
      : existing.status;
  cache.items[String(simklId)] = {
    ...existing,
    status: nextStatus,
    watchedAt: iso,
    lastWatchedAt: iso,
    ...(writeTvdbOnly
      ? { tvdbEpisodes: [...set], tvdbEpisodeWatchedAt: times }
      : { watchedEpisodes: [...set], episodeWatchedAt: times }),
    watchedEpisodesCount: nextWatchedCount ?? existing.watchedEpisodesCount,
    nextToWatch,
  };
  saveLocalCache(cache, { simklId });
}

export function removeCachedEpisodesByTarget(ids: RawIds, season: number, episodes: number[]) {
  if (episodes.length === 0) return;
  const cache = getLocalCache();
  if (!cache) return;
  const resolved = resolveCachedId(cache, ids, "show");
  const simklId = resolved?.simklId;
  if (simklId == null) return;

  const existing = cache.items[String(simklId)];
  if (!existing) return;
  if (!existing.watchedEpisodes && !existing.tvdbEpisodes) return;

  // When an anime is unmarked via a shared franchise IMDb/TMDB key, only strip tvdbEpisodes
  // so native season-1 coordinates and progress on an arbitrary season are not corrupted.
  const tvdbOnly = existing.type === "anime" && resolved?.viaFranchise === true;
  const removeKeys = new Set(episodes.map((ep) => `${season}:${ep}`));
  const actuallyRemoved = new Set<number>();
  for (const ep of episodes) {
    const k = `${season}:${ep}`;
    const present = tvdbOnly
      ? existing.tvdbEpisodes?.includes(k)
      : existing.watchedEpisodes?.includes(k) || existing.tvdbEpisodes?.includes(k);
    if (present) {
      actuallyRemoved.add(ep);
    }
  }
  const removedCount = actuallyRemoved.size;
  const nextEpisodes = tvdbOnly
    ? existing.watchedEpisodes
    : existing.watchedEpisodes
      ? existing.watchedEpisodes.filter((k) => !removeKeys.has(k))
      : undefined;
  const nextTimes = tvdbOnly
    ? existing.episodeWatchedAt
    : existing.episodeWatchedAt
      ? { ...existing.episodeWatchedAt }
      : undefined;
  if (!tvdbOnly && nextTimes) {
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
  const regularUpdate = !tvdbOnly && season > 0 && removedCount > 0;
  // Downgrade completed shows to watching when any regular episode is unmarked so the
  // card immediately leaves completed/caught_up instead of staying green.
  const nextStatus =
    existing.status === "completed" && regularUpdate ? "watching" : existing.status;
  const nextWatchedCount =
    regularUpdate && typeof existing.watchedEpisodesCount === "number"
      ? Math.max(0, existing.watchedEpisodesCount - removedCount)
      : existing.watchedEpisodesCount;
  const minRemovedEp =
    actuallyRemoved.size > 0 ? Math.min(...actuallyRemoved) : Math.min(...episodes);
  const nextToWatch =
    regularUpdate && (existing.nextToWatch === null || existing.status === "completed")
      ? `S${String(season).padStart(2, "0")}E${String(minRemovedEp).padStart(2, "0")}`
      : existing.nextToWatch;

  cache.items[String(simklId)] = {
    ...existing,
    status: nextStatus,
    watchedEpisodes: nextEpisodes,
    episodeWatchedAt: nextTimes,
    tvdbEpisodes: nextTvdbEpisodes,
    tvdbEpisodeWatchedAt: nextTvdbTimes,
    watchedEpisodesCount: nextWatchedCount,
    nextToWatch,
  };
  saveLocalCache(cache, { simklId });
}

export function updateCachedRatingByTarget(target: SimklTarget, rating: number | null) {
  const cache = getLocalCache();
  if (!cache) return;

  const simklId = cachedTargetId(cache, target);
  if (simklId == null) return;

  const simklIdStr = String(simklId);
  const existing = cache.items[simklIdStr];
  if (existing) {
    existing.userRating = rating;
  } else {
    cache.orphanRatings ??= {};
    if (rating == null) {
      delete cache.orphanRatings[simklIdStr];
    } else {
      cache.orphanRatings[simklIdStr] = rating;
    }
  }

  saveLocalCache(cache, { simklId });
}

export function getCachedRatingByTarget(target: SimklTarget): number | null {
  const cache = getLocalCache();
  if (!cache) return null;
  const simklId = cachedTargetId(cache, target);
  if (simklId == null) return null;
  const simklIdStr = String(simklId);
  return cache.items[simklIdStr]?.userRating ?? cache.orphanRatings?.[simklIdStr] ?? null;
}
