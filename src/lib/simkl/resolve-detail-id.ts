import { activeProfileId } from "@/lib/active-profile-id";
import {
  getLocalCache,
  indexItem,
  saveLocalCache,
  simklItemIsMovie,
  type RawIds,
} from "./activities/store";
import { simklRequest } from "./client";
import { getSession } from "./session";

/**
 * Resolves a synthetic `simkl:<id>` meta identifier to a canonical external ID
 * (`kitsu:`, `mal:`, `tt...`, or `tmdb:`) using the local Simkl cache first,
 * falling back to the Simkl API and persisting discovered IDs.
 */
export async function resolveSimklDetailId(
  metaId: string,
  metaType: string,
): Promise<string | null> {
  if (!metaId.startsWith("simkl:")) return null;
  const simklIdStr = metaId.slice(6);
  const simklId = parseInt(simklIdStr, 10);
  if (!Number.isFinite(simklId)) return null;

  const cache = getLocalCache();
  if (cache) {
    const imdbKey = Object.keys(cache.imdbToSimkl).find((k) => cache.imdbToSimkl[k] === simklId);
    if (imdbKey) return imdbKey;

    const kitsuKey = Object.keys(cache.kitsuToSimkl).find((k) => cache.kitsuToSimkl[k] === simklId);
    if (kitsuKey) return `kitsu:${kitsuKey}`;

    const malKey = Object.keys(cache.malToSimkl).find((k) => cache.malToSimkl[k] === simklId);
    if (malKey) return `mal:${malKey}`;

    const tmdbKey = Object.keys(cache.tmdbToSimkl).find((k) => cache.tmdbToSimkl[k] === simklId);
    if (tmdbKey) return `tmdb:${tmdbKey}`;
  }

  const cachedItem = cache?.items[simklIdStr];
  const mediaType =
    cachedItem?.type || (metaType === "movie" ? "movie" : metaType === "anime" ? "anime" : "show");
  const path =
    mediaType === "movie"
      ? `/movies/${simklId}`
      : mediaType === "anime"
        ? `/anime/${simklId}`
        : `/tv/${simklId}`;
  const ownerProfile = activeProfileId();
  const ownerSession = getSession();

  try {
    const data = await simklRequest<{
      anime_type?: string;
      ids?: Record<string, string | number | undefined>;
    }>(path);
    const ids = data?.ids;
    if (!ids) return null;
    const stillSameOwner = activeProfileId() === ownerProfile && getSession() === ownerSession;
    const latest = stillSameOwner ? getLocalCache() : null;
    const latestItem = latest?.items[simklIdStr] ?? cachedItem;
    const isMovie = latestItem
      ? simklItemIsMovie(latestItem)
      : mediaType === "movie" || (mediaType === "anime" && data?.anime_type === "movie");
    const isAnime = mediaType === "anime";
    const tmdbType = isMovie ? "movie" : "tv";
    let resolvedId: string | null = null;
    if (isAnime && ids.kitsu) resolvedId = `kitsu:${ids.kitsu}`;
    else if (isAnime && ids.mal) resolvedId = `mal:${ids.mal}`;
    else if (ids.imdb) resolvedId = String(ids.imdb);
    else if (ids.kitsu) resolvedId = `kitsu:${ids.kitsu}`;
    else if (ids.mal) resolvedId = `mal:${ids.mal}`;
    else if (ids.tmdb) resolvedId = `tmdb:${tmdbType}:${ids.tmdb}`;

    if (resolvedId && stillSameOwner && latest) {
      const targetItem = latest.items[simklIdStr];
      if (targetItem) {
        indexItem(latest, targetItem, ids as RawIds);
      } else {
        if (ids.imdb) latest.imdbToSimkl[String(ids.imdb)] = simklId;
        if (ids.kitsu) latest.kitsuToSimkl[String(ids.kitsu)] = simklId;
        if (ids.mal) latest.malToSimkl[String(ids.mal)] = simklId;
        if (ids.anilist) (latest.anilistToSimkl ??= {})[String(ids.anilist)] = simklId;
        if (ids.anidb) (latest.anidbToSimkl ??= {})[String(ids.anidb)] = simklId;
        if (ids.tmdb) latest.tmdbToSimkl[`${tmdbType}:${ids.tmdb}`] = simklId;
        if (ids.tvdb) (latest.tvdbToSimkl ??= {})[`${tmdbType}:${ids.tvdb}`] = simklId;
      }
      saveLocalCache(latest, { simklId });
    }
    return resolvedId;
  } catch (e) {
    console.error("Failed to resolve SIMKL ID via API", e);
    return null;
  }
}
