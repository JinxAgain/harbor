import type { SimklCache, SimklCacheItem } from "@/lib/simkl/activities/store";

export type LibraryMediaKind = "movie" | "series";

export type LibraryBridgeRecord = {
  imdbId?: string;
  tmdbId?: string;
  tvdbId?: string;
};

export type LibraryIdBridgeContext = {
  simklCache?: SimklCache | null;
  resolved?: ReadonlyMap<string, LibraryBridgeRecord>;
};

export type ResolvedLibraryIdentity = {
  canonicalId: string;
  normalizedId: string;
  aliases: string[];
  simklItem?: SimklCacheItem;
  year?: string;
  cleanPoster?: string;
};

const ANIME_PREFIX_RE = /^(kitsu|mal|anilist|anidb):\d+/;

function isBareScopedId(id: string): boolean {
  return /^(?:tmdb|tvdb):\d+(?::\d+:\d+)?$/i.test(id);
}

/**
 * Return true if the ID uses a scheme that Harbor can resolve without relying on an external catalog addon.
 */
export function isResolvableMediaId(id: string): boolean {
  const trimmed = typeof id === "string" ? id.trim() : "";
  return /^(tt\d+|tmdb:(?:movie|tv|series):\d+|tmdb:\d+|tvdb:(?:movie|tv|series):\d+|tvdb:\d+|kitsu:\d+|mal:\d+|anilist:\d+|anidb:\d+)$/i.test(
    trimmed,
  );
}

function isSeriesMediaType(mediaType?: string): boolean {
  return mediaType === "series" || mediaType === "tv" || mediaType === "anime";
}

function validNum(v: number | string | undefined): string | null {
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : null;
  if (typeof v === "string" && v.trim() !== "") return v.trim();
  return null;
}

function simklItemIsMovie(item: SimklCacheItem): boolean {
  return item.type === "movie" || (item.type === "anime" && item.animeType === "movie");
}

/**
 * Normalize legacy or third-party catalog addon IDs (e.g. `tmdb:1668`, `tmdb:series:1668`,
 * `tvdb:79168`, `tt0108778:1:1`) into Harbor's canonical ID representation.
 */
export function normalizeMediaId(rawId: string, mediaType?: string): string {
  const id = typeof rawId === "string" ? rawId.trim() : "";
  if (!id) return "";

  const isSeries = isSeriesMediaType(mediaType);

  const imdbEp = id.match(/^(tt\d+):\d+:\d+$/);
  if (imdbEp) return imdbEp[1];

  const tmdbTyped = id.match(/^tmdb:(movie|tv|series):(\d+)(?::\d+:\d+)?$/i);
  if (tmdbTyped) {
    const kind = tmdbTyped[1].toLowerCase() === "movie" ? "movie" : "tv";
    return `tmdb:${kind}:${tmdbTyped[2]}`;
  }

  const tmdbBare = id.match(/^tmdb:(\d+)(?::\d+:\d+)?$/i);
  if (tmdbBare) {
    return `tmdb:${isSeries ? "tv" : "movie"}:${tmdbBare[1]}`;
  }

  const tvdbTyped = id.match(/^tvdb:(movie|tv|series):(\d+)(?::\d+:\d+)?$/i);
  if (tvdbTyped) {
    const kind = tvdbTyped[1].toLowerCase() === "movie" ? "movie" : "series";
    return `tvdb:${kind}:${tvdbTyped[2]}`;
  }

  const tvdbBare = id.match(/^tvdb:(\d+)(?::\d+:\d+)?$/i);
  if (tvdbBare) {
    return `tvdb:${isSeries ? "series" : "movie"}:${tvdbBare[1]}`;
  }

  return id;
}

/**
 * Return the two-segment `tmdb:<id>` form for a scoped TMDB ID, or `null` for non-TMDB IDs.
 */
export function bareTmdbId(id: string): string | null {
  const m = id.match(/^tmdb:(?:movie|tv|series):(\d+)$/i);
  return m ? `tmdb:${m[1]}` : null;
}

/**
 * Detect third-party catalog addon posters with pre-baked rating overlays (e.g. RPDB)
 * so clean Simkl/TMDB/Harbor artwork takes precedence during library merges.
 */
export function isAddonBakedPosterUrl(url: string | undefined | null): boolean {
  if (!url) return false;
  const lower = url.toLowerCase();
  return (
    lower.includes("ratingposterdb.com") ||
    lower.includes("btttr.cc") ||
    lower.includes("postersplus") ||
    lower.includes("top-posters") ||
    lower.includes("/rpdb/") ||
    lower.includes("rpdb.elfhosted.com")
  );
}

/**
 * Pick the first non-empty poster URL that is not an addon-baked rating poster.
 */
