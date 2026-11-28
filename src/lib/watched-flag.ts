import { useSyncExternalStore } from "react";
import { normalizeMediaId } from "./library-id";
import { localCwEntry, subscribeLocalCw } from "./local-cw";
import { hasManualWatchedEpisodes, subscribeManualWatched } from "./manual-watched";
import { isMovieWatchedLocal, subscribeMovieWatched } from "./movie-watched";
import {
  getSimklSeriesBadge,
  getSimklSeriesStatus,
  isSimklMovieCompleted,
  subscribeSimklCache,
} from "./simkl/activities/store";
import { persistCritical } from "./storage-recovery";

export type MetaWatchBadge =
  | { kind: "none" }
  | { kind: "completed" }
  | { kind: "caught_up" }
  | { kind: "watching"; remaining: number | null };

const NONE_BADGE: MetaWatchBadge = { kind: "none" };
const COMPLETED_BADGE: MetaWatchBadge = { kind: "completed" };
const CAUGHT_UP_BADGE: MetaWatchBadge = { kind: "caught_up" };
const WATCHING_UNKNOWN_BADGE: MetaWatchBadge = { kind: "watching", remaining: null };
const WATCHING_COUNT_BADGES = new Map<number, MetaWatchBadge>();

function watchingBadge(remaining: number | null): MetaWatchBadge {
  if (remaining == null || !Number.isFinite(remaining) || remaining < 1) {
    return WATCHING_UNKNOWN_BADGE;
  }
  const n = Math.floor(remaining);
  let cached = WATCHING_COUNT_BADGES.get(n);
  if (!cached) {
    cached = { kind: "watching", remaining: n };
    WATCHING_COUNT_BADGES.set(n, cached);
  }
  return cached;
}

const KEY_PREFIX = "harbor.watchedFlag.v1.";
const LEGACY_KEY = "harbor.watchedFlag.v1";
const PROFILES_KEY = "harbor.profiles.v1";

const subs = new Set<() => void>();
let version = 0;
let cache: Set<string> | null = null;

function activeProfileId(): string {
  try {
    const raw = localStorage.getItem(PROFILES_KEY);
    if (!raw) return "";
    const s = JSON.parse(raw) as {
      activeId?: string;
      profiles?: Array<{ id?: string; isPrimary?: boolean; shareStremioWith?: string | null }>;
    };
    const profiles = Array.isArray(s.profiles) ? s.profiles : [];
    const active = profiles.find((p) => p.id === s.activeId) ?? null;
    const own = active?.id ?? profiles.find((p) => p?.isPrimary)?.id ?? "";
    if (!own) return "";
    if (active && typeof active.shareStremioWith === "string" && active.shareStremioWith) {
      const shared = profiles.find((p) => p.id === active.shareStremioWith);
      if (shared?.id) return shared.id;
    }
    return own;
  } catch {
    return "";
  }
}

function primaryProfileId(): string {
  try {
    const raw = localStorage.getItem(PROFILES_KEY);
    const s = raw
      ? (JSON.parse(raw) as { profiles?: Array<{ id?: string; isPrimary?: boolean }> })
      : null;
    const primary = s?.profiles?.find((p) => p?.isPrimary);
    return (primary && typeof primary.id === "string" && primary.id) || activeProfileId();
  } catch {
    return activeProfileId();
  }
}

function storeKey(): string {
  const id = activeProfileId();
  return id ? KEY_PREFIX + id : LEGACY_KEY;
}

function migrateLegacy(): void {
  try {
    const legacy = localStorage.getItem(LEGACY_KEY);
    if (!legacy) return;
    const pid = primaryProfileId();
    if (!pid) return;
    const perKey = KEY_PREFIX + pid;
    if (!localStorage.getItem(perKey)) localStorage.setItem(perKey, legacy);
    localStorage.removeItem(LEGACY_KEY);
  } catch {
    /* noop */
  }
}

function load(): Set<string> {
  if (cache) return cache;
  migrateLegacy();
  try {
    const arr = JSON.parse(localStorage.getItem(storeKey()) ?? "[]");
    cache = new Set(
      Array.isArray(arr) ? arr.filter((x): x is string => typeof x === "string") : [],
    );
  } catch {
    cache = new Set();
  }
  return cache;
}

function persist(next: Set<string>): void {
  cache = next;
  version += 1;
  persistCritical(storeKey(), JSON.stringify([...next]));
  for (const fn of subs) fn();
}

export function isWatchedFlagged(metaId: string): boolean {
  return load().has(metaId);
}

