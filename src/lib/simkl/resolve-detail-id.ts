import { getLocalCache, saveLocalCache } from "./activities/store";
import { simklRequest } from "./client";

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

  const mediaType =
    cache?.items[simklIdStr]?.type ||
    (metaType === "movie" ? "movie" : metaType === "anime" ? "anime" : "show");
  const path =
    mediaType === "movie"
      ? `/movies/${simklId}`
      : mediaType === "anime"
        ? `/anime/${simklId}`
        : `/tv/${simklId}`;

  try {
    const data = await simklRequest<{ ids?: Record<string, string | number | undefined> }>(path);
    const ids = data?.ids;
    if (!ids) return null;
    const isAnime = mediaType === "anime";
    let resolvedId: string | null = null;
    if (isAnime && ids.kitsu) resolvedId = `kitsu:${ids.kitsu}`;
    else if (isAnime && ids.mal) resolvedId = `mal:${ids.mal}`;
    else if (ids.imdb) resolvedId = String(ids.imdb);
    else if (ids.kitsu) resolvedId = `kitsu:${ids.kitsu}`;
    else if (ids.mal) resolvedId = `mal:${ids.mal}`;
    else if (ids.tmdb) {
      const tmdbType = mediaType === "movie" ? "movie" : "tv";
      resolvedId = `tmdb:${tmdbType}:${ids.tmdb}`;
    }

    if (resolvedId && cache) {
      if (ids.imdb) cache.imdbToSimkl[String(ids.imdb)] = simklId;
      if (ids.kitsu) cache.kitsuToSimkl[String(ids.kitsu)] = simklId;
      if (ids.mal) cache.malToSimkl[String(ids.mal)] = simklId;
      if (ids.tmdb) {
        const tmdbType = mediaType === "movie" ? "movie" : "tv";
        cache.tmdbToSimkl[`${tmdbType}:${ids.tmdb}`] = simklId;
      }
      saveLocalCache(cache);
    }
    return resolvedId;
  } catch (e) {
    console.error("Failed to resolve SIMKL ID via API", e);
    return null;
  }
}
