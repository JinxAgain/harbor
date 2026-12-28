export type CinemetaVideoLike = {
  id?: string;
  season?: number;
  episode?: number;
  number?: number;
  released?: string;
  firstAired?: string;
  name?: string;
  title?: string;
  overview?: string;
  description?: string;
  thumbnail?: string;
  runtime?: number;
  rating?: string | number;
};

export type TmdbEpisodeLike = {
  id: number;
  episodeNumber: number;
  seasonNumber: number;
  name: string;
  overview: string;
  stillPath: string | null;
  stillUrl?: string;
  airDate: string | null;
  runtime: number | null;
  voteAverage: number | null;
};

export type SeasonLike = {
  seasonNumber: number;
  episodeCount: number;
};

export type PlayEpisodeLike = {
  season: number;
  episode: number;
  name?: string;
  still?: string;
  overview?: string;
  rating?: number;
  airDate?: string;
  runtime?: number;
};

const DAY_MS = 86_400_000;
const AIR_DATE_TOLERANCE_DAYS = 2;

export function parseCinemetaRating(raw: string | number | null | undefined): number | undefined {
  if (raw == null || raw === "") return undefined;
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n) || n <= 0 || n > 10) return undefined;
  return n;
}

export function isUpcomingAirDate(airDate?: string | null, now = new Date()): boolean {
  if (!airDate) return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(airDate);
  if (!m) return false;
  const air = new Date(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10));
  if (Number.isNaN(air.getTime())) return false;
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((air.getTime() - today.getTime()) / DAY_MS) > 0;
}

export function normalizeAirDateDay(d?: string | null): number | null {
  if (!d) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(d);
  if (!m) return null;
  const ms = Date.UTC(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10));
  if (Number.isNaN(ms)) return null;
  return Math.round(ms / DAY_MS);
}

type NormalizedCinemetaEp = {
  episode: number;
  name: string;
  overview: string;
  airDate: string | null;
  day: number | null;
  thumbnail?: string;
  runtime: number | null;
  rating: number | undefined;
};

function normalizeCinemetaSeason(
  videos: readonly CinemetaVideoLike[] | undefined,
  season: number,
): NormalizedCinemetaEp[] {
  if (!videos || videos.length === 0) return [];
  const byNum = new Map<number, NormalizedCinemetaEp>();
  for (const v of videos) {
    if (v.season !== season) continue;
    const epNum = v.episode ?? v.number;
    if (typeof epNum !== "number" || !Number.isFinite(epNum) || epNum < 1) continue;
    if (byNum.has(epNum)) continue;
    const rawAir = v.released || v.firstAired || null;
    const day = normalizeAirDateDay(rawAir);
    byNum.set(epNum, {
      episode: epNum,
      name: (v.name || v.title || "").trim(),
      overview: (v.overview || v.description || "").trim(),
      airDate: rawAir ? rawAir.slice(0, 10) : null,
      day,
      thumbnail: v.thumbnail || undefined,
      runtime: typeof v.runtime === "number" && v.runtime > 0 ? v.runtime : null,
      rating: parseCinemetaRating(v.rating),
    });
  }
  return [...byNum.values()].sort((a, b) => a.episode - b.episode);
}

function closestByAirDate<T extends TmdbEpisodeLike>(
  targetDay: number,
  tmdbEps: readonly T[],
): T | undefined {
  let best: T | undefined;
  let bestDiff = AIR_DATE_TOLERANCE_DAYS + 1;
  for (const t of tmdbEps) {
    const tDay = normalizeAirDateDay(t.airDate);
    if (tDay == null) continue;
    const diff = Math.abs(tDay - targetDay);
    if (diff <= AIR_DATE_TOLERANCE_DAYS && diff < bestDiff) {
      bestDiff = diff;
      best = t;
    }
  }
  return best;
}

