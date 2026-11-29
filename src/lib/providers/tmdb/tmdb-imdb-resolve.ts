import { useEffect, useState } from "react";
import { lruSet } from "../../cache";
import { get } from "./tmdb-client";

const IMDB_CACHE_MAX = 3000;
const IMDB_CACHE_KEY = "harbor.tmdb.imdb.v1";
const imdbCache = new Map<string, string | null>();
const inflightImdb = new Map<string, Promise<string | null>>();
const imdbSubs = new Map<string, Set<() => void>>();
let imdbLoaded = false;
let imdbSaveTimer: number | null = null;

function loadImdbCache() {
  if (imdbLoaded) return;
  imdbLoaded = true;
  try {
    const raw = localStorage.getItem(IMDB_CACHE_KEY);
    if (raw) {
      const obj = JSON.parse(raw) as Record<string, string | null>;
      for (const [k, v] of Object.entries(obj)) imdbCache.set(k, v);
    }
  } catch {
    /* ignore */
  }
}

function persistImdbSoon() {
  if (imdbSaveTimer) clearTimeout(imdbSaveTimer);
  imdbSaveTimer = window.setTimeout(() => {
    try {
      localStorage.setItem(IMDB_CACHE_KEY, JSON.stringify(Object.fromEntries(imdbCache)));
    } catch {
      /* ignore */
    }
  }, 5000);
}

function notifyImdb(metaId: string) {
  imdbSubs.get(metaId)?.forEach((fn) => fn());
}

function normalizeTmdbLookupId(metaId?: string, type?: "movie" | "series"): string | undefined {
  if (!metaId) return undefined;
  const typed = metaId.match(/^tmdb:(movie|tv|series):(\d+)$/i);
  if (typed) {
    const kind = typed[1].toLowerCase() === "movie" ? "movie" : "tv";
    return `tmdb:${kind}:${typed[2]}`;
  }
  const bare = metaId.match(/^tmdb:(\d+)$/i);
  if (bare && type) {
    return `tmdb:${type === "series" ? "tv" : "movie"}:${bare[1]}`;
  }
  return metaId;
}

export function tmdbImdbCached(
  metaId?: string,
  type?: "movie" | "series",
): string | null | undefined {
  const norm = normalizeTmdbLookupId(metaId, type);
  if (!norm) return undefined;
  if (norm.startsWith("tt")) return norm;
  if (!norm.startsWith("tmdb:")) return undefined;
  loadImdbCache();
  return imdbCache.has(norm) ? (imdbCache.get(norm) ?? null) : undefined;
}

export function subscribeTmdbImdb(metaId: string, fn: () => void): () => void {
  const norm = normalizeTmdbLookupId(metaId) ?? metaId;
  let set = imdbSubs.get(norm);
  if (!set) {
    set = new Set();
    imdbSubs.set(norm, set);
  }
  set.add(fn);
  return () => {
    const s = imdbSubs.get(norm);
    if (!s) return;
    s.delete(fn);
    if (s.size === 0) imdbSubs.delete(norm);
  };
}

export function useTmdbImdbId(
  metaId?: string,
  type?: "movie" | "series",
): string | null | undefined {
  const norm = normalizeTmdbLookupId(metaId, type);
  const [v, setV] = useState<string | null | undefined>(() => tmdbImdbCached(norm, type));
  useEffect(() => {
    setV(tmdbImdbCached(norm, type));
    if (!norm || norm.startsWith("tt") || !/^tmdb:(movie|tv):\d+$/.test(norm)) return;
    return subscribeTmdbImdb(norm, () => setV(tmdbImdbCached(norm, type)));
  }, [norm, type]);
  return v;
}