export function watchedFlagIds(): Set<string> {
  return load();
}

export function setWatchedFlag(metaId: string, watched: boolean): void {
  const cur = load();
  if (cur.has(metaId) === watched) return;
  const next = new Set(cur);
  if (watched) next.add(metaId);
  else next.delete(metaId);
  persist(next);
}

const NOOP_SUBSCRIBE = () => () => {};

export function subscribeWatchedFlag(fn: () => void): () => void {
  subs.add(fn);
  return () => {
    subs.delete(fn);
  };
}

function subscribe(fn: () => void): () => void {
  subs.add(fn);
  const offMovie = subscribeMovieWatched(fn);
  const offSimkl = subscribeSimklCache(fn);
  const offCw = subscribeLocalCw(fn);
  const offManual = subscribeManualWatched(fn);
  return () => {
    subs.delete(fn);
    offMovie();
    offSimkl();
    offCw();
    offManual();
  };
}

export function getMetaWatchBadge(
  metaId: string | undefined,
  type: string | undefined,
  altId?: string | null,
): MetaWatchBadge {
  if (!metaId) return NONE_BADGE;
  const normalized = normalizeMediaId(metaId, type);
  const normAlt = normalized && normalized !== metaId ? normalized : null;
  const checkIds = [metaId, ...(normAlt ? [normAlt] : []), ...(altId ? [altId] : [])];
  const flagged = checkIds.some((id) => load().has(id));
  if (type === "movie") {
    if (flagged) return COMPLETED_BADGE;
    if (checkIds.some((id) => isMovieWatchedLocal(id))) return COMPLETED_BADGE;
    if (
      isSimklMovieCompleted(metaId, altId) ||
      (normAlt != null && isSimklMovieCompleted(normAlt, altId))
    ) {
      return COMPLETED_BADGE;
    }
    return NONE_BADGE;
  }

  if (type && type !== "series" && type !== "anime") {
    return NONE_BADGE;
  }

  // Authoritative Simkl 3-state progress overrides stale local watchedFlag on series/anime.
  const simkl =
    getSimklSeriesBadge(metaId, altId) ?? (normAlt ? getSimklSeriesBadge(normAlt, altId) : null);
  if (simkl) {
    if (simkl.kind === "completed") return COMPLETED_BADGE;
    if (simkl.kind === "caught_up") return CAUGHT_UP_BADGE;
    return watchingBadge(simkl.remaining);
  }
  // Anime movies can appear with meta.type === "series" in Kitsu/addon catalogs.
  if (
    isSimklMovieCompleted(metaId, altId) ||
    (normAlt != null && isSimklMovieCompleted(normAlt, altId)) ||
    checkIds.some((id) => isMovieWatchedLocal(id))
  ) {
    return COMPLETED_BADGE;
  }
  const simklStatus =
    getSimklSeriesStatus?.(metaId, altId) ??
    (normAlt ? getSimklSeriesStatus?.(normAlt, altId) : null);
  if (simklStatus === "dropped" || simklStatus === "hold" || simklStatus === "plantowatch") {
    return NONE_BADGE;
  }
  if (flagged) return COMPLETED_BADGE;

  // Fallback for local/Stremio series without a Simkl status: mark as watching when
  // either an active local resume or locally tracked watched episodes exist.
  for (const id of checkIds) {
    const cw = localCwEntry(id);
    if (cw && cw.type === "series") return WATCHING_UNKNOWN_BADGE;
    if (hasManualWatchedEpisodes(id)) return WATCHING_UNKNOWN_BADGE;
  }
  return NONE_BADGE;
}

export function useMetaWatchBadge(
  metaId: string | undefined,
  type: string | undefined,
  altId?: string | null,
): MetaWatchBadge {
  return useSyncExternalStore(
    metaId ? subscribe : NOOP_SUBSCRIBE,
    () => getMetaWatchBadge(metaId, type, altId),
    () => NONE_BADGE,
  );
}

export function useMetaWatched(
  metaId: string | undefined,
  type: string | undefined,
  altId?: string | null,
): boolean {
  return useMetaWatchBadge(metaId, type, altId).kind === "completed";
}

if (typeof window !== "undefined") {
  let lastProfile = activeProfileId();
  const onProfileChange = () => {
    const p = activeProfileId();
    if (p === lastProfile) return;
    lastProfile = p;
    cache = null;
    version += 1;
    for (const fn of subs) fn();
  };
  window.addEventListener("harbor:active-profile-changed", onProfileChange);
  window.addEventListener("harbor:profiles-updated", onProfileChange);
}
