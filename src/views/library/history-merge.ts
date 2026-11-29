import {
  normalizeMediaId,
  pickPreferredPoster,
  preferCanonicalId,
  resolveLibraryIdentity,
  type LibraryIdBridgeContext,
} from "@/lib/library-id";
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
  const isNativeAnimeSeason =
    h.category === "anime" &&
    !isMovie &&
    (h.kitsu != null || h.mal != null || h.anilist != null || h.anidb != null);
  if (h.category === "anime") {
    if (h.kitsu != null) aliases.push(`kitsu:${h.kitsu}`);
    if (h.mal != null) aliases.push(`mal:${h.mal}`);
    if (h.anilist != null) aliases.push(`anilist:${h.anilist}`);
    if (h.anidb != null) aliases.push(`anidb:${h.anidb}`);
  }
  if (isMovie) {
    if (h.imdb) aliases.push(h.imdb);
    if (h.tmdb != null) aliases.push(`tmdb:movie:${h.tmdb}`);
    if (h.tvdb != null) aliases.push(`tvdb:movie:${h.tvdb}`);
  } else if (!isNativeAnimeSeason) {
    if (h.showImdb) aliases.push(h.showImdb);
    if (h.showTmdb != null) aliases.push(`tmdb:tv:${h.showTmdb}`);
    if (h.tvdb != null) aliases.push(`tvdb:series:${h.tvdb}`);
  }
  if (h.kitsu != null && !aliases.includes(`kitsu:${h.kitsu}`)) aliases.push(`kitsu:${h.kitsu}`);
  if (h.mal != null && !aliases.includes(`mal:${h.mal}`)) aliases.push(`mal:${h.mal}`);
  if (h.anilist != null && !aliases.includes(`anilist:${h.anilist}`))
    aliases.push(`anilist:${h.anilist}`);
  if (h.anidb != null && !aliases.includes(`anidb:${h.anidb}`)) aliases.push(`anidb:${h.anidb}`);
  const simklKey = `simkl:${h.simklId ?? h.id}`;
  if (!aliases.includes(simklKey)) aliases.push(simklKey);
  return {
    primary: aliases[0],
    aliases,
    mediaType: isMovie ? "movie" : "series",
  };
}

function maxTs(a: number | null, b: number | null): number | null {
  if (a == null) return b;
  if (b == null) return a;
  return Math.max(a, b);
}

function combineHistorySlots(
  a: HistoryEntry,
  b: HistoryEntry,
  preferAnimeNative = false,
): HistoryEntry {
  const nextId = preferCanonicalId(a.meta.id, b.meta.id, preferAnimeNative);
  const bNewer = b.watchedAt != null && (a.watchedAt == null || b.watchedAt > a.watchedAt);
  const stremioIds = Array.from(
    new Set([
      ...(a.stremioIds ?? (a.stremioId ? [a.stremioId] : [])),
      ...(b.stremioIds ?? (b.stremioId ? [b.stremioId] : [])),
    ]),
  );
  const preferB = nextId === b.meta.id && nextId !== a.meta.id;
  const poster = preferB
    ? pickPreferredPoster(b.meta.poster, a.meta.poster, nextId)
    : pickPreferredPoster(a.meta.poster, b.meta.poster, nextId);
  return {
    ...a,
    meta: {
      ...a.meta,
      id: nextId,
      name: a.meta.name && a.meta.name !== a.meta.id ? a.meta.name : b.meta.name || nextId,
      poster,
      background: a.meta.background ?? b.meta.background,
      releaseInfo: a.meta.releaseInfo ?? b.meta.releaseInfo,
    },
    date: maxTs(a.date, b.date),
    stremioId: a.stremioId ?? b.stremioId,
    ...(stremioIds.length > 0 ? { stremioIds } : {}),
    season: bNewer ? (b.season ?? a.season) : (a.season ?? b.season),
    episode: bNewer ? (b.episode ?? a.episode) : (a.episode ?? b.episode),
    progress: bNewer ? b.progress : a.progress,
    watched: a.watched || b.watched,
    durationMs: bNewer ? b.durationMs : a.durationMs,
    timeOffsetMs: bNewer ? b.timeOffsetMs : a.timeOffsetMs,
    watchedAt: maxTs(a.watchedAt, b.watchedAt),
    item: bNewer ? (b.item ?? a.item) : (a.item ?? b.item),
  };
}