export function pickCleanPoster(
  ...candidates: Array<string | undefined | null>
): string | undefined {
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (!isAddonBakedPosterUrl(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Prefer a clean non-RPDB poster, but preserve an addon-baked poster when the item's
 * canonical ID is unresolvable (so unknown custom addon cards do not become permanently blank).
 */
export function pickPreferredPoster(
  cleanCandidate: string | undefined | null,
  fallbackCandidate: string | undefined | null,
  canonicalId: string,
): string | undefined {
  const clean = pickCleanPoster(cleanCandidate, fallbackCandidate);
  if (clean) return clean;
  if (fallbackCandidate && !isResolvableMediaId(canonicalId)) return fallbackCandidate;
  if (cleanCandidate && !isResolvableMediaId(canonicalId)) return cleanCandidate;
  return undefined;
}

/**
 * Rank media IDs by canonical preference.
 */
export function idCanonicalRank(id: string, preferAnimeNative = false): number {
  if (preferAnimeNative) {
    if (/^kitsu:\d+$/.test(id)) return 8;
    if (/^mal:\d+$/.test(id)) return 7;
    if (/^anilist:\d+$/.test(id)) return 6;
    if (/^anidb:\d+$/.test(id)) return 5;
    if (/^tt\d+$/.test(id)) return 4;
    if (/^tmdb:(movie|tv):\d+$/.test(id)) return 3;
    if (/^tvdb:(movie|series):\d+$/.test(id)) return 2;
    if (/^simkl:\d+$/.test(id)) return 1;
    return 0;
  }
  if (/^tt\d+$/.test(id)) return 5;
  if (/^tmdb:(movie|tv):\d+$/.test(id)) return 4;
  if (/^tvdb:(movie|series):\d+$/.test(id)) return 3;
  if (ANIME_PREFIX_RE.test(id)) return 2;
  if (/^simkl:\d+$/.test(id)) return 1;
  return 0;
}

/**
 * Return the preferred canonical ID between `a` and `b`.
 */
export function preferCanonicalId(a: string, b: string, preferAnimeNative = false): string {
  return idCanonicalRank(b, preferAnimeNative) > idCanonicalRank(a, preferAnimeNative) ? b : a;
}

type CacheLookupIndex = {
  itemsCount: number;
  byAlias: Map<string, SimklCacheItem>;
};

const cacheFallbackIndex = new WeakMap<SimklCache, CacheLookupIndex>();

function getCacheFallbackIndex(cache: SimklCache): Map<string, SimklCacheItem> {
  const entries = Object.values(cache.items);
  const existing = cacheFallbackIndex.get(cache);
  if (existing && existing.itemsCount === entries.length) return existing.byAlias;

  const byAlias = new Map<string, SimklCacheItem>();
  for (const item of entries) {
    const isMovie = simklItemIsMovie(item);
    byAlias.set(`simkl:${item.simklId}`, item);
    const ids = item.ids;
    if (!ids) continue;
    if (ids.imdb) byAlias.set(ids.imdb, item);
    const tmdb = validNum(ids.tmdb);
    if (tmdb) byAlias.set(`tmdb:${isMovie ? "movie" : "tv"}:${tmdb}`, item);
    const tvdb = validNum(ids.tvdb);
    if (tvdb) {
      byAlias.set(`tvdb:${isMovie ? "movie" : "series"}:${tvdb}`, item);
    }
    const mal = validNum(ids.mal);
    if (mal) byAlias.set(`mal:${mal}`, item);
    const kitsu = validNum(ids.kitsu);
    if (kitsu) byAlias.set(`kitsu:${kitsu}`, item);
    const anilist = validNum(ids.anilist);
    if (anilist) byAlias.set(`anilist:${anilist}`, item);
    const anidb = validNum(ids.anidb);
    if (anidb) byAlias.set(`anidb:${anidb}`, item);
  }
  cacheFallbackIndex.set(cache, { itemsCount: entries.length, byAlias });
  return byAlias;
}

function lookupSimklItem(
  cache: SimklCache,
  aliases: Iterable<string>,
  mediaType: LibraryMediaKind,
): SimklCacheItem | undefined {
  for (const key of aliases) {
    let simklId: number | undefined;
    if (key.startsWith("tt")) {
      simklId = cache.imdbToSimkl?.[key];
    } else if (key.startsWith("tmdb:")) {
      const m = key.match(/^tmdb:(movie|tv):(\d+)$/);
      if (m) simklId = cache.tmdbToSimkl?.[`${m[1]}:${m[2]}`];
    } else if (key.startsWith("tvdb:")) {
      const m = key.match(/^tvdb:(movie|series):(\d+)$/);
      if (m) {
        const ns = m[1] === "movie" ? "movie" : "tv";
        simklId = cache.tvdbToSimkl?.[`${ns}:${m[2]}`];
      }
    } else if (key.startsWith("mal:")) {
      simklId = cache.malToSimkl?.[key.slice(4)];
    } else if (key.startsWith("kitsu:")) {
      simklId = cache.kitsuToSimkl?.[key.slice(6)];
    } else if (key.startsWith("anilist:")) {
      simklId = cache.anilistToSimkl?.[key.slice(8)];
    } else if (key.startsWith("anidb:")) {
      simklId = cache.anidbToSimkl?.[key.slice(6)];
    } else if (key.startsWith("simkl:")) {
      const direct = cache.items?.[key.slice(6)];
      if (direct && simklItemIsMovie(direct) === (mediaType === "movie")) return direct;
    }

    if (simklId != null) {
      const item = cache.items?.[String(simklId)];
      if (item && simklItemIsMovie(item) === (mediaType === "movie")) return item;
    }
  }

  // Fallback index for older persisted caches whose tvdbToSimkl map was not yet built.
  const fallback = getCacheFallbackIndex(cache);
  for (const key of aliases) {
    const item = fallback.get(key);
    if (item && simklItemIsMovie(item) === (mediaType === "movie")) return item;
  }
  return undefined;
}

function collectSimklAliases(item: SimklCacheItem, rawId: string, aliases: Set<string>): void {
  const isMovie = simklItemIsMovie(item);
  const ids = item.ids;
  const isAnimeSeries = item.type === "anime" && !isMovie;
  const isNativeAnimeInput = ANIME_PREFIX_RE.test(rawId) || rawId.startsWith("simkl:");

  // A franchise key (IMDb/TMDB/TVDB) on a non-movie anime spans all seasons in the franchise.
  // Never link a native season input to franchise IDs, and never attach season-specific anime
  // IDs onto a franchise input so multi-season Stremio/Trakt cards are not hijacked to one cour.
  if (!(isAnimeSeries && isNativeAnimeInput) && ids) {
    if (ids.imdb) aliases.add(ids.imdb);
    const tmdb = validNum(ids.tmdb);
    if (tmdb) aliases.add(`tmdb:${isMovie ? "movie" : "tv"}:${tmdb}`);
    const tvdb = validNum(ids.tvdb);
    if (tvdb) {
      aliases.add(`tvdb:${isMovie ? "movie" : "series"}:${tvdb}`);
    }
  }
  if (!(isAnimeSeries && !isNativeAnimeInput)) {
    if (ids) {
      const kitsu = validNum(ids.kitsu);
      if (kitsu) aliases.add(`kitsu:${kitsu}`);
      const mal = validNum(ids.mal);
      if (mal) aliases.add(`mal:${mal}`);
      const anilist = validNum(ids.anilist);
      if (anilist) aliases.add(`anilist:${anilist}`);
      const anidb = validNum(ids.anidb);
      if (anidb) aliases.add(`anidb:${anidb}`);
    }
    aliases.add(`simkl:${item.simklId}`);
  }
}

/**
 * Resolve a raw library item ID into its canonical ID, full alias set, and optional
 * Simkl metadata using normalization, local TMDB/TVDB bridge maps, and `SimklCache`.
 */
export function resolveLibraryIdentity(
  rawId: string,
  mediaType: LibraryMediaKind,
  ctx?: LibraryIdBridgeContext,
): ResolvedLibraryIdentity {
  const normalizedId = normalizeMediaId(rawId, mediaType);
  const aliases = new Set<string>();
  const addAlias = (value: string | undefined | null) => {
    if (!value) return;
    if (!isBareScopedId(value)) aliases.add(value);
    const norm = normalizeMediaId(value, mediaType);
    if (norm) aliases.add(norm);
  };

  addAlias(rawId);
  addAlias(normalizedId);

  const addBridge = (rec: LibraryBridgeRecord | undefined) => {
    if (!rec) return;
    addAlias(rec.imdbId);
    addAlias(rec.tmdbId);
    addAlias(rec.tvdbId);
  };

  if (ctx?.resolved) {
    for (const key of [rawId, normalizedId]) {
      addBridge(ctx.resolved.get(key));
    }
    // Second pass in case a newly added IMDb/TMDB key resolves another hop in `resolved`.
    for (const key of Array.from(aliases)) {
      addBridge(ctx.resolved.get(key));
    }
  }

  const simklItem = ctx?.simklCache
    ? lookupSimklItem(ctx.simklCache, aliases, mediaType)
    : undefined;
  if (simklItem) {
    collectSimklAliases(simklItem, normalizedId, aliases);
    if (ctx?.resolved) {
      for (const key of Array.from(aliases)) {
        addBridge(ctx.resolved.get(key));
      }
    }
  }

  const isFranchiseInput =
    !ANIME_PREFIX_RE.test(normalizedId) && !normalizedId.startsWith("simkl:");
  const isAnimeSeriesMatch = simklItem?.type === "anime" && !simklItemIsMovie(simklItem);
  const preferAnimeNative =
    ANIME_PREFIX_RE.test(normalizedId) ||
    (simklItem?.type === "anime" && mediaType === "series" && !isFranchiseInput);

  let canonicalId = normalizedId || rawId;
  for (const candidate of aliases) {
    canonicalId = preferCanonicalId(canonicalId, candidate, preferAnimeNative);
  }

  const suppressSeasonMeta = isFranchiseInput && isAnimeSeriesMatch;
  return {
    canonicalId,
    normalizedId,
    aliases: Array.from(aliases),
    simklItem: suppressSeasonMeta ? undefined : simklItem,
    year: !suppressSeasonMeta && simklItem?.year ? String(simklItem.year) : undefined,
    cleanPoster:
      !suppressSeasonMeta && simklItem?.poster
        ? `https://simkl.in/posters/${simklItem.poster}_m.jpg`
        : undefined,
  };
}
