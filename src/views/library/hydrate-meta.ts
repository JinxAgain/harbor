import { type Meta } from "@/lib/cinemeta";
import { lruSet } from "@/lib/cache";
import { isAddonBakedPosterUrl, normalizeMediaId } from "@/lib/library-id";
import { resolveMeta } from "@/lib/meta-resource";
import { readLocalEntries } from "@/lib/watchlist";
import { readActiveStremioAuthKey } from "@/lib/auth";
import { addonBasesForOrigin, fetchAddonMeta, gatherCatalogAddons } from "@/lib/addons";
import { tmdbResolveTvdb } from "@/lib/providers/tmdb";
import { tmdbLocalizedPoster } from "@/lib/providers/tmdb/tmdb-images";
import { loadStoredSettings } from "@/lib/settings/load";

const metaHydrateCache = new Map<string, Promise<Meta | null>>();

function cleanHydratedMeta(meta: Meta | null): Meta | null {
  if (!meta) return null;
  if (!meta.addonOrigin && isAddonBakedPosterUrl(meta.poster)) {
    return { ...meta, poster: undefined };
  }
  return meta;
}

export async function hydrateLibraryMeta(
  id: string,
  type: "movie" | "series",
  tmdbKey: string | null,
  origin?: Meta["addonOrigin"],
): Promise<Meta | null> {
  const normId = normalizeMediaId(id, type) || id;
  const language = loadStoredSettings().tmdbLanguage || "en";
  const settings = loadStoredSettings();
  const imageLanguages = (settings.tmdbImageLangs ?? []).join(",");
  const cacheKey = `${type}:${normId}:${origin?.id ?? ""}:${tmdbKey ? "1" : "0"}:${language}:${imageLanguages}:${settings.translateTitles}:${settings.translateDescriptions}`;
  const cached = metaHydrateCache.get(cacheKey);
  if (cached) return cached;
  const authKey = (() => {
    try {
      return readActiveStremioAuthKey();
    } catch {
      return null;
    }
  })();
  const p = (async () => {
    if (origin) {
      const addons = await gatherCatalogAddons(authKey).catch(() => []);
      const bases = addonBasesForOrigin(addons, origin);
      for (const base of bases) {
        try {
          const addonMeta = await fetchAddonMeta(base, type, id);
          if (addonMeta) return addonMeta;
        } catch {
          /* try the next matching addon instance */
        }
      }
    }

    let lookupId = normId;
    if (lookupId.startsWith("tvdb:") && tmdbKey) {
      const tvdbRes = await tmdbResolveTvdb(tmdbKey, lookupId, type).catch(() => null);
      if (tvdbRes?.tmdbId) {
        lookupId = tvdbRes.tmdbId;
      }
    }

    const tmdbMatch = lookupId.match(/^tmdb:(?:(movie|tv|series):)?(\d+)$/i);
    if (tmdbMatch && tmdbKey) {
      const explicitKind = tmdbMatch[1]?.toLowerCase();
      const isTv = explicitKind
        ? explicitKind === "tv" || explicitKind === "series"
        : type === "series";
      const tmdbType = isTv ? "tv" : "movie";
      const tmdbId = tmdbMatch[2];
      try {
        const r = await fetch(
          `https://api.themoviedb.org/3/${tmdbType}/${tmdbId}?api_key=${tmdbKey}&language=${encodeURIComponent(language)}`,
        );
        if (r.ok) {
          const j = await r.json();
          const localizedPoster = await tmdbLocalizedPoster(
            tmdbKey,
            lookupId,
            j.original_language,
          ).catch(() => undefined);
          return {
            id: lookupId,
            type,
            name: settings.translateTitles
              ? j.title || j.name || ""
              : j.original_title || j.original_name || j.title || j.name || "",
            poster:
              localizedPoster ??
              (j.poster_path ? `https://image.tmdb.org/t/p/w342${j.poster_path}` : undefined),
            background: j.backdrop_path
              ? `https://image.tmdb.org/t/p/w780${j.backdrop_path}`
              : undefined,
            releaseInfo: (j.release_date || j.first_air_date)?.slice(0, 4),
            imdbRating: typeof j.vote_average === "number" ? j.vote_average.toFixed(1) : undefined,
            description: settings.translateDescriptions ? j.overview || undefined : undefined,
            genres: Array.isArray(j.genres)
              ? j.genres.map((genre: { name?: string }) => genre.name).filter(Boolean)
              : undefined,
            runtime: j.runtime
              ? `${j.runtime} min`
              : Array.isArray(j.episode_run_time) && j.episode_run_time[0]
                ? `${j.episode_run_time[0]} min`
                : undefined,
          } as Meta;
        }
      } catch {
        /* fall through to addon resolve */
      }
    }
    const resolved = await resolveMeta(authKey, type, lookupId).catch(() => null);
    if (resolved) return cleanHydratedMeta(resolved);
    if (lookupId !== id) {
      return cleanHydratedMeta(await resolveMeta(authKey, type, id).catch(() => null));
    }
    return null;
  })();
  lruSet(metaHydrateCache, cacheKey, p, 400);
  return p;
}

export function loadLocalIds(): Set<string> {
  try {
    return new Set(readLocalEntries().map((e) => e.id));
  } catch {
    return new Set();
  }
}