export async function tmdbImdbId(
  key: string,
  metaId: string,
  type?: "movie" | "series",
): Promise<string | null> {
  const norm = normalizeTmdbLookupId(metaId, type) ?? metaId;
  if (norm.startsWith("tt")) return norm;
  if (!key) return null;
  const match = norm.match(/^tmdb:(movie|tv):(\d+)$/);
  if (!match) return null;
  const [, kind, id] = match;
  loadImdbCache();
  if (imdbCache.has(norm)) return imdbCache.get(norm) ?? null;
  if (inflightImdb.has(norm)) return inflightImdb.get(norm)!;
  const p = (async () => {
    const data = await get<{ imdb_id?: string | null }>(key, `${kind}/${id}/external_ids`);
    // Do not cache transient network/HTTP errors (`data == null`) as permanent misses.
    if (!data) return null;
    const imdb = data.imdb_id && data.imdb_id.startsWith("tt") ? data.imdb_id : null;
    lruSet(imdbCache, norm, imdb, IMDB_CACHE_MAX);
    persistImdbSoon();
    notifyImdb(norm);
    return imdb;
  })().finally(() => inflightImdb.delete(norm));
  inflightImdb.set(norm, p);
  return p;
}

const TMDB_CACHE_MAX = 3000;
const TMDB_CACHE_KEY = "harbor.imdb.tmdb.v1";
const tmdbCache = new Map<string, string | null>();
const inflightTmdb = new Map<string, Promise<string | null>>();
const tmdbSubs = new Map<string, Set<() => void>>();
let tmdbLoaded = false;
let tmdbSaveTimer: number | null = null;

function loadTmdbCache() {
  if (tmdbLoaded) return;
  tmdbLoaded = true;
  try {
    const raw = localStorage.getItem(TMDB_CACHE_KEY);
    if (raw) {
      const obj = JSON.parse(raw) as Record<string, string | null>;
      for (const [k, v] of Object.entries(obj)) tmdbCache.set(k, v);
    }
  } catch {
    /* ignore */
  }
}

function persistTmdbSoon() {
  if (tmdbSaveTimer) clearTimeout(tmdbSaveTimer);
  tmdbSaveTimer = window.setTimeout(() => {
    try {
      localStorage.setItem(TMDB_CACHE_KEY, JSON.stringify(Object.fromEntries(tmdbCache)));
    } catch {
      /* ignore */
    }
  }, 5000);
}

function notifyTmdb(imdbId: string) {
  tmdbSubs.get(imdbId)?.forEach((fn) => fn());
}

export function tmdbFromImdbCached(imdbId?: string): string | null | undefined {
  if (!imdbId || !imdbId.startsWith("tt")) return undefined;
  loadTmdbCache();
  return tmdbCache.has(imdbId) ? (tmdbCache.get(imdbId) ?? null) : undefined;
}

export function subscribeImdbTmdb(imdbId: string, fn: () => void): () => void {
  let set = tmdbSubs.get(imdbId);
  if (!set) {
    set = new Set();
    tmdbSubs.set(imdbId, set);
  }
  set.add(fn);
  return () => {
    const s = tmdbSubs.get(imdbId);
    if (!s) return;
    s.delete(fn);
    if (s.size === 0) tmdbSubs.delete(imdbId);
  };
}

export function useTmdbIdFromImdb(imdbId?: string): string | null | undefined {
  const [v, setV] = useState<string | null | undefined>(() => tmdbFromImdbCached(imdbId));
  useEffect(() => {
    setV(tmdbFromImdbCached(imdbId));
    if (!imdbId || !imdbId.startsWith("tt")) return;
    return subscribeImdbTmdb(imdbId, () => setV(tmdbFromImdbCached(imdbId)));
  }, [imdbId]);
  return v;
}

