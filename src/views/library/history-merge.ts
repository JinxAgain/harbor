import { episodeFromVideoId, libraryMetaType, type LibraryItem } from "@/lib/stremio";
import type { SimklHistoryItem } from "@/lib/simkl/history";
import type { HistoryItem } from "@/lib/trakt/history";
import { parseTs, type WatchlistMerged } from "./shared";

export type HistoryEntry = WatchlistMerged & {
  season?: number;
  episode?: number;
  progress: number;
  watched: boolean;
  durationMs: number;
  timeOffsetMs: number;
  watchedAt: number | null;
  item?: LibraryItem;
};

export function filterHistory(items: LibraryItem[]): LibraryItem[] {
  return items
    .filter((i) => !i.removed || i.temp)
    .filter(
      (i) =>
        (i.state?.flaggedWatched ?? 0) > 0 ||
        (i.state?.timesWatched ?? 0) > 0 ||
        (i.state?.timeOffset ?? 0) > 0,
    )
    .sort(
      (a, b) =>
        Date.parse(b.state?.lastWatched ?? b._mtime) - Date.parse(a.state?.lastWatched ?? a._mtime),
    );
}

function episodeOf(i: LibraryItem): { season: number; episode: number } | null {
  const s = i.state?.season;
  const e = i.state?.episode;
  if (s && e) return { season: s, episode: e };
  const vid = i.state?.video_id ?? "";
  if (/^(kitsu|mal|anilist|anidb):/.test(i._id) && vid.split(":").length === 3) {
    const ep = Number(vid.split(":")[2]);
    return ep > 0 ? { season: 1, episode: ep } : null;
  }
  const parsed = episodeFromVideoId(vid);
  return parsed && parsed.episode > 0 ? parsed : null;
}

function simklHistoryIdentity(h: SimklHistoryItem): {
  primary: string;
  aliases: string[];
  mediaType: "movie" | "series";
} {
  const isMovie = h.type === "movie";
  const aliases: string[] = [];
  if (h.category === "anime") {
    if (h.kitsu != null) aliases.push(`kitsu:${h.kitsu}`);
    if (h.mal != null) aliases.push(`mal:${h.mal}`);
    if (h.anilist != null) aliases.push(`anilist:${h.anilist}`);
    if (h.anidb != null) aliases.push(`anidb:${h.anidb}`);
  }
  if (isMovie) {
    if (h.imdb) aliases.push(h.imdb);
    if (h.tmdb != null) aliases.push(`tmdb:movie:${h.tmdb}`);
  } else {
    if (h.showImdb) aliases.push(h.showImdb);
    if (h.showTmdb != null) aliases.push(`tmdb:tv:${h.showTmdb}`);
  }
  if (h.kitsu != null && !aliases.includes(`kitsu:${h.kitsu}`)) aliases.push(`kitsu:${h.kitsu}`);
  if (h.mal != null && !aliases.includes(`mal:${h.mal}`)) aliases.push(`mal:${h.mal}`);
  if (h.anilist != null && !aliases.includes(`anilist:${h.anilist}`))
    aliases.push(`anilist:${h.anilist}`);
  if (h.anidb != null && !aliases.includes(`anidb:${h.anidb}`)) aliases.push(`anidb:${h.anidb}`);
  if (aliases.length === 0) aliases.push(`simkl:${h.simklId ?? h.id}`);
  return {
    primary: aliases[0],
    aliases,
    mediaType: isMovie ? "movie" : "series",
  };
}

