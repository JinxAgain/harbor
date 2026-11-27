import { activeProfileId } from "@/lib/active-profile-id";
import { fetchWatchedKeySet } from "@/lib/trakt/history";
import {
  isAuthenticated as traktConnected,
  subscribeSession as subscribeTraktSession,
} from "@/lib/trakt/session";
import {
  getLocalCache,
  getSimklAllWatchedIds,
  getSimklCacheVersion,
  getSimklCompletedIds,
  hydrateLocalCache,
  subscribeSimklCache,
  syncWatchlistCache,
} from "@/lib/simkl/activities";
import { isAuthenticated as simklConnected } from "@/lib/simkl/session";

const LEGACY_STORAGE_KEY = "harbor.feed.external-watched.v1";
const LEGACY_STORAGE_KEY_V2 = "harbor.feed.external-watched.v2";
const STORAGE_KEY_PREFIX = "harbor.feed.external-watched.v2.";

function storageKey(profile = activeProfileId()): string {
  return `${STORAGE_KEY_PREFIX}${profile}`;
}

let cache: Set<string> | null = null;
let cacheProfile: string | null = null;
let mergedCache: {
  profile: string;
  version: number;
  traktCount: number;
  simklConnected: boolean;
  set: Set<string>;
} | null = null;
let completedCache: {
  profile: string;
  version: number;
  traktCount: number;
  simklConnected: boolean;
  set: Set<string>;
} | null = null;
let inflight: Promise<void> | null = null;
const listeners = new Set<() => void>();

function load(): Set<string> {
  const profile = activeProfileId();
  if (cache && cacheProfile === profile) return cache;
  cacheProfile = profile;
  if (!traktConnected()) {
    cache = new Set<string>();
    return cache;
  }
  try {
    localStorage.removeItem(LEGACY_STORAGE_KEY);
    localStorage.removeItem(LEGACY_STORAGE_KEY_V2);
    const raw = localStorage.getItem(storageKey(profile));
    cache = new Set<string>(raw ? (JSON.parse(raw) as string[]) : []);
  } catch {
    cache = new Set<string>();
  }
  return cache;
}

export function externalWatchedIds(): Set<string> {
  const profile = activeProfileId();
  const base = load();
  const connected = simklConnected();
  const simklVer = getSimklCacheVersion();
  if (
    mergedCache &&
    mergedCache.profile === profile &&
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
    profile,
    version: simklVer,
    traktCount: base.size,
    simklConnected: connected,
    set: combined,
  };
  return combined;
}

export function externalCompletedIds(): Set<string> {
  const profile = activeProfileId();
  const base = load();
  const connected = simklConnected();
  const simklVer = getSimklCacheVersion();
  if (
    completedCache &&
    completedCache.profile === profile &&
    completedCache.version === simklVer &&
    completedCache.traktCount === base.size &&
    completedCache.simklConnected === connected
  ) {
    return completedCache.set;
  }
  const combined = new Set<string>(base);
  if (connected) {
    for (const id of getSimklCompletedIds(getLocalCache())) {
      combined.add(id);
    }
  }
  completedCache = {
    profile,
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
  completedCache = null;
  listeners.forEach((l) => l());
});

subscribeTraktSession(() => {
  if (!traktConnected()) {
    cache = new Set<string>();
    cacheProfile = activeProfileId();
    try {
      localStorage.removeItem(storageKey(cacheProfile));
    } catch {}
  } else {
    cache = null;
  }
  mergedCache = null;
  completedCache = null;
  listeners.forEach((l) => l());
});

if (typeof window !== "undefined") {
  window.addEventListener("harbor:active-profile-changed", () => {
    cache = null;
    cacheProfile = null;
    mergedCache = null;
    completedCache = null;
    listeners.forEach((l) => l());
  });
}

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
  const ownerProfile = activeProfileId();
  inflight = (async () => {
    let traktOk = false;
    const isTrakt = traktConnected();
    const [traktKeys] = await Promise.all([
      isTrakt
        ? fetchWatchedKeySet()
            .then((keys) => {
              traktOk = true;
              return keys;
            })
            .catch(() => new Set<string>())
        : Promise.resolve(new Set<string>()),
      simklConnected()
        ? hydrateLocalCache()
            .then(() => syncWatchlistCache())
            .catch(() => null)
        : Promise.resolve(null),
    ]);
    if (activeProfileId() !== ownerProfile) return;
    const out = !traktConnected()
      ? new Set<string>()
      : traktOk
        ? new Set<string>()
        : new Set<string>(load());
    fromTrakt(out, traktKeys);
    cache = out;
    cacheProfile = ownerProfile;
    mergedCache = null;
    completedCache = null;
    try {
      localStorage.removeItem(LEGACY_STORAGE_KEY);
      localStorage.removeItem(LEGACY_STORAGE_KEY_V2);
      if (traktConnected()) {
        localStorage.setItem(storageKey(ownerProfile), JSON.stringify([...out]));
      } else {
        localStorage.removeItem(storageKey(ownerProfile));
      }
    } catch {}
    listeners.forEach((l) => l());
  })().finally(() => {
    inflight = null;
  });
  return inflight;
}
