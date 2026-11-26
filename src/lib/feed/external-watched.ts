import { fetchWatchedKeySet } from "@/lib/trakt/history";
import {
  getLocalCache,
  getSimklAllWatchedIds,
  getSimklCacheVersion,
  hydrateLocalCache,
  subscribeSimklCache,
  syncWatchlistCache,
} from "@/lib/simkl/activities";
import { isAuthenticated as simklConnected } from "@/lib/simkl/session";

const LEGACY_STORAGE_KEY = "harbor.feed.external-watched.v1";
const STORAGE_KEY = "harbor.feed.external-watched.v2";

let cache: Set<string> | null = null;
let mergedCache: {
  version: number;
  traktCount: number;
  simklConnected: boolean;
  set: Set<string>;
} | null = null;
let inflight: Promise<void> | null = null;
const listeners = new Set<() => void>();

function load(): Set<string> {
  if (cache) return cache;
  try {
    localStorage.removeItem(LEGACY_STORAGE_KEY);
    const raw = localStorage.getItem(STORAGE_KEY);
    cache = new Set<string>(raw ? (JSON.parse(raw) as string[]) : []);
  } catch {
    cache = new Set<string>();
  }
  return cache;
}

export function externalWatchedIds(): Set<string> {
  const base = load();
  const connected = simklConnected();
  const simklVer = getSimklCacheVersion();
  if (
    mergedCache &&
    mergedCache.version === simklVer &&
    mergedCache.traktCount === base.size &&
    mergedCache.simklConnected === connected
  ) {
    return mergedCache.set;
  }
  const combined = new Set<string>(base);
  if (connected) {
    for (const id of getSimklAllWatchedIds(getLocalCache())) {
      combined.add(id);
    }
  }
  mergedCache = {
    version: simklVer,
    traktCount: base.size,
    simklConnected: connected,
    set: combined,
  };
  return combined;
}

export function subscribeExternalWatched(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

subscribeSimklCache(() => {
  mergedCache = null;
  listeners.forEach((l) => l());
});

function addImdb(out: Set<string>, id?: string | null) {
  if (id && id.startsWith("tt")) out.add(id);
}
function addMovie(out: Set<string>, id?: number | string | null) {
  if (id != null && id !== "") out.add(`tmdb:movie:${id}`);
}
function addTv(out: Set<string>, id?: number | string | null) {
  if (id != null && id !== "") out.add(`tmdb:tv:${id}`);
}

function fromTrakt(out: Set<string>, keys: Set<string>) {
  for (const key of keys) {
    const parts = key.split(":");
    const movie = parts.length === 2;
    if (parts[0] === "imdb") addImdb(out, parts[1]);
    else if (parts[0] === "tmdb") (movie ? addMovie : addTv)(out, parts[1]);
  }
}

export async function prewarmExternalWatched(): Promise<void> {
  if (inflight) return inflight;
  inflight = (async () => {
    let traktOk = false;
    const [traktKeys] = await Promise.all([
      fetchWatchedKeySet()
        .then((keys) => {
          traktOk = true;
          return keys;
        })
        .catch(() => new Set<string>()),
      simklConnected()
        ? hydrateLocalCache()
            .then(() => syncWatchlistCache())
            .catch(() => null)
        : Promise.resolve(null),
    ]);
    const out = traktOk ? new Set<string>() : new Set<string>(load());
    fromTrakt(out, traktKeys);
    cache = out;
    mergedCache = null;
    try {
      localStorage.removeItem(LEGACY_STORAGE_KEY);
      localStorage.setItem(STORAGE_KEY, JSON.stringify([...out]));
    } catch {}
    listeners.forEach((l) => l());
  })().finally(() => {
    inflight = null;
  });
  return inflight;
}