export function mergeHistory(
  stremio: LibraryItem[],
  trakt: HistoryItem[],
  simkl: SimklHistoryItem[] = [],
  bridge?: LibraryIdBridgeContext,
): HistoryEntry[] {
  const out = new Map<string, HistoryEntry>();
  const slotByAlias = new Map<string, string>();

  const collapseSlots = (
    aliases: Iterable<string>,
    preferAnimeNative = false,
  ): string | undefined => {
    const matched = new Set<string>();
    for (const a of aliases) {
      const s = slotByAlias.get(a);
      if (s !== undefined) matched.add(s);
    }
    if (matched.size === 0) return undefined;
    const primarySlot = matched.values().next().value!;
    if (matched.size > 1) {
      let combined = out.get(primarySlot);
      for (const s of matched) {
        if (s === primarySlot) continue;
        const other = out.get(s);
        if (other) {
          combined = combined ? combineHistorySlots(combined, other, preferAnimeNative) : other;
          out.delete(s);
        }
      }
      if (combined) out.set(primarySlot, combined);
      for (const [alias, prevSlot] of slotByAlias) {
        if (matched.has(prevSlot)) slotByAlias.set(alias, primarySlot);
      }
    }
    return primarySlot;
  };

  for (const item of stremio) {
    const dur = item.state?.duration ?? 0;
    const off = item.state?.timeOffset ?? 0;
    const progress = dur > 0 ? Math.min(1, off / dur) : 0;
    const ep = item.type === "movie" ? null : episodeOf(item);
    const metaType = libraryMetaType(item.type);
    const kind = metaType === "movie" ? "movie" : "series";
    const identity = resolveLibraryIdentity(item._id, kind, bridge);
    const itemDate = parseTs(item._mtime);
    const itemWatchedAt = parseTs(item.state?.lastWatched ?? item._mtime);
    const itemWatched =
      (item.state?.flaggedWatched ?? 0) > 0 ||
      (item.state?.timesWatched ?? 0) > 0 ||
      progress >= 0.9;
    const itemCanonical = identity.canonicalId || item._id;
    const cleanItemPoster = pickPreferredPoster(identity.cleanPoster, item.poster, itemCanonical);

    const matchedSlot = collapseSlots(identity.aliases);
    if (matchedSlot) {
      const existing = out.get(matchedSlot);
      if (existing) {
        const nextId = preferCanonicalId(existing.meta.id, identity.canonicalId);
        const newerItem =
          itemWatchedAt != null &&
          (existing.watchedAt == null || itemWatchedAt > existing.watchedAt);
        const nextStremioIds = Array.from(
          new Set([
            ...(existing.stremioIds ?? (existing.stremioId ? [existing.stremioId] : [])),
            item._id,
          ]),
        );
        out.set(matchedSlot, {
          ...existing,
          meta: {
            ...existing.meta,
            id: nextId,
            poster: pickPreferredPoster(existing.meta.poster, cleanItemPoster, nextId),
            background: existing.meta.background ?? item.background,
            releaseInfo: existing.meta.releaseInfo ?? identity.year,
          },
          date: maxTs(existing.date, itemDate),
          stremioId: existing.stremioId ?? item._id,
          stremioIds: nextStremioIds,
          season: newerItem ? (ep?.season ?? existing.season) : (existing.season ?? ep?.season),
          episode: newerItem
            ? (ep?.episode ?? existing.episode)
            : (existing.episode ?? ep?.episode),
          progress: newerItem ? progress : existing.progress,
          watched: existing.watched || itemWatched,
          durationMs: newerItem ? dur : existing.durationMs,
          timeOffsetMs: newerItem ? off : existing.timeOffsetMs,
          watchedAt: maxTs(existing.watchedAt, itemWatchedAt),
          item: newerItem ? item : existing.item,
        });
      }
      for (const a of identity.aliases) slotByAlias.set(a, matchedSlot);
      continue;
    }

    const slot = identity.canonicalId || item._id;
    out.set(slot, {
      key: slot,
      meta: {
        id: slot,
        type: metaType,
        name: item.name,
        poster: cleanItemPoster,
        background: item.background,
        releaseInfo: identity.year,
      },
      date: itemDate,
      stremioId: item._id,
      stremioIds: [item._id],
      season: ep?.season,
      episode: ep?.episode,
      progress,
      watched: itemWatched,
      durationMs: dur,
      timeOffsetMs: off,
      watchedAt: itemWatchedAt,
      item,
    });
    for (const a of identity.aliases) slotByAlias.set(a, slot);
  }

  for (const h of trakt) {
    const id = h.type === "movie" ? h.imdb : h.showImdb;
    const tmdb = h.type === "movie" ? h.tmdb : h.showTmdb;
    const tmdbKey = tmdb != null ? `tmdb:${h.type === "movie" ? "movie" : "tv"}:${tmdb}` : null;
    const primary = id ?? tmdbKey;
    if (!primary) continue;
    const kind = h.type === "movie" ? "movie" : "series";
    const identity = resolveLibraryIdentity(primary, kind, bridge);
    const aliases = Array.from(
      new Set([...identity.aliases, ...(id ? [id] : []), ...(tmdbKey ? [tmdbKey] : [])]),
    );
    const existingSlot = collapseSlots(aliases) ?? (out.has(primary) ? primary : undefined);
    if (existingSlot) {
      const slot = existingSlot;
      const existing = out.get(slot);
      if (existing) {
        const canonicalId = preferCanonicalId(
          existing.meta.id,
          id ? preferCanonicalId(identity.canonicalId, id) : identity.canonicalId,
        );
        if (canonicalId !== existing.meta.id || (!existing.meta.poster && identity.cleanPoster)) {
          out.set(slot, {
            ...existing,
            meta: {
              ...existing.meta,
              id: canonicalId,
              poster: pickPreferredPoster(existing.meta.poster, identity.cleanPoster, canonicalId),
              releaseInfo: existing.meta.releaseInfo ?? identity.year,
            },
          });
        }
      }
      for (const a of aliases) slotByAlias.set(a, slot);
      continue;
    }
    const slotId = id ?? identity.canonicalId ?? primary;
    out.set(slotId, {
      key: slotId,
      meta: {
        id: slotId,
        type: kind,
        name: h.title,
        poster: identity.cleanPoster,
        releaseInfo: identity.year,
      },
      date: parseTs(h.watchedAt),
      progress: 0,
      watched: false,
      durationMs: 0,
      timeOffsetMs: 0,
      watchedAt: parseTs(h.watchedAt),
    });
    for (const a of aliases) slotByAlias.set(a, slotId);
  }

  for (const h of simkl) {
    const { primary, aliases, mediaType } = simklHistoryIdentity(h);
    const poster = h.poster ? `https://simkl.in/posters/${h.poster}_m.jpg` : undefined;
    const simklTs = parseTs(h.watchedAt);
    const preferAnimeNative = h.category === "anime" && mediaType === "series";
    const expandedAliases = Array.from(
      new Set([...aliases, ...aliases.map((a) => normalizeMediaId(a, mediaType)).filter(Boolean)]),
    );
    const matchedSlot = collapseSlots(expandedAliases, preferAnimeNative);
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
        const upgradedId = preferCanonicalId(existing.meta.id, primary, preferAnimeNative);
        out.set(matchedSlot, {
          ...existing,
          meta: {
            ...existing.meta,
            id: upgradedId,
            poster: pickPreferredPoster(existing.meta.poster, poster, upgradedId),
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
      for (const a of expandedAliases) slotByAlias.set(a, matchedSlot);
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
    for (const a of expandedAliases) slotByAlias.set(a, primary);
  }
  return Array.from(out.values());
}

export function historyItemsToDated(items: HistoryItem[]): WatchlistMerged[] {
  const seen = new Set<string>();
  const out: WatchlistMerged[] = [];
  for (const h of items) {
    const id = h.type === "movie" ? h.imdb : h.showImdb;
    const tmdb = h.type === "movie" ? h.tmdb : h.showTmdb;
    const resolvedId =
      id ?? (tmdb != null ? `tmdb:${h.type === "movie" ? "movie" : "tv"}:${tmdb}` : null);
    if (!resolvedId || seen.has(resolvedId)) continue;
    seen.add(resolvedId);
    out.push({
      key: resolvedId,
      meta: {
        id: resolvedId,
        type: h.type === "movie" ? "movie" : "series",
        name: h.title,
      },
      date: parseTs(h.watchedAt),
    });
  }
  return out;
}