export function isSeasonShifted(
  refEps: ReadonlyArray<{ episode: number; day: number | null }>,
  tmdbEps: readonly TmdbEpisodeLike[],
): boolean {
  if (refEps.length <= tmdbEps.length) return false;
  const byNum = new Map<number, number>();
  for (const t of tmdbEps) {
    const day = normalizeAirDateDay(t.airDate);
    if (day != null) byNum.set(t.episodeNumber, day);
  }
  for (const r of refEps) {
    if (r.day == null) continue;
    const tDay = byNum.get(r.episode);
    if (tDay != null && Math.abs(tDay - r.day) > AIR_DATE_TOLERANCE_DAYS) {
      return true;
    }
  }
  return false;
}

export function matchTmdbEpisodeForCinemeta<T extends TmdbEpisodeLike>(
  refEp: { episode: number; airDate?: string | null; day?: number | null },
  tmdbEps: readonly T[],
  shifted: boolean,
): T | undefined {
  const day = refEp.day !== undefined ? refEp.day : normalizeAirDateDay(refEp.airDate);
  const byExact = tmdbEps.find((t) => t.episodeNumber === refEp.episode);

  if (shifted) {
    if (day != null) {
      const byDate = closestByAirDate(day, tmdbEps);
      if (byDate) return byDate;
    }
    return byExact;
  }

  if (byExact) {
    const exactDay = normalizeAirDateDay(byExact.airDate);
    if (day == null || exactDay == null || Math.abs(exactDay - day) <= AIR_DATE_TOLERANCE_DAYS) {
      return byExact;
    }
  }
  if (day != null) return closestByAirDate(day, tmdbEps);
  return byExact;
}

export function reconcileSeasonEpisodesWithCinemeta<T extends TmdbEpisodeLike>(
  tmdbEpisodes: T[],
  cinemetaVideos: readonly CinemetaVideoLike[] | undefined,
  season: number,
): T[] {
  const refEps = normalizeCinemetaSeason(cinemetaVideos, season);
  if (refEps.length === 0) return tmdbEpisodes;

  if (refEps.length <= tmdbEpisodes.length) {
    const refByNum = new Map(refEps.map((r) => [r.episode, r]));
    let changed = false;
    const next = tmdbEpisodes.map((ep) => {
      if (ep.voteAverage != null && ep.voteAverage > 0) return ep;
      const rating = refByNum.get(ep.episodeNumber)?.rating;
      if (rating == null) return ep;
      changed = true;
      return { ...ep, voteAverage: rating };
    });
    return changed ? next : tmdbEpisodes;
  }

  const shifted = isSeasonShifted(refEps, tmdbEpisodes);
  const matchMap = new Map<number, T>();
  const matchCounts = new Map<number, number>();
  for (const r of refEps) {
    const m = matchTmdbEpisodeForCinemeta(r, tmdbEpisodes, shifted);
    if (m) {
      matchMap.set(r.episode, m);
      matchCounts.set(m.id, (matchCounts.get(m.id) ?? 0) + 1);
    }
  }

  const usedIds = new Set<number>();
  return refEps.map((r) => {
    const m = matchMap.get(r.episode);
    const isSplitMulti = m != null && (matchCounts.get(m.id) ?? 0) > 1;
    const base = (m ?? tmdbEpisodes[0]) as T;
    const syntheticId = -(season * 100_000 + r.episode);
    const id = !isSplitMulti && m && !usedIds.has(m.id) ? m.id : syntheticId;
    usedIds.add(id);

    const name = isSplitMulti ? r.name || m?.name || "" : m?.name?.trim() || r.name || "";
    const overview = isSplitMulti
      ? r.overview || m?.overview || ""
      : m?.overview?.trim() || r.overview || "";
    const stillPath = m?.stillPath ?? null;
    const stillUrl = stillPath ? undefined : (m?.stillUrl ?? r.thumbnail);
    const voteAverage = isSplitMulti
      ? (r.rating ?? (m?.voteAverage && m.voteAverage > 0 ? m.voteAverage : null))
      : m?.voteAverage && m.voteAverage > 0
        ? m.voteAverage
        : (r.rating ?? null);
    const runtime = r.runtime ?? m?.runtime ?? null;
    const airDate = r.airDate ?? m?.airDate ?? null;

    return {
      ...base,
      id,
      seasonNumber: season,
      episodeNumber: r.episode,
      name,
      overview,
      stillPath,
      ...(stillUrl !== undefined ? { stillUrl } : {}),
      airDate,
      runtime,
      voteAverage,
    };
  });
}

