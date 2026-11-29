import { activeProfileId } from "@/lib/active-profile-id";
import {
  currentActivitiesAll,
  getSimklUnifiedBridge,
  resetActivitiesGate,
  subscribeActivitiesMutation,
} from "./activities/gate";
import type { SimklCache, SimklCacheItem } from "./activities/store";
import { simklRequest } from "./client";
import { simklTargetIds } from "./ids";
import { getSession, subscribeSession } from "./session";
import type { SimklTarget } from "./types";
import type { LibraryItem } from "@/lib/stremio";

export type WatchlistStatus = "watching" | "plantowatch" | "hold" | "completed" | "dropped";

export const SIMKL_STATUS_LABELS: Record<WatchlistStatus, string> = {
  watching: "Watching",
  plantowatch: "Plan to Watch",
  hold: "On Hold",
  completed: "Completed",
  dropped: "Dropped",
};

export const SHOW_STATUS_ORDER: WatchlistStatus[] = [
  "watching",
  "plantowatch",
  "completed",
  "hold",
  "dropped",
];
export const MOVIE_STATUS_ORDER: WatchlistStatus[] = ["plantowatch", "completed", "dropped"];

type RawIds = {
  simkl?: number;
  imdb?: string;
  tmdb?: number | string;
  mal?: number | string;
  kitsu?: number | string;
  anilist?: number | string;
  anidb?: number | string;
};
type RawEpisode = {
  number?: number;
  watched_at?: string | null;
  tvdb?: { season?: number; episode?: number };
};
type RawSeason = { number?: number; episodes?: RawEpisode[] };
type RawNode = { title?: string; ids?: RawIds };
type RawEntry = {
  status?: string;
  movie?: RawNode;
  show?: RawNode;
  anime?: RawNode;
  seasons?: RawSeason[];
};
type RawAllItems = { movies?: RawEntry[]; shows?: RawEntry[]; anime?: RawEntry[] };

export type SimklProgress = {
  statuses: Map<string, WatchlistStatus>;
  watched: Map<string, Set<string>>;
  watchedAt: Map<string, Map<string, number>>;
  completedSeries: LibraryItem[];
};

function isStatus(s: string | undefined): s is WatchlistStatus {
  return (
    s === "watching" || s === "plantowatch" || s === "hold" || s === "completed" || s === "dropped"
  );
}

function idKeys(ids: RawIds | undefined, kind: "movie" | "show"): string[] {
  if (!ids) return [];
  const keys: string[] = [];
  if (ids.imdb) keys.push(ids.imdb);
  if (ids.tmdb != null)
    keys.push(kind === "movie" ? `tmdb:movie:${ids.tmdb}` : `tmdb:tv:${ids.tmdb}`);
  if (ids.mal != null) keys.push(`mal:${ids.mal}`);
  if (ids.kitsu != null) keys.push(`kitsu:${ids.kitsu}`);
  if (ids.anilist != null) keys.push(`anilist:${ids.anilist}`);
  if (ids.anidb != null) keys.push(`anidb:${ids.anidb}`);
  if (ids.simkl != null && keys.length === 0) keys.push(`simkl:${ids.simkl}`);
  return keys;
}

function targetKeys(target: SimklTarget): string[] {
  const ids = simklTargetIds(target) as RawIds | undefined;
  const keys = idKeys(ids, target.kind === "movie" ? "movie" : "show");
  if (ids?.simkl != null && !keys.includes(`simkl:${ids.simkl}`)) {
    keys.push(`simkl:${ids.simkl}`);
  }
  return keys;
}

let cache: Promise<SimklProgress> | null = null;
let cacheMarker: string | null = null;
let sessionGeneration = 0;
let memoProgressSource: SimklCache | null = null;
let memoProgressVersion = -1;
let memoProgressValue: SimklProgress | null = null;

subscribeSession(() => {
  sessionGeneration += 1;
  cache = null;
  cacheMarker = null;
  memoProgressSource = null;
  memoProgressVersion = -1;
  memoProgressValue = null;
});

