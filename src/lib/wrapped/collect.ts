import { manualWatchedLibraryItems } from "@/lib/manual-watched";
import { playbackEntries } from "@/lib/playback-history";
import {
  getLocalCache,
  hydrateLocalCache,
  simklItemIsMovie,
  simklItemPrimaryId,
  syncWatchlistCache,
} from "@/lib/simkl/activities";
import { fetchWatchedHistory as fetchTraktHistory } from "@/lib/trakt/history";
import { isDetectedAnime } from "@/lib/anime-detect";
import type { WatchEvent, WatchType, WrappedSource } from "./types";

const isAnimeId = (id: string) => /^(kitsu|mal|anilist|anidb|simkl):/.test(id);

function isAnime(id: string, imdb?: string): boolean {
  return isAnimeId(id) || isDetectedAnime(id) || (imdb != null && isDetectedAnime(imdb));
}

function localType(id: string): WatchType {
  return isAnimeId(id) || isDetectedAnime(id) ? "anime" : "series";
}

function localAnimeEvents(exclude: Set<string>): WatchEvent[] {
  const out: WatchEvent[] = [];
  const seen = new Set<string>();
  const push = (id: string, title: string, ts: number) => {
    if (!id || !title || !Number.isFinite(ts) || ts <= 0) return;
    if (!(isAnimeId(id) || isDetectedAnime(id))) return;
    const key = `${id}:${ts}`;
    if (seen.has(key) || exclude.has(key)) return;
    seen.add(key);
    out.push({ id, title, type: "anime", watchedAt: ts });
  };
  try {
    for (const li of manualWatchedLibraryItems()) {
      push(li._id, li.name ?? li._id, Date.parse(li.state?.lastWatched ?? li._mtime ?? ""));
    }
  } catch {
    /* ignore */
  }
  try {
    for (const p of playbackEntries()) {
      push(p.metaId, p.parsedTitle || p.title || p.metaId, p.savedAt);
    }
  } catch {
    /* ignore */
  }
  return out;
}

async function collectSimklEvents(): Promise<WatchEvent[]> {
  await hydrateLocalCache().catch(() => null);
  const cache = await syncWatchlistCache().catch(() => getLocalCache());
  if (!cache) return [];

  const events: WatchEvent[] = [];
  for (const item of Object.values(cache.items)) {
    if (!item.title) continue;
    const isMovie = simklItemIsMovie(item);
    const id = simklItemPrimaryId(item, item.type === "anime");
    const imdb = item.ids?.imdb;
    const type: WatchType =
      item.type === "anime" || isAnime(id, imdb) ? "anime" : isMovie ? "movie" : "series";

    if (isMovie) {
      if (item.status !== "completed") continue;
      const ts = Date.parse(item.lastWatchedAt ?? item.watchedAt ?? "");
      if (Number.isFinite(ts) && ts > 0) {
        events.push({ id, title: item.title, type, watchedAt: ts, imdb });
      }
      continue;
    }

    let emittedEpisodes = 0;
    if (item.episodeWatchedAt) {
      for (const ts of Object.values(item.episodeWatchedAt)) {
        if (typeof ts === "number" && Number.isFinite(ts) && ts > 0) {
          events.push({ id, title: item.title, type, watchedAt: ts, imdb });
          emittedEpisodes += 1;
        }
      }
    }
    if (
      emittedEpisodes === 0 &&
      (item.status === "completed" || (item.watchedEpisodes?.length ?? 0) > 0)
    ) {
      const ts = Date.parse(item.lastWatchedAt ?? item.watchedAt ?? "");
      if (Number.isFinite(ts) && ts > 0) {
        events.push({ id, title: item.title, type, watchedAt: ts, imdb });
      }
    }
  }
  return events;
}

export async function collectWatchEvents(opts: {
  traktConnected: boolean;
  simklConnected?: boolean;
}): Promise<{ events: WatchEvent[]; source: WrappedSource }> {
  let traktEvents: WatchEvent[] = [];
  if (opts.traktConnected) {
    try {
      const hist = await fetchTraktHistory(2000);
      traktEvents = hist
        .map((h): WatchEvent => {
          const movie = h.type === "movie";
          const imdb = movie ? h.imdb : (h.showImdb ?? h.imdb);
          const tmdb = movie ? h.tmdb : (h.showTmdb ?? h.tmdb);
          const id =
            imdb ?? (tmdb != null ? `tmdb:${movie ? "movie" : "tv"}:${tmdb}` : String(h.id));
          const type: WatchType = isAnime(id, imdb) ? "anime" : movie ? "movie" : "series";
          return { id, title: h.title, type, watchedAt: Date.parse(h.watchedAt), imdb };
        })
        .filter((e) => e.title && Number.isFinite(e.watchedAt));
    } catch {
      /* fall through */
    }
  }

  let simklEvents: WatchEvent[] = [];
  if (opts.simklConnected) {
    try {
      simklEvents = await collectSimklEvents();
    } catch {
      /* fall through */
    }
  }

  if (traktEvents.length > 0 || simklEvents.length > 0) {
    const merged: WatchEvent[] = [];
    const seenExact = new Set<string>();
    const traktTimestamps = new Map<string, number[]>();
    const DEDUP_WINDOW_MS = 5 * 60 * 1000;

    for (const ev of traktEvents) {
      seenExact.add(`${ev.id}:${ev.watchedAt}`);
      merged.push(ev);
      const canonKey = `${ev.type}:${ev.imdb ?? ev.id}`;
      const list = traktTimestamps.get(canonKey);
      if (list) list.push(ev.watchedAt);
      else traktTimestamps.set(canonKey, [ev.watchedAt]);
    }

    for (const ev of simklEvents) {
      const exactKey = `${ev.id}:${ev.watchedAt}`;
      if (seenExact.has(exactKey)) continue;
      const canonKey = `${ev.type}:${ev.imdb ?? ev.id}`;
      const traktTimes = traktTimestamps.get(canonKey);
      if (traktTimes?.some((ts) => Math.abs(ts - ev.watchedAt) <= DEDUP_WINDOW_MS)) {
        continue;
      }
      seenExact.add(exactKey);
      merged.push(ev);
    }

    const source: WrappedSource = traktEvents.length > 0 ? "trakt" : "simkl";
    return { events: [...merged, ...localAnimeEvents(seenExact)], source };
  }

  const events: WatchEvent[] = [];
  try {
    for (const li of manualWatchedLibraryItems()) {
      const ts = Date.parse(li.state?.lastWatched ?? li._mtime ?? "");
      if (!li._id || !Number.isFinite(ts)) continue;
      events.push({
        id: li._id,
        title: li.name ?? li._id,
        type: localType(li._id),
        watchedAt: ts,
      });
    }
  } catch {
    /* ignore */
  }
  try {
    const seen = new Set(events.map((e) => `${e.id}:${e.watchedAt}`));
    for (const p of playbackEntries()) {
      const key = `${p.metaId}:${p.savedAt}`;
      if (seen.has(key)) continue;
      events.push({
        id: p.metaId,
        title: p.parsedTitle || p.title || p.metaId,
        type: localType(p.metaId),
        watchedAt: p.savedAt,
      });
    }
  } catch {
    /* ignore */
  }

  const valid = events.filter((e) => e.title && Number.isFinite(e.watchedAt) && e.watchedAt > 0);
  return valid.length > 0 ? { events: valid, source: "local" } : { events: [], source: "empty" };
}