export async function tmdbIdFromImdb(
  key: string,
  imdbId: string,
  type?: "movie" | "series",
): Promise<string | null> {
  if (!imdbId.startsWith("tt") || !key) return null;
  loadTmdbCache();
  if (tmdbCache.has(imdbId)) return tmdbCache.get(imdbId) ?? null;
  if (inflightTmdb.has(imdbId)) return inflightTmdb.get(imdbId)!;
  const p = (async () => {
    const data = await get<{
      movie_results?: { id: number }[];
      tv_results?: { id: number }[];
    }>(key, `find/${imdbId}`, { external_source: "imdb_id" });
    // Do not cache transient network/HTTP errors (`data == null`) as permanent misses.
    if (!data) return null;
    const movie = data.movie_results?.[0]?.id;
    const tv = data.tv_results?.[0]?.id;
    let resolved: string | null = null;
    if (type === "series" && tv) resolved = `tmdb:tv:${tv}`;
    else if (type === "movie" && movie) resolved = `tmdb:movie:${movie}`;
    else if (tv && !movie) resolved = `tmdb:tv:${tv}`;
    else if (movie) resolved = `tmdb:movie:${movie}`;
    else if (tv) resolved = `tmdb:tv:${tv}`;
    lruSet(tmdbCache, imdbId, resolved, TMDB_CACHE_MAX);
    persistTmdbSoon();
    notifyTmdb(imdbId);
    return resolved;
  })().finally(() => inflightTmdb.delete(imdbId));
  inflightTmdb.set(imdbId, p);
  return p;
}

export type TvdbResolution = { tmdbId: string; imdbId: string | null };

const TVDB_CACHE_MAX = 1500;
const TVDB_CACHE_KEY = "harbor.tvdb.resolve.v1";
const tvdbCache = new Map<string, TvdbResolution | null>();
const inflightTvdb = new Map<string, Promise<TvdbResolution | null>>();
const tvdbSubs = new Map<string, Set<() => void>>();
let tvdbLoaded = false;
let tvdbSaveTimer: number | null = null;

function normalizeTvdbLookupId(metaId?: string, type?: "movie" | "series"): string | undefined {
  if (!metaId) return undefined;
  const typed = metaId.match(/^tvdb:(movie|tv|series):(\d+)$/i);
  if (typed) {
    const kind = typed[1].toLowerCase() === "movie" ? "movie" : "series";
    return `tvdb:${kind}:${typed[2]}`;
  }
  const bare = metaId.match(/^tvdb:(\d+)$/i);
  if (bare) {
    return `tvdb:${type === "movie" ? "movie" : "series"}:${bare[1]}`;
  }
  return undefined;
}

function loadTvdbCache() {
  if (tvdbLoaded) return;
  tvdbLoaded = true;
  try {
    const raw = localStorage.getItem(TVDB_CACHE_KEY);
    if (raw) {
      const obj = JSON.parse(raw) as Record<string, TvdbResolution | null>;
      for (const [k, v] of Object.entries(obj)) tvdbCache.set(k, v);
    }
  } catch {
    /* ignore */
  }
}

function persistTvdbSoon() {
  if (tvdbSaveTimer) clearTimeout(tvdbSaveTimer);
  tvdbSaveTimer = window.setTimeout(() => {
    try {
      localStorage.setItem(TVDB_CACHE_KEY, JSON.stringify(Object.fromEntries(tvdbCache)));
    } catch {
      /* ignore */
    }
  }, 5000);
}

function notifyTvdb(key: string) {
  tvdbSubs.get(key)?.forEach((fn) => fn());
}

export function tvdbResolvedCached(
  metaId?: string,
  type?: "movie" | "series",
): TvdbResolution | null | undefined {
  const norm = normalizeTvdbLookupId(metaId, type);
  if (!norm) return undefined;
  loadTvdbCache();
  return tvdbCache.has(norm) ? (tvdbCache.get(norm) ?? null) : undefined;
}

export function subscribeTvdbResolve(metaId: string, fn: () => void): () => void {
  const norm = normalizeTvdbLookupId(metaId) ?? metaId;
  let set = tvdbSubs.get(norm);
  if (!set) {
    set = new Set();
    tvdbSubs.set(norm, set);
  }
  set.add(fn);
  return () => {
    const s = tvdbSubs.get(norm);
    if (!s) return;
    s.delete(fn);
    if (s.size === 0) tvdbSubs.delete(norm);
  };
}