subscribeActivitiesMutation?.((mutation) => {
  if (!mutation) return;
  cacheMarker = null;
  memoProgressSource = null;
  memoProgressVersion = -1;
  memoProgressValue = null;
  if (mutation.kind === "remove-episodes" && cache) {
    const keys = idKeys(mutation.ids as RawIds, "show");
    void cache
      .then((data) => {
        for (const k of keys) {
          const eps = data.watched.get(k);
          const times = data.watchedAt.get(k);
          for (const epNum of mutation.episodes) {
            const epKey = `${mutation.season}:${epNum}`;
            eps?.delete(epKey);
            times?.delete(epKey);
          }
        }
        rememberSimklWatched(data.watched);
      })
      .catch(() => {});
  }
});

function parseRegularEpisode(key: string): [number, number] | null {
  const parts = key.split(":");
  if (parts.length !== 2) return null;
  const s = Number(parts[0]);
  const e = Number(parts[1]);
  if (!Number.isInteger(s) || !Number.isInteger(e) || s < 1 || e < 1) return null;
  return [s, e];
}

function legacyCacheKeysForItem(cacheObj: SimklCache, item: SimklCacheItem): string[] {
  const simklId = item.simklId;
  const keys: string[] = [];
  for (const [k, v] of Object.entries(cacheObj.imdbToSimkl)) if (v === simklId) keys.push(k);
  for (const [k, v] of Object.entries(cacheObj.tmdbToSimkl)) {
    if (v === simklId) keys.push(`tmdb:${k}`);
  }
  for (const [k, v] of Object.entries(cacheObj.malToSimkl))
    if (v === simklId) keys.push(`mal:${k}`);
  for (const [k, v] of Object.entries(cacheObj.kitsuToSimkl))
    if (v === simklId) keys.push(`kitsu:${k}`);
  if (keys.length === 0) keys.push(`simkl:${simklId}`);
  return keys;
}

