import type { Meta } from "@/lib/cinemeta";
import type { StremboxdMeta } from "./types";

const LETTERBOXD_FILM_URL_RE = /^https?:\/\/(?:www\.)?letterboxd\.com\/film\/([^/"'?\s#]+)\/?$/i;

// Stremboxd sometimes emits short Letterboxd IDs (LIDs) under /film/{lid}/ which 404 on
// letterboxd.com unless rewritten to boxd.it/{lid}. Keep real lowercase canonical slugs
// (e.g. 1917, up, dune, se7en, m3gan, 8mm) intact.
export function normalizeStremboxdFilmUrl(url: string, fromStremboxd = false): string {
  const match = url.match(LETTERBOXD_FILM_URL_RE);
  if (!match) return url;
  const token = match[1]!;
  if (/^[A-Za-z0-9]{2,6}$/.test(token) && /[A-Z]/.test(token)) {
    return `https://boxd.it/${token}`;
  }
  if (fromStremboxd) {
    if (/^[a-z0-9]{4,5}$/.test(token) && /[a-z]/.test(token) && /\d/.test(token)) {
      return `https://boxd.it/${token}`;
    }
    return url;
  }
  if (/^\d[a-z0-9]{3}$/.test(token) && /[a-z]/.test(token)) {
    return `https://boxd.it/${token}`;
  }
  return url;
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