export function useTvdbResolved(
  metaId?: string,
  type?: "movie" | "series",
): TvdbResolution | null | undefined {
  const norm = normalizeTvdbLookupId(metaId, type);
  const [v, setV] = useState<TvdbResolution | null | undefined>(() =>
    tvdbResolvedCached(norm, type),
  );
  useEffect(() => {
    setV(tvdbResolvedCached(norm, type));
    if (!norm) return;
    return subscribeTvdbResolve(norm, () => setV(tvdbResolvedCached(norm, type)));
  }, [norm, type]);
  return v;
}

export async function tmdbResolveTvdb(
  key: string,
  metaId: string,
  type?: "movie" | "series",
): Promise<TvdbResolution | null> {
  if (!key) return null;
  const norm = normalizeTvdbLookupId(metaId, type);
  if (!norm) return null;
  const match = norm.match(/^tvdb:(movie|series):(\d+)$/);
  if (!match) return null;
  const [, kind, tvdbNum] = match;
  loadTvdbCache();
  if (tvdbCache.has(norm)) return tvdbCache.get(norm) ?? null;
  if (inflightTvdb.has(norm)) return inflightTvdb.get(norm)!;
  const p = (async () => {
    const data = await get<{
      movie_results?: { id: number }[];
      tv_results?: { id: number }[];
    }>(key, `find/${tvdbNum}`, { external_source: "tvdb_id" });
    // Do not cache transient network/HTTP errors (`data == null`) as permanent misses.
    if (!data) return null;
    const movie = data.movie_results?.[0]?.id;
    const tv = data.tv_results?.[0]?.id;
    let tmdbId: string | null = null;
    if (kind === "movie" && movie) tmdbId = `tmdb:movie:${movie}`;
    else if (kind === "series" && tv) tmdbId = `tmdb:tv:${tv}`;

    let resolved: TvdbResolution | null = null;
    let imdbTransientMiss = false;
    if (tmdbId) {
      const imdbId = await tmdbImdbId(key, tmdbId).catch(() => null);
      resolved = { tmdbId, imdbId };
      if (
        imdbId == null &&
        tmdbImdbCached(tmdbId, kind === "movie" ? "movie" : "series") === undefined
      ) {
        imdbTransientMiss = true;
      }
    }
    if (!imdbTransientMiss) {
      lruSet(tvdbCache, norm, resolved, TVDB_CACHE_MAX);
      persistTvdbSoon();
      notifyTvdb(norm);
    }
    return resolved;
  })().finally(() => inflightTvdb.delete(norm));
  inflightTvdb.set(norm, p);
  return p;
}

export function readCachedIdBridge(): Map<
  string,
  { imdbId?: string; tmdbId?: string; tvdbId?: string }
> {
  loadImdbCache();
  loadTmdbCache();
  loadTvdbCache();
  const out = new Map<string, { imdbId?: string; tmdbId?: string; tvdbId?: string }>();
  const mergeRecord = (
    key: string,
    patch: { imdbId?: string; tmdbId?: string; tvdbId?: string },
  ) => {
    const prev = out.get(key);
    out.set(key, {
      imdbId: prev?.imdbId ?? patch.imdbId,
      tmdbId: prev?.tmdbId ?? patch.tmdbId,
      tvdbId: prev?.tvdbId ?? patch.tvdbId,
    });
  };
  for (const [tmdbId, imdbId] of imdbCache) {
    if (!imdbId) continue;
    mergeRecord(tmdbId, { tmdbId, imdbId });
    mergeRecord(imdbId, { tmdbId, imdbId });
  }
  for (const [imdbId, tmdbId] of tmdbCache) {
    if (!tmdbId) continue;
    mergeRecord(imdbId, { imdbId, tmdbId });
    mergeRecord(tmdbId, { imdbId, tmdbId });
  }
  for (const [tvdbId, res] of tvdbCache) {
    if (!res) continue;
    const patch = {
      tvdbId,
      tmdbId: res.tmdbId,
      imdbId: res.imdbId ?? undefined,
    };
    mergeRecord(tvdbId, patch);
    mergeRecord(res.tmdbId, patch);
    if (res.imdbId) mergeRecord(res.imdbId, patch);
  }
  return out;
}