export function buildSimklProgressFromCache(cacheObj: SimklCache | null): SimklProgress {
  if (!cacheObj) {
    return {
      statuses: new Map(),
      watched: new Map(),
      watchedAt: new Map(),
      completedSeries: [],
    };
  }
  const currentVersion = getSimklUnifiedBridge?.()?.getCacheVersion?.() ?? -1;
  if (
    memoProgressSource === cacheObj &&
    memoProgressVersion === currentVersion &&
    memoProgressValue
  ) {
    return memoProgressValue;
  }

  const statuses = new Map<string, WatchlistStatus>();
  const watched = new Map<string, Set<string>>();
  const watchedAt = new Map<string, Map<string, number>>();
  const completedSeries: LibraryItem[] = [];

  const PROGRESS_STATUS_PRIORITY: Record<WatchlistStatus, number> = {
    watching: 5,
    hold: 4,
    dropped: 3,
    completed: 2,
    plantowatch: 1,
  };

  for (const item of Object.values(cacheObj.items)) {
    const isMovie = item.type === "movie" || (item.type === "anime" && item.animeType === "movie");
    const isAnime = item.type === "anime";
    const kind: "movie" | "show" = isMovie ? "movie" : "show";
    const keys = item.ids ? idKeys(item.ids, kind) : legacyCacheKeysForItem(cacheObj, item);
    if (keys.length === 0) continue;

    for (const k of keys) {
      const isNative = /^(mal|kitsu|anilist|anidb|simkl):/.test(k);
      if (!isAnime || isNative) {
        statuses.set(k, item.status);
      } else {
        const prev = statuses.get(k);
        if (!prev || PROGRESS_STATUS_PRIORITY[item.status] > PROGRESS_STATUS_PRIORITY[prev]) {
          statuses.set(k, item.status);
        }
      }
    }

    if (!isMovie && item.status !== "plantowatch") {
      const eps = new Set(item.watchedEpisodes ?? []);
      const times = new Map<string, number>();
      if (item.episodeWatchedAt) {
        for (const [epKey, at] of Object.entries(item.episodeWatchedAt)) {
          if (typeof at === "number" && Number.isFinite(at) && at > 0) times.set(epKey, at);
        }
      }
      const tvdbEps = new Set(item.tvdbEpisodes ?? []);
      const tvdbTimes = new Map<string, number>();
      if (item.tvdbEpisodeWatchedAt) {
        for (const [epKey, at] of Object.entries(item.tvdbEpisodeWatchedAt)) {
          if (typeof at === "number" && Number.isFinite(at) && at > 0) tvdbTimes.set(epKey, at);
        }
      }

      for (const k of keys) {
        const mapped = isAnime && !/^(mal|kitsu|anilist|anidb|simkl):/.test(k);
        const keyEps = mapped ? tvdbEps : eps;
        const keyTimes = mapped ? tvdbTimes : times;
        if (keyEps.size) {
          const prev = watched.get(k);
          if (prev) {
            for (const epKey of keyEps) prev.add(epKey);
          } else {
            watched.set(k, new Set(keyEps));
          }
        }
        if (keyTimes.size) {
          const prevTimes = watchedAt.get(k);
          if (!prevTimes) {
            watchedAt.set(k, keyTimes);
          } else {
            const merged = new Map<string, number>(prevTimes);
            for (const [episode, at] of keyTimes) {
              merged.set(episode, Math.max(merged.get(episode) ?? 0, at));
            }
            watchedAt.set(k, merged);
          }
        }
      }

      const anchorId = isAnime ? keys.find((k) => /^(kitsu|mal|anilist):/.test(k)) : keys[0];
      if (
        anchorId &&
        item.title &&
        (item.status === "watching" || item.status === "completed") &&
        eps.size > 0
      ) {
        let bestSeason = 0;
        let bestEpisode = 0;
        let bestAt = -1;
        for (const [epKey, at] of times) {
          const parsed = parseRegularEpisode(epKey);
          if (!parsed) continue;
          if (at > bestAt) {
            bestAt = at;
            bestSeason = parsed[0];
            bestEpisode = parsed[1];
          }
        }
        if (bestSeason === 0) {
          let bestRank = -1;
          for (const epKey of eps) {
            const parsed = parseRegularEpisode(epKey);
            if (!parsed) continue;
            const rank = parsed[0] * 100000 + parsed[1];
            if (rank > bestRank) {
              bestRank = rank;
              bestSeason = parsed[0];
              bestEpisode = parsed[1];
            }
          }
          const fallbackTs = Date.parse(item.lastWatchedAt ?? item.watchedAt ?? "");
          bestAt = Number.isFinite(fallbackTs) && fallbackTs > 0 ? fallbackTs : 0;
        }
        if (bestSeason >= 1 && bestEpisode >= 1) {
          const when = new Date(Math.max(0, bestAt)).toISOString();
          completedSeries.push({
            _id: anchorId,
            type: "series",
            name: item.title,
            isAnime,
            state: {
              season: bestSeason,
              episode: bestEpisode,
              video_id: `${anchorId}:${bestSeason}:${bestEpisode}`,
              timeOffset: 0,
              duration: 0,
              flaggedWatched: 1,
              lastWatched: when,
            },
            removed: false,
            temp: false,
            _ctime: when,
            _mtime: when,
            external: "simkl",
          });
        }
      }
    }
  }

  const out: SimklProgress = { statuses, watched, watchedAt, completedSeries };
  memoProgressSource = cacheObj;
  memoProgressVersion = currentVersion;
  memoProgressValue = out;
  return out;
}