export function mergeHistory(
  stremio: LibraryItem[],
  trakt: HistoryItem[],
  simkl: SimklHistoryItem[] = [],
): HistoryEntry[] {
  const out = new Map<string, HistoryEntry>();
  const slotByAlias = new Map<string, string>();

  for (const item of stremio) {
    const dur = item.state?.duration ?? 0;
    const off = item.state?.timeOffset ?? 0;
    const progress = dur > 0 ? Math.min(1, off / dur) : 0;
    const ep = item.type === "movie" ? null : episodeOf(item);
    out.set(item._id, {
      key: item._id,
      meta: {
        id: item._id,
        type: libraryMetaType(item.type),
        name: item.name,
        poster: item.poster,
        background: item.background,
      },
      date: parseTs(item._mtime),
      stremioId: item._id,
      season: ep?.season,
      episode: ep?.episode,
      progress,
      watched:
        (item.state?.flaggedWatched ?? 0) > 0 ||
        (item.state?.timesWatched ?? 0) > 0 ||
        progress >= 0.9,
      durationMs: dur,
      timeOffsetMs: off,
      watchedAt: parseTs(item.state?.lastWatched ?? item._mtime),
      item,
    });
    slotByAlias.set(item._id, item._id);
  }
  for (const h of trakt) {
    const id = h.type === "movie" ? h.imdb : h.showImdb;
    const tmdb = h.type === "movie" ? h.tmdb : h.showTmdb;
    const tmdbKey = tmdb != null ? `tmdb:${h.type === "movie" ? "movie" : "tv"}:${tmdb}` : null;
    if (!id) continue;
    const existingSlot = slotByAlias.get(id) ?? (tmdbKey ? slotByAlias.get(tmdbKey) : undefined);
    if (existingSlot || out.has(id)) {
      if (tmdbKey && existingSlot) slotByAlias.set(tmdbKey, existingSlot);
      continue;
    }
    out.set(id, {
      key: id,
      meta: {
        id,
        type: h.type === "movie" ? "movie" : "series",
        name: h.title,
      },
      date: parseTs(h.watchedAt),
      progress: 0,
      watched: false,
      durationMs: 0,
      timeOffsetMs: 0,
      watchedAt: parseTs(h.watchedAt),
    });
    slotByAlias.set(id, id);
    if (tmdbKey) slotByAlias.set(tmdbKey, id);
  }
  for (const h of simkl) {
    const { primary, aliases, mediaType } = simklHistoryIdentity(h);
    const poster = h.poster ? `https://simkl.in/posters/${h.poster}_m.jpg` : undefined;
    const simklTs = parseTs(h.watchedAt);
    const matchedSlot = aliases.map((a) => slotByAlias.get(a)).find((s) => s !== undefined);
    if (matchedSlot) {
      const existing = out.get(matchedSlot);
      if (existing) {
        const simklNewer =
          simklTs != null && (existing.watchedAt == null || simklTs > existing.watchedAt);
        const keepInProgress = existing.progress > 0 && !existing.watched && !simklNewer;
        const bestWatchedAt = simklNewer ? simklTs : existing.watchedAt;
        const bestDate =
          simklTs != null && (existing.date == null || simklTs > existing.date)
            ? simklTs
            : existing.date;
        const nextSeason = simklNewer
          ? (h.season ?? existing.season)
          : (existing.season ?? h.season);
        const nextEpisode = simklNewer
          ? (h.number ?? existing.episode)
          : (existing.episode ?? h.number);
        const sameEpisode = nextSeason === existing.season && nextEpisode === existing.episode;
        const resetProgress = simklNewer && !keepInProgress;
        out.set(matchedSlot, {
          ...existing,
          meta: {
            ...existing.meta,
            poster: existing.meta.poster ?? poster,
            releaseInfo: existing.meta.releaseInfo ?? (h.year ? String(h.year) : undefined),
          },
          season: nextSeason,
          episode: nextEpisode,
          progress: resetProgress ? 0 : existing.progress,
          durationMs: resetProgress ? 0 : existing.durationMs,
          timeOffsetMs: resetProgress ? 0 : existing.timeOffsetMs,
          item: resetProgress && !sameEpisode ? undefined : existing.item,
          watched: keepInProgress ? false : true,
          watchedAt: bestWatchedAt,
          date: bestDate,
        });
      }
      for (const a of aliases) slotByAlias.set(a, matchedSlot);
      continue;
    }
    out.set(primary, {
      key: `simkl-${h.simklId ?? h.id}`,
      meta: {
        id: primary,
        type: mediaType,
        name: h.title || primary,
        releaseInfo: h.year ? String(h.year) : undefined,
        poster,
      },
      date: simklTs,
      season: h.season,
      episode: h.number,
      progress: 0,
      watched: true,
      durationMs: 0,
      timeOffsetMs: 0,
      watchedAt: simklTs,
    });
    for (const a of aliases) slotByAlias.set(a, primary);
  }
  return Array.from(out.values());
}

export function historyItemsToDated(items: HistoryItem[]): WatchlistMerged[] {
  const seen = new Set<string>();
  const out: WatchlistMerged[] = [];
  for (const h of items) {
    const id = h.type === "movie" ? h.imdb : h.showImdb;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      key: id,
      meta: {
        id,
        type: h.type === "movie" ? "movie" : "series",
        name: h.title,
      },
      date: parseTs(h.watchedAt),
    });
  }
  return out;
}
