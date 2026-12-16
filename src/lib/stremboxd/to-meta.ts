import type { Meta } from "@/lib/cinemeta";
import type { StremboxdMeta } from "./types";

const LETTERBOXD_FILM_URL_RE = /^https?:\/\/(?:www\.)?letterboxd\.com\/film\/([^/"'?\s#]+)\/?$/i;

// Stremboxd emits short Letterboxd IDs (LIDs) under /film/{lid}/ which 404 on
// letterboxd.com unless rewritten to the boxd.it/{lid} short-link host.
export function normalizeStremboxdFilmUrl(url: string, fromStremboxd = false): string {
  const match = url.match(LETTERBOXD_FILM_URL_RE);
  if (!match) return url;
  const token = match[1]!;
  if (fromStremboxd) {
    if (/^[A-Za-z0-9]{2,8}$/.test(token)) return `https://boxd.it/${token}`;
    return url;
  }
  const looksLikeLid =
    /^[A-Za-z0-9]{3,6}$/.test(token) &&
    (/[A-Z]/.test(token) || (/[a-zA-Z]/.test(token) && /\d/.test(token)));
  return looksLikeLid ? `https://boxd.it/${token}` : url;
}

export function stremboxdMetaToMeta(m: StremboxdMeta): Meta {
  const releaseInfo = m.releaseInfo ?? (m.year != null ? String(m.year) : undefined);
  const links = m.links?.map((l) =>
    l.category === "Letterboxd" ? { ...l, url: normalizeStremboxdFilmUrl(l.url, true) } : l,
  );
  return {
    id: m.id,
    type: "movie",
    name: m.name,
    poster: m.poster,
    background: m.background,
    description: m.description,
    releaseInfo,
    imdbRating: m.imdbRating,
    genres: m.genres,
    runtime: m.runtime,
    trailers: m.trailers,
    links,
    behaviorHints: m.behaviorHints,
  };
}

export function letterboxdFilmUrl(meta: Meta): string | null {
  const link = meta.links?.find(
    (l) => l.category === "Letterboxd" || /letterboxd\.com\/film\/|boxd\.it\//.test(l.url),
  );
  if (link) return normalizeStremboxdFilmUrl(link.url, false);
  if (/^tt\d+$/.test(meta.id)) return `https://letterboxd.com/imdb/${meta.id}/`;
  return null;
}