async function pull(): Promise<SimklProgress> {
  const data = await simklRequest<RawAllItems | null>(
    "/sync/all-items/all/all?extended=full_anime_seasons&episode_watched_at=yes",
  );
  const statuses = new Map<string, WatchlistStatus>();
  const watched = new Map<string, Set<string>>();
  const watchedAt = new Map<string, Map<string, number>>();
  const completedSeries: LibraryItem[] = [];
  const add = (entries: RawEntry[] | undefined, kind: "movie" | "show", isAnime = false) => {
    for (const e of entries ?? []) {
      const node = kind === "movie" ? e.movie : (e.show ?? e.anime);
      const keys = idKeys(node?.ids, kind);
      if (keys.length === 0) continue;
      if (isStatus(e.status)) for (const k of keys) statuses.set(k, e.status);
      if (kind === "show" && e.seasons) {
        const eps = new Set<string>();
        const times = new Map<string, number>();
        for (const s of e.seasons) {
          for (const ep of s.episodes ?? []) {
            if (s.number != null && ep.number != null) {
              const key = `${s.number}:${ep.number}`;
              eps.add(key);
              const at = ep.watched_at ? Date.parse(ep.watched_at) : NaN;
              if (Number.isFinite(at) && at > 0) times.set(key, at);
            }
          }
        }
        for (const k of keys) {
          // Anime provider IDs address a season; IMDb/TMDB address the franchise.
          // Only the explicit TVDB mapping can translate between those coordinates.
          const mapped = isAnime && !/^(mal|kitsu|anilist|anidb):/.test(k);
          const keyEps = mapped ? new Set<string>() : eps;
          const keyTimes = mapped ? new Map<string, number>() : times;
          if (mapped)
            for (const s of e.seasons)
              for (const ep of s.episodes ?? []) {
                if (ep.tvdb?.season == null || ep.tvdb.episode == null) continue;
                const key = `${ep.tvdb.season}:${ep.tvdb.episode}`;
                keyEps.add(key);
                const at = ep.watched_at ? Date.parse(ep.watched_at) : NaN;
                if (Number.isFinite(at) && at > 0) keyTimes.set(key, at);
              }
          if (keyEps.size)
            watched.set(k, watched.has(k) ? new Set([...watched.get(k)!, ...keyEps]) : keyEps);
          if (keyTimes.size) {
            const merged = watchedAt.has(k) ? new Map(watchedAt.get(k)) : keyTimes;
            for (const [episode, at] of keyTimes)
              merged.set(episode, Math.max(merged.get(episode) ?? 0, at));
            watchedAt.set(k, merged);
          }
        }
        const latest = [...times]
          .filter(([key]) =>
            key.split(":").every((n) => Number.isInteger(Number(n)) && Number(n) > 0),
          )
          .sort((a, b) => b[1] - a[1])[0];
        const anchorId = isAnime ? keys.find((k) => /^(kitsu|mal|anilist):/.test(k)) : keys[0];
        if (
          anchorId &&
          latest &&
          node?.title &&
          (e.status === "watching" || e.status === "completed")
        ) {
          const [season, episode] = latest[0].split(":").map(Number);
          if (!Number.isInteger(season) || !Number.isInteger(episode) || season < 1 || episode < 1)
            continue;
          const when = new Date(latest[1]).toISOString();
          completedSeries.push({
            _id: anchorId,
            type: "series",
            name: node.title,
            isAnime,
            state: {
              season,
              episode,
              video_id: `${anchorId}:${season}:${episode}`,
              timeOffset: 0,
              duration: 0,
              flaggedWatched: 1,
              lastWatched: when,
            },
            removed: false,
            temp: false,
            _ctime: when,
            _mtime: when,
            external: "simkl",
          });
        }
      }
    }
  };
  add(data?.movies, "movie");
  add(data?.shows, "show");
  add(data?.anime, "show", true);
  return { statuses, watched, watchedAt, completedSeries };
}

async function loadData(): Promise<SimklProgress> {
  const generation = sessionGeneration;
  const bridge = getSimklUnifiedBridge?.();
  if (bridge) {
    const unified = (await bridge.syncCache()) as SimklCache;
    if (generation !== sessionGeneration) throw new Error("SIMKL session changed");
    return buildSimklProgressFromCache(unified);
  }
  const all = await currentActivitiesAll();
  if (generation !== sessionGeneration) throw new Error("SIMKL session changed");
  if (!cache || (all !== null && all !== cacheMarker)) {
    const request = pull()
      .then((data) => {
        if (generation !== sessionGeneration) throw new Error("SIMKL session changed");
        rememberSimklWatched(data.watched);
        return data;
      })
      .catch((error: unknown) => {
        // A failed pull is not an empty library. Retry it on the next read, without
        // allowing an older account's completion to clear a newer account's cache.
        if (cache === request) {
          cache = null;
          cacheMarker = null;
        }
        throw error;
      });
    cache = request;
    cacheMarker = all;
  }
  return cache;
}

export async function loadSimklProgress(): Promise<SimklProgress> {
  return loadData();
}

export async function loadSimklStatusMap(): Promise<Map<string, WatchlistStatus>> {
  return (await loadData()).statuses;
}

