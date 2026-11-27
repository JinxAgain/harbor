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

const DEDUP_WINDOW_MS = 5 * 60 * 1000;

function localAnimeEvents(
  exclude: Set<string>,
  mergedTimestamps: Map<string, number[]>,
): WatchEvent[] {
  const out: WatchEvent[] = [];
  const seen = new Set<string>();
  const push = (id: string, title: string, ts: number) => {
    if (!id || !title || !Number.isFinite(ts) || ts <= 0) return;
    if (!(isAnimeId(id) || isDetectedAnime(id))) return;
    const key = `${id}:${ts}`;
    if (seen.has(key) || exclude.has(key)) return;
    const remoteTimes = mergedTimestamps.get(id);
    if (remoteTimes?.some((rts) => Math.abs(rts - ts) <= DEDUP_WINDOW_MS)) return;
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
      // Ignore watchlist-addition timestamps so bulk imports/plan-to-watch dates do not pollute watch history.
      const rawDate =
        item.lastWatchedAt ??
        (item.watchedAt && item.watchedAt !== item.addedAt ? item.watchedAt : null);
      const ts = Date.parse(rawDate ?? "");
      if (Number.isFinite(ts) && ts > 0) {
        events.push({
          id,
          title: item.title,
          type,
          watchedAt: ts,
          imdb,
          ...(type === "anime" ? { isMovie: true } : {}),
        });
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
      const rawDate =
        item.lastWatchedAt ??
        (item.watchedAt && item.watchedAt !== item.addedAt ? item.watchedAt : null);
      const ts = Date.parse(rawDate ?? "");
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
    const mergedTimestamps = new Map<string, number[]>();
    const canonicalByImdb = new Map<string, { id: string; type: WatchType; isMovie?: boolean }>();

    const recordMergedTs = (key: string | undefined, ts: number) => {
      if (!key) return;
      const list = mergedTimestamps.get(key);
      if (list) list.push(ts);
      else mergedTimestamps.set(key, [ts]);
    };

    for (const ev of traktEvents) {
      seenExact.add(`${ev.id}:${ev.watchedAt}`);
      merged.push(ev);
      if (ev.imdb && !canonicalByImdb.has(ev.imdb)) {
        canonicalByImdb.set(ev.imdb, { id: ev.id, type: ev.type, isMovie: ev.isMovie });
      }
      const canonKey = ev.imdb ?? ev.id;
      const list = traktTimestamps.get(canonKey);
      if (list) list.push(ev.watchedAt);
      else traktTimestamps.set(canonKey, [ev.watchedAt]);
      recordMergedTs(ev.id, ev.watchedAt);
      recordMergedTs(ev.imdb, ev.watchedAt);
    }

    for (const ev of simklEvents) {
      const exactKey = `${ev.id}:${ev.watchedAt}`;
      if (seenExact.has(exactKey)) continue;
      const canonKey = ev.imdb ?? ev.id;
      if (ev.imdb) {
        const existing = canonicalByImdb.get(ev.imdb);
        if (!existing) {
          canonicalByImdb.set(ev.imdb, { id: ev.id, type: ev.type, isMovie: ev.isMovie });
        } else {
          if (ev.type === "anime") existing.type = "anime";
          if (ev.isMovie) existing.isMovie = true;
        }
      }
      const traktTimes = traktTimestamps.get(canonKey) ?? traktTimestamps.get(ev.id);
      if (traktTimes?.some((ts) => Math.abs(ts - ev.watchedAt) <= DEDUP_WINDOW_MS)) {
        continue;
      }
      seenExact.add(exactKey);
      merged.push(ev);
      recordMergedTs(ev.id, ev.watchedAt);
      recordMergedTs(ev.imdb, ev.watchedAt);
    }

    // Normalize events sharing an IMDb ID to a single canonical identity/type so
    // Trakt and Simkl plays do not split a single title into two TopTitles rows.
    for (let i = 0; i < merged.length; i += 1) {
      const ev = merged[i];
      if (!ev.imdb) continue;
      const canon = canonicalByImdb.get(ev.imdb);
      if (canon && (ev.id !== canon.id || ev.type !== canon.type || ev.isMovie !== canon.isMovie)) {
        merged[i] = {
          ...ev,
          id: canon.id,
          type: canon.type,
          ...(canon.isMovie ? { isMovie: true } : {}),
        };
      }
    }

    const source: WrappedSource = traktEvents.length > 0 ? "trakt" : "simkl";
    return { events: [...merged, ...localAnimeEvents(seenExact, mergedTimestamps)], source };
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