export function reconcileSeasonCounts<S extends SeasonLike>(
  seasons: S[],
  cinemetaVideos: readonly CinemetaVideoLike[] | undefined,
): S[] {
  if (!cinemetaVideos || cinemetaVideos.length === 0 || seasons.length === 0) return seasons;
  const counts = new Map<number, Set<number>>();
  for (const v of cinemetaVideos) {
    const s = v.season;
    const e = v.episode ?? v.number;
    if (typeof s !== "number" || s < 1 || typeof e !== "number" || !Number.isFinite(e) || e < 1) {
      continue;
    }
    let set = counts.get(s);
    if (!set) {
      set = new Set<number>();
      counts.set(s, set);
    }
    set.add(e);
  }
  let changed = false;
  const out = seasons.map((s) => {
    const cmCount = counts.get(s.seasonNumber)?.size ?? 0;
    if (cmCount <= s.episodeCount) return s;
    changed = true;
    return { ...s, episodeCount: cmCount };
  });
  return changed ? out : seasons;
}

const GENERIC_EP_NAME_RX = /^(?:episode|ep\.?)\s*\d+$/i;

function isGenericTitle(name: string | undefined): boolean {
  const trimmed = name?.trim() ?? "";
  return !trimmed || GENERIC_EP_NAME_RX.test(trimmed);
}

export function enrichPlayEpisodesWithTmdb<T extends PlayEpisodeLike>(
  episodes: T[],
  tmdbEpisodes: readonly TmdbEpisodeLike[],
  stillUrlFn: (stillPath?: string | null) => string | undefined,
): { episodes: T[]; tmdbStills: Map<string, string> } {
  const tmdbStills = new Map<string, string>();
  if (episodes.length === 0 || tmdbEpisodes.length === 0) {
    return { episodes, tmdbStills };
  }

  const refEps = episodes.map((ep) => ({
    episode: ep.episode,
    airDate: ep.airDate ?? null,
    day: normalizeAirDateDay(ep.airDate),
  }));
  const shifted = isSeasonShifted(refEps, tmdbEpisodes);
  const matchMap = new Map<number, TmdbEpisodeLike>();
  const matchCounts = new Map<number, number>();
  for (const r of refEps) {
    const m = matchTmdbEpisodeForCinemeta(r, tmdbEpisodes, shifted);
    if (m) {
      matchMap.set(r.episode, m);
      matchCounts.set(m.id, (matchCounts.get(m.id) ?? 0) + 1);
    }
  }

  let changed = false;
  const enriched = episodes.map((ep) => {
    const m = matchMap.get(ep.episode);
    if (!m) return ep;
    const isSplitMulti = (matchCounts.get(m.id) ?? 0) > 1;
    const still = stillUrlFn(m.stillPath) ?? m.stillUrl;
    if (still) tmdbStills.set(`${ep.season}:${ep.episode}`, still);

    const nextName =
      !isSplitMulti && isGenericTitle(ep.name) && m.name?.trim() && !isGenericTitle(m.name)
        ? m.name.trim()
        : ep.name;
    const nextOverview =
      !ep.overview?.trim() && m.overview?.trim() ? m.overview.trim() : ep.overview;
    const nextRuntime =
      ep.runtime == null && m.runtime != null && m.runtime > 0 ? m.runtime : ep.runtime;
    const nextRating =
      ep.rating == null && m.voteAverage != null && m.voteAverage > 0 ? m.voteAverage : ep.rating;

    if (
      nextName === ep.name &&
      nextOverview === ep.overview &&
      nextRuntime === ep.runtime &&
      nextRating === ep.rating
    ) {
      return ep;
    }
    changed = true;
    return {
      ...ep,
      name: nextName,
      overview: nextOverview,
      runtime: nextRuntime,
      rating: nextRating,
    };
  });

  return { episodes: changed ? enriched : episodes, tmdbStills };
}