export async function loadSimklWatchedMap(): Promise<Map<string, Set<string>>> {
  return (await loadData()).watched;
}

function simklWatchedKey(): string {
  return `harbor.simkl.watched.v1.${activeProfileId()}`;
}

// Synchronous starting point for the first paint. The async load still runs and replaces
// this, so a stale copy can only delay a card, never leave it permanently wrong.
export function peekSimklWatchedMap(): Map<string, Set<string>> {
  const bridge = getSimklUnifiedBridge?.();
  if (bridge) {
    return buildSimklProgressFromCache((bridge.getCache() as SimklCache | null) ?? null).watched;
  }
  if (typeof localStorage === "undefined") return new Map();
  try {
    const saved = JSON.parse(localStorage.getItem(simklWatchedKey()) ?? "null");
    if (
      !saved ||
      !saved.account ||
      saved.account !== getSession()?.username ||
      typeof saved.at !== "number" ||
      Date.now() - saved.at > 86400000
    )
      return new Map();
    const raw: unknown = saved.watched;
    if (!raw || typeof raw !== "object") return new Map();
    const map = new Map<string, Set<string>>();
    for (const [key, episodes] of Object.entries(raw as Record<string, unknown>)) {
      if (Array.isArray(episodes)) {
        map.set(key, new Set(episodes.filter((e): e is string => typeof e === "string")));
      }
    }
    return map;
  } catch {
    return new Map();
  }
}

function rememberSimklWatched(watched: Map<string, Set<string>>): void {
  if (typeof localStorage === "undefined") return;
  try {
    const flat: Record<string, string[]> = {};
    for (const [key, episodes] of watched) flat[key] = [...episodes];
    localStorage.setItem(
      simklWatchedKey(),
      JSON.stringify({ account: getSession()?.username, at: Date.now(), watched: flat }),
    );
  } catch {
    /* ignore quota */
  }
}

export function statusForId(map: Map<string, WatchlistStatus>, id: string): WatchlistStatus | null {
  return map.get(id) ?? null;
}

export function simklWatchedForId(
  map: Map<string, Set<string>>,
  ...ids: Array<string | null | undefined>
): Set<string> {
  for (const id of ids) {
    if (!id) continue;
    const set = map.get(id);
    if (set) return set;
  }
  return new Set();
}

export async function setSimklStatus(
  target: SimklTarget,
  status: WatchlistStatus,
): Promise<WatchlistStatus> {
  const ids = simklTargetIds(target);
  const bucket = target.kind === "movie" ? "movies" : "shows";
  const r = await simklRequest<{ added?: Record<string, Array<{ to?: string }>> }>(
    "/sync/add-to-list",
    { method: "POST", body: { to: status, [bucket]: [{ to: status, ids }] } },
  );
  const echoed = r?.added?.[bucket]?.[0]?.to;
  const final = isStatus(echoed) ? echoed : status;
  resetActivitiesGate?.({
    kind: "set-status",
    targetKind:
      target.kind === "movie"
        ? "movie"
        : target.kind === "anime" || target.kind === "anime-episode"
          ? "anime"
          : "show",
    ids: (ids ?? {}) as Record<string, unknown>,
    status: final,
  });
  if (!getSimklUnifiedBridge?.()) {
    const statuses = await loadData()
      .then((data) => data.statuses)
      .catch(() => null);
    if (statuses) for (const k of targetKeys(target)) statuses.set(k, final);
  }
  return final;
}

export async function clearSimklStatus(target: SimklTarget): Promise<void> {
  const ids = simklTargetIds(target);
  const bucket = target.kind === "movie" ? "movies" : "shows";
  await simklRequest("/sync/history/remove", { method: "POST", body: { [bucket]: [{ ids }] } });
  resetActivitiesGate?.({
    kind: "remove-target",
    ids: (ids ?? target) as Record<string, unknown>,
    targetKind: target.kind,
  });
  if (!getSimklUnifiedBridge?.()) {
    const data = await loadData().catch(() => null);
    if (data) {
      for (const k of targetKeys(target)) {
        data.statuses.delete(k);
        data.watched.delete(k);
        data.watchedAt.delete(k);
      }
      rememberSimklWatched(data.watched);
    }
  }
}
