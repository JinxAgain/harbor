import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { fetchEpisodeList, nextUnwatchedAfter } from "@/lib/series-episodes";
import type { Meta } from "@/lib/cinemeta";
import type { PlayEpisode } from "@/lib/view";
import { getEpisodeProgress } from "@/lib/episode-progress";
import { getLocalCache, subscribeSimklCache } from "@/lib/simkl/activities";
import {
  buildSimklProgressFromCache,
  loadSimklProgress,
  simklWatchedForId,
  statusForId,
  type SimklProgress,
  type WatchlistStatus,
} from "@/lib/simkl/list-status";
import { getSession as getSimklSession, subscribeSession } from "@/lib/simkl/session";
import { manualWatchedState } from "@/lib/manual-watched";
import {
  episodeFromVideoId,
  isAnimeCwItem,
  isCwMember,
  libraryMetaType,
  type LibraryItem,
} from "@/lib/stremio";
import { isEpisodeHidden } from "@/lib/hidden-episodes";
import { isNextAired, resurfaceCandidates, type AnimeMode } from "@/lib/cw-resurface";
import { lastPlayedEpisode, readResumeEntry } from "@/lib/resume";
import { getViewedSeason } from "@/lib/season-view-pref";
import { getAnimeCwId } from "@/lib/anime-cw-ids";
import {
  preferredMixedSeason,
  providerAliasCoords,
  resolveEffectiveEpisode,
} from "@/lib/cw-anime-episode";
import { isSplitFranchiseKitsu } from "@/lib/providers/anime-franchise-root";
import { parseKitsuId } from "@/lib/providers/kitsu";
import { franchiseDedupKey } from "@/lib/providers/jikan";
import { useSettings } from "@/lib/settings";
import { isCwDismissed, useCwDismissVersion } from "@/lib/cw-dismiss";
import { anyProfileSharesStremioWith, useProfiles } from "@/lib/profiles";
import { listLocalCw } from "@/lib/local-cw";
import { localToLibraryItem } from "@/lib/continue-watching";
import { DEFAULT_WATCHED_THRESHOLD_PCT, isPlaybackFinished } from "@/lib/player/playback-finished";
const ANIME_ID = /^(kitsu|mal|anilist|anidb):/;
const ADVANCE_CACHE_KEY = "harbor.cw-advance-cache.v1";
const ADVANCE_CACHE_TTL_MS = 7 * 864e5;
const ADVANCE_CACHE_MAX = 200;

type CachedAdvanceOutcome =
  | { kind: "advanced"; sig: string; season: number; episode: number; video_id: string; at: number }
  | { kind: "waiting"; sig: string; nextAirDate: string; at: number }
  | { kind: "removed"; sig: string; at: number };

type AdvanceCacheStore = Record<string, Record<string, CachedAdvanceOutcome>>;

let advanceCacheRaw: string | null | undefined;
let advanceCacheMemo: AdvanceCacheStore = {};

function readAdvanceCache(): AdvanceCacheStore {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(ADVANCE_CACHE_KEY);
    if (raw === advanceCacheRaw) return advanceCacheMemo;
    advanceCacheRaw = raw;
    if (!raw) {
      advanceCacheMemo = {};
      return advanceCacheMemo;
    }
    const parsed = JSON.parse(raw) as unknown;
    advanceCacheMemo =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as AdvanceCacheStore)
        : {};
    return advanceCacheMemo;
  } catch {
    advanceCacheRaw = undefined;
    advanceCacheMemo = {};
    return {};
  }
}

function writeAdvanceCache(store: AdvanceCacheStore): void {
  if (typeof localStorage === "undefined") return;
  try {
    const now = Date.now();
    const flat: Array<{ scope: string; id: string; entry: CachedAdvanceOutcome }> = [];
    for (const [scope, map] of Object.entries(store)) {
      if (!map || typeof map !== "object") continue;
      for (const [id, entry] of Object.entries(map)) {
        if (!entry || typeof entry.at !== "number") continue;
        if (now - entry.at > ADVANCE_CACHE_TTL_MS) continue;
        flat.push({ scope, id, entry });
      }
    }
    flat.sort((a, b) => b.entry.at - a.entry.at);
    const trimmed: AdvanceCacheStore = {};
    for (const row of flat.slice(0, ADVANCE_CACHE_MAX)) {
      let bucket = trimmed[row.scope];
      if (!bucket) {
        bucket = {};
        trimmed[row.scope] = bucket;
      }
      bucket[row.id] = row.entry;
    }
    const serialized = JSON.stringify(trimmed);
    localStorage.setItem(ADVANCE_CACHE_KEY, serialized);
    advanceCacheRaw = serialized;
    advanceCacheMemo = trimmed;
  } catch {
    /* ignore */
  }
}

function shortHash(value: string): string {
  let h = 5381;
  for (let i = 0; i < value.length; i++) {
    h = ((h << 5) + h + value.charCodeAt(i)) >>> 0;
  }
  return h.toString(36);
}

function simklScopeTag(session: { username?: string | null; accessToken?: string } | null): string {
  if (!session) return "0";
  if (session.username) return `u:${session.username}`;
  if (session.accessToken) return `h:${shortHash(session.accessToken)}`;
  return "1";
}

function itemAdvanceSig(i: LibraryItem): string {
  const cur = currentEpisode(i);
  if (!cur) return "";
  const manual =
    typeof manualWatchedState === "function"
      ? (manualWatchedState(i._id, cur.season, cur.episode) ?? "")
      : "";
  return `${cur.season}:${cur.episode}:${i.state?.timeOffset ?? 0}:${i.state?.duration ?? 0}:${i.state?.flaggedWatched ?? 0}:${i.state?.lastWatched ?? ""}:${manual}`;
}

function applyCachedOutcomeForItem(
  i: LibraryItem,
  sig: string,
  bucket: Record<string, CachedAdvanceOutcome> | undefined,
  episodeHiding: boolean,
  now: number,
): LibraryItem | null {
  const entry = bucket?.[i._id];
  if (entry && sig && entry.sig === sig && now - entry.at <= ADVANCE_CACHE_TTL_MS) {
    if (entry.kind === "removed") return null;
    if (entry.kind === "advanced" && i.state) {
      const targetSkipped =
        (typeof manualWatchedState === "function" &&
          manualWatchedState(i._id, entry.season, entry.episode) === true) ||
        (episodeHiding &&
          typeof isEpisodeHidden === "function" &&
          isEpisodeHidden(i._id, entry.season, entry.episode));
      if (!targetSkipped) {
        const adv: LibraryItem = {
          ...i,
          state: {
            ...i.state,
            season: entry.season,
            episode: entry.episode,
            video_id: entry.video_id,
            timeOffset: 0,
            flaggedWatched: 0,
          },
          upNext: true,
        };
        return isCwDismissed(adv) ? null : adv;
      }
    }
    if (entry.kind === "waiting") {
      const airMs = Date.parse(entry.nextAirDate);
      if (Number.isFinite(airMs) && airMs > now) {
        const wait = {
          ...i,
          waitingForAir: true as const,
          nextAirDate: entry.nextAirDate,
        } as LibraryItem;
        return isCwDismissed(wait) ? null : wait;
      }
    }
  }
  return isCwDismissed(i) ? null : i;
}

function applyStartupAdvanceCache(
  items: LibraryItem[],
  scope: string,
  episodeHiding: boolean,
): LibraryItem[] {
  const bucket = readAdvanceCache()[scope];
  if (!bucket) return items.filter((i) => !isCwDismissed(i));
  const now = Date.now();
  const out: LibraryItem[] = [];
  for (const i of items) {
    const resolved = applyCachedOutcomeForItem(i, itemAdvanceSig(i), bucket, episodeHiding, now);
    if (resolved) out.push(resolved);
  }
  return out;
}

const EMPTY_TRAKT_WATCHED: Set<string> = new Set();
const EMPTY_SIMKL_WATCHED: Map<string, Set<string>> = new Map();
const EMPTY_ANILIST_WATCHED: Map<string, Set<string>> = new Map();
const EMPTY_SIMKL_STATUS: Map<string, WatchlistStatus> = new Map();

function isFinishedSeries(
  i: LibraryItem,
  thresholdPct: number = DEFAULT_WATCHED_THRESHOLD_PCT,
): boolean {
  if (i.type !== "series" || !i.state) return false;
  const dur = i.state.duration ?? 0;
  const off = i.state.timeOffset ?? 0;
  const finished = dur > 0 && isPlaybackFinished(off / 1000, dur / 1000, thresholdPct, []);
  if ((i.state.flaggedWatched ?? 0) > 0) return dur <= 0 || off <= 0 || finished;
  return finished;
}

function currentEpisode(i: LibraryItem): { season: number; episode: number } | null {
  const season = i.state?.season;
  const episode = i.state?.episode;
  if (season && episode) return { season, episode };
  const videoId = i.state?.video_id ?? "";
  if (ANIME_ID.test(i._id) && videoId.split(":").length === 3) {
    const number = Number(videoId.split(":")[2]);
    return Number.isInteger(number) && number > 0 ? { season: 1, episode: number } : null;
  }
  return episodeFromVideoId(i.state?.video_id ?? "");
}

function scopedSplitItem(id: string): boolean {
  return isSplitFranchiseKitsu(parseKitsuId(id) ?? parseKitsuId(getAnimeCwId(id) ?? ""));
}

export function shouldDropFinished(
  list: PlayEpisode[],
  fetchOk: boolean,
  state: { duration?: number; timeOffset?: number } | undefined,
  animeMode: AnimeMode,
  effCur: { season: number; episode: number },
  nextEp: PlayEpisode | null | undefined,
  hideCaughtUp = false,
  thresholdPct: number = DEFAULT_WATCHED_THRESHOLD_PCT,
): boolean {
  if (!fetchOk || list.length === 0) return false;
  const finaleEp = list[list.length - 1];
  const dur = state?.duration ?? 0;
  const off = state?.timeOffset ?? 0;
  const midEpisode =
    off > 0 && (dur <= 0 || !isPlaybackFinished(off / 1000, dur / 1000, thresholdPct, []));
  const freshMidResume =
    animeMode === "only" && midEpisode && finaleEp != null && effCur.episode < finaleEp.episode;
  if (freshMidResume || midEpisode) return false;
  return hideCaughtUp || !nextEp;
}

function watchedPredicate(
  i: LibraryItem,
  cur: { season: number; episode: number },
  traktWatched: Set<string>,
  simklWatched: Map<string, Set<string>>,
  anilistWatched: Map<string, Set<string>>,
  simklStatus: Map<string, WatchlistStatus>,
  privateOnly = false,
  thresholdPct: number = DEFAULT_WATCHED_THRESHOLD_PCT,
) {
  const finished = isFinishedSeries(i, thresholdPct);
  if (privateOnly) {
    return (season: number, episode: number) =>
      season === cur.season && episode === cur.episode && finished;
  }
  const traktImdb = i._id.startsWith("tt") ? i._id : null;
  const simklSet = simklWatchedForId(simklWatched, i._id);
  const aniSet = anilistWatched.get(i._id);
  const simklCompleted = statusForId(simklStatus, i._id) === "completed";
  return (season: number, episode: number): boolean => {
    if (manualWatchedState(i._id, season, episode) === false) return false;
    const prog = getEpisodeProgress(
      i._id,
      season,
      episode,
      null,
      traktImdb,
      traktWatched,
      undefined,
      aniSet,
      simklSet,
    );
    if (prog.watched) return true;
    if (season === cur.season && episode === cur.episode) return finished;
    if (simklCompleted && (season < cur.season || (season === cur.season && episode < cur.episode)))
      return true;
    return false;
  };
}

function sameMap(a: Map<string, LibraryItem>, b: Map<string, LibraryItem>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) if (b.get(k) !== v) return false;
  return true;
}

function sameSet(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false;
  for (const k of a) if (!b.has(k)) return false;
  return true;
}

function sameList(a: LibraryItem[], b: LibraryItem[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i]._id !== b[i]._id) return false;
    if (a[i].state?.season !== b[i].state?.season) return false;
    if (a[i].state?.episode !== b[i].state?.episode) return false;
  }
  return true;
}

export function useCwAdvance(
  items: LibraryItem[],
  tmdbKey: string,
  enabled: boolean,
  library?: LibraryItem[],
  animeMode: AnimeMode = "all",
  watchedVersion = 0,
  traktWatched: Set<string> = EMPTY_TRAKT_WATCHED,
  simklWatched: Map<string, Set<string>> = EMPTY_SIMKL_WATCHED,
  anilistWatched: Map<string, Set<string>> = EMPTY_ANILIST_WATCHED,
  simklStatus: Map<string, WatchlistStatus> = EMPTY_SIMKL_STATUS,
  animeVersion = 0,
  episodeHiding = false,
  animeCwEnd: "hide" | "timer" = "hide",
): LibraryItem[] {
  useCwDismissVersion();
  const { settings } = useSettings();
  const hideCaughtUp = settings.cwHideCaughtUp;
  const watchedThreshold = settings.watchedThreshold ?? DEFAULT_WATCHED_THRESHOLD_PCT;
  const { activeProfile, profiles } = useProfiles();
  const privacyOwner =
    settings.cwPerProfile && anyProfileSharesStremioWith(activeProfile, profiles)
      ? (activeProfile?.id ?? null)
      : null;
  const simklSession = useSyncExternalStore(subscribeSession, getSimklSession, getSimklSession);
  const simklEnabled = settings.cwSources.simkl;
  const profileId = activeProfile?.id ?? null;
  const ownerScope = privacyOwner ? `priv:${privacyOwner}` : `shared:${profileId ?? "default"}`;
  const simklTag = !privacyOwner && simklEnabled ? simklScopeTag(simklSession) : "0";
  const cacheScope = `${ownerScope}|${simklTag}|${hideCaughtUp ? 1 : 0}|${animeCwEnd}|${watchedThreshold}|${episodeHiding ? 1 : 0}|${animeMode}`;
  const [resolvedOwner, setResolvedOwner] = useState({
    privacyOwner,
    profileId,
    simklSession,
    simklEnabled,
  });
  const resolvedEvalRef = useRef<{ scope: string; sigs: Map<string, string> } | null>(null);
  const [advanced, setAdvanced] = useState<Map<string, LibraryItem>>(new Map());
  const [extra, setExtra] = useState<LibraryItem[]>([]);
  const [removed, setRemoved] = useState<Set<string>>(new Set());
  const listCacheRef = useRef<Map<string, PlayEpisode[]>>(new Map());
  const [airTick, setAirTick] = useState(0);
  const airTimerRef = useRef<number | null>(null);
  const [remoteProgress, setRemoteProgress] = useState<{
    profileId: string | null;
    session: typeof simklSession;
    data: SimklProgress;
  } | null>(null);
  const simkl =
    !privacyOwner &&
    simklEnabled &&
    simklSession &&
    remoteProgress?.profileId === profileId &&
    remoteProgress.session === simklSession
      ? remoteProgress.data
      : null;

  // A slow provider must not hold up local completion. Refresh in the background;
  // the shared activity gate/cache coalesces readers across retained pages.
  useEffect(() => {
    if (!enabled || privacyOwner || !simklEnabled || !simklSession) return;
    let cancelled = false;
    let refreshing = false;
    const refresh = () => {
      if (refreshing || document.visibilityState === "hidden") return;
      refreshing = true;
      void loadSimklProgress()
        .then((data) => {
          if (!cancelled)
            setRemoteProgress((prev) =>
              prev?.profileId === profileId && prev.session === simklSession && prev.data === data
                ? prev
                : { profileId, session: simklSession, data },
            );
        })
        .catch(() => {})
        .finally(() => {
          refreshing = false;
        });
    };
    const unsubCache = subscribeSimklCache(() => {
      if (cancelled) return;
      const data = buildSimklProgressFromCache(getLocalCache());
      setRemoteProgress((prev) =>
        prev?.profileId === profileId && prev.session === simklSession && prev.data === data
          ? prev
          : { profileId, session: simklSession, data },
      );
    });
    refresh();
    // Completed sessions disappear from /playback, so an unchanged empty playback
    // list must still discover progress made in another app.
    const timer = window.setInterval(refresh, 60000);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      cancelled = true;
      unsubCache();
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [enabled, privacyOwner, profileId, simklEnabled, simklSession]);

  useEffect(() => {
    if (!enabled) {
      setAdvanced((prev) => (prev.size === 0 ? prev : new Map()));
      setExtra((prev) => (prev.length === 0 ? prev : []));
      setRemoved((prev) => (prev.size === 0 ? prev : new Set()));
      return;
    }
    let cancelled = false;
    void (async () => {
      // Parent maps may still belong to the outgoing account during a profile
      // switch. Only the snapshot tied to this session can drive advancement.
      const effectiveSimklWatched = simkl?.watched ?? EMPTY_SIMKL_WATCHED;
      const effectiveSimklStatus = simkl?.statuses ?? EMPTY_SIMKL_STATUS;
      const completedRemotely = (i: LibraryItem): boolean => {
        const cur = currentEpisode(i);
        if (!cur || i.type !== "series" || !simkl) return false;
        const epKey = `${cur.season}:${cur.episode}`;
        const watchedByEp = simkl.watched.get(i._id)?.has(epKey) ?? false;
        const rawAt = simkl.watchedAt.get(i._id)?.get(epKey);
        const fallbackParsed = Date.parse(i.state?.lastWatched ?? i._mtime ?? "");
        const fallbackAt =
          watchedByEp && i.external === "simkl"
            ? Number.isFinite(fallbackParsed)
              ? fallbackParsed
              : 0
            : NaN;
        const at = rawAt ?? fallbackAt;
        if (!Number.isFinite(at)) return false;
        if (at === 0 && !(watchedByEp && i.external === "simkl")) return false;
        const resume = readResumeEntry(i._id, cur.season, cur.episode);
        const lastPlayed = lastPlayedEpisode(i._id);
        // Imported resume timestamps record fetch time, not playback time. Only
        // locally played progress can overrule the provider's pause/completion dates.
        const mtime: unknown = i._mtime;
        const stamps = [
          Date.parse(i.state?.lastWatched ?? ""),
          typeof mtime === "number" ? mtime : Date.parse(String(mtime)),
        ];
        if (resume && !resume.source) stamps.push(resume.t);
        if (lastPlayed && !lastPlayed.source) stamps.push(lastPlayed.t);
        const activity = Math.max(0, ...stamps.filter(Number.isFinite));
        return (
          at >= activity &&
          watchedPredicate(
            i,
            cur,
            traktWatched,
            effectiveSimklWatched,
            anilistWatched,
            effectiveSimklStatus,
            false,
            watchedThreshold,
          )(cur.season, cur.episode)
        );
      };
      const candidates = items.filter((i) => {
        const cur = currentEpisode(i);
        if (!cur) return false;
        return (
          isFinishedSeries(i, watchedThreshold) ||
          manualWatchedState(i._id, cur.season, cur.episode) === true ||
          completedRemotely(i)
        );
      });
      const next = new Map<string, LibraryItem>();
      const remove = new Set<string>();
      for (const i of candidates) {
        const cur = currentEpisode(i)!;
        const isAnime = isAnimeCwItem(i) || ANIME_ID.test(i._id);
        let list = listCacheRef.current.get(i._id);
        let fetchOk = list !== undefined;
        if (list === undefined) {
          const meta: Meta = {
            id: i._id,
            type: libraryMetaType(i.type),
            name: i.name,
            poster: i.poster,
            background: i.background,
          };
          const res = await fetchEpisodeList(meta, { tmdbKey })
            .then((eps) => ({ ok: true, eps }))
            .catch(() => ({ ok: false, eps: [] as PlayEpisode[] }));
          if (cancelled) return;
          fetchOk = res.ok;
          if (res.ok) {
            list = res.eps;
            listCacheRef.current.set(i._id, list);
          }
        }
        if (!list) continue;
        // Bulletproof phantom guard: an entry can never show an episode past the last one
        // its own fully-fetched list actually contains. Ordering key = season*1e5+episode so
        // it holds for both season-relative and absolute numbering. Only fires on a clean
        // fetch with a non-empty list, so a transient/partial fetch never clears a good item.
        const orderKey = (s: number, e: number) => s * 100000 + e;
        const origCur = cur;
        let effCur = cur;
        let remappedMixed = false;
        const scoped = scopedSplitItem(i._id);
        if (fetchOk && list.length > 0) {
          const maxKey = list.reduce((m, e) => Math.max(m, orderKey(e.season, e.episode)), 0);
          if (
            orderKey(effCur.season, effCur.episode) > maxKey &&
            list.some((e) => e.season === effCur.season)
          ) {
            const abs = list.find((e) => e.absoluteNumber === effCur.episode);
            if (!abs) {
              remove.add(i._id);
              continue;
            }
            effCur = { season: abs.season, episode: abs.episode };
          }
          if (!list.some((e) => e.season === effCur.season && e.episode === effCur.episode)) {
            if (scoped) {
              const hintSeason = preferredMixedSeason(
                privacyOwner ? undefined : getViewedSeason(i._id),
                lastPlayedEpisode(i._id)?.season,
              );
              const resolved = resolveEffectiveEpisode(
                list,
                effCur.season,
                effCur.episode,
                hintSeason,
              );
              effCur = { season: resolved.season, episode: resolved.episode };
              remappedMixed = resolved.remappedMixed;
            } else {
              const mapped = list.find(
                (e) => e.imdbSeason === effCur.season && e.imdbEpisode === effCur.episode,
              );
              if (mapped) effCur = { season: mapped.season, episode: mapped.episode };
            }
          }
        }
        const checkWatched = watchedPredicate(
          i,
          effCur,
          traktWatched,
          effectiveSimklWatched,
          anilistWatched,
          effectiveSimklStatus,
          !!privacyOwner,
          watchedThreshold,
        );
        const aliasCur = scoped ? providerAliasCoords(list, effCur.season, effCur.episode) : [];
        const watchedCur =
          checkWatched(effCur.season, effCur.episode) ||
          aliasCur.some((a) => checkWatched(a.season, a.episode));
        if (!watchedCur) continue;
        const nextEp = nextUnwatchedAfter(
          list,
          effCur,
          (s: number, e: number): boolean => {
            if (s === effCur.season && e === effCur.episode) return true;
            if (privacyOwner) return false;
            if (checkWatched(s, e)) return true;
            if (!scoped) return false;
            return providerAliasCoords(list, s, e).some((a) => checkWatched(a.season, a.episode));
          },
          episodeHiding ? (s, e) => isEpisodeHidden(i._id, s, e) : undefined,
        );
        if (nextEp && isNextAired(isAnime, nextEp.airDate)) {
          const displaySeason = remappedMixed
            ? nextEp.season
            : origCur.season !== effCur.season
              ? origCur.season
              : nextEp.season;
          next.set(i._id, {
            ...i,
            state: {
              ...i.state!,
              season: displaySeason,
              episode: nextEp.episode,
              video_id: `${i._id}:${displaySeason}:${nextEp.episode}`,
              timeOffset: 0,
              flaggedWatched: 0,
            },
            upNext: true,
          });
        } else if (animeCwEnd === "timer" && nextEp && nextEp.airDate) {
          next.set(i._id, {
            ...i,
            waitingForAir: true as const,
            nextAirDate: nextEp.airDate,
          } as LibraryItem);
        } else if (
          shouldDropFinished(
            list,
            fetchOk,
            completedRemotely(i) ? undefined : i.state,
            animeMode,
            effCur,
            nextEp,
            hideCaughtUp,
            watchedThreshold,
          )
        ) {
          remove.add(i._id);
        }
      }
      const baseLibrary = privacyOwner
        ? listLocalCw(true).map(localToLibraryItem)
        : (library ?? items);
      // Playback endpoints remove finished sessions. Keep recent completion anchors
      // available to the existing aired-episode resurfacing path, without saving fake progress.
      const libById = new Map(baseLibrary.map((i) => [i._id, i]));
      const nowMs = Date.now();
      const RECENT_RESURFACE_MS = 45 * 864e5;
      const remoteSeries = (simkl?.completedSeries ?? [])
        .filter((i) => {
          const status = simkl?.statuses.get(i._id);
          if (status !== "watching" && status !== "completed") return false;
          const mtime = Date.parse(i._mtime);
          if (!Number.isFinite(mtime) || nowMs - mtime > RECENT_RESURFACE_MS) return false;
          return completedRemotely(i);
        })
        .sort((a, b) => {
          const aWatching = simkl?.statuses.get(a._id) === "watching" ? 0 : 1;
          const bWatching = simkl?.statuses.get(b._id) === "watching" ? 0 : 1;
          if (aWatching !== bWatching) return aWatching - bWatching;
          return (Date.parse(b._mtime) || 0) - (Date.parse(a._mtime) || 0);
        })
        .slice(0, 40);
      for (const remote of remoteSeries) {
        const times = simkl!.watchedAt.get(remote._id);
        const existing = baseLibrary.find(
          (i) => i._id === remote._id || (times && simkl!.watchedAt.get(i._id) === times),
        );
        if (existing) {
          // A removed title, a newer local watch, or an active pause owns its slot.
          // Only replace an older inactive anchor, preserving its identity and art.
          if (
            (existing.removed && !existing.temp) ||
            isCwMember(existing) ||
            Date.parse(existing.state?.lastWatched ?? existing._mtime) > Date.parse(remote._mtime)
          )
            continue;
          const cur = currentEpisode(remote)!;
          if (manualWatchedState(existing._id, cur.season, cur.episode) === false) continue;
          libById.set(existing._id, {
            ...existing,
            state: { ...remote.state!, video_id: `${existing._id}:${cur.season}:${cur.episode}` },
          });
        } else {
          libById.set(remote._id, remote);
        }
      }
      const lib = [...libById.values()];
      const inCw = new Set(items.map((i) => i._id));
      const watchedFor = (item: LibraryItem, c: { season: number; episode: number }) =>
        watchedPredicate(
          item,
          c,
          traktWatched,
          effectiveSimklWatched,
          anilistWatched,
          effectiveSimklStatus,
          !!privacyOwner,
          watchedThreshold,
        );
      const resurfaced = await resurfaceCandidates(
        lib,
        inCw,
        { tmdbKey, animeMode },
        watchedFor,
      ).catch(() => new Map<string, { season: number; episode: number }>());
      if (cancelled) return;
      const extraItems: LibraryItem[] = [];
      for (const [id, ep] of resurfaced) {
        if (next.has(id)) continue;
        const src = lib.find((i) => i._id === id);
        if (!src?.state) continue;
        extraItems.push({
          ...src,
          state: {
            ...src.state,
            season: ep.season,
            episode: ep.episode,
            video_id: `${id}:${ep.season}:${ep.episode}`,
            timeOffset: 0,
            flaggedWatched: 0,
          },
          upNext: true,
        });
      }
      if (!cancelled && animeCwEnd === "timer") {
        let soonest = Infinity;
        for (const it of next.values()) {
          const air = (it as Record<string, unknown>).nextAirDate;
          if (typeof air !== "string") continue;
          const at = Date.parse(air);
          if (Number.isFinite(at) && at > Date.now() && at < soonest) soonest = at;
        }
        if (airTimerRef.current !== null) window.clearTimeout(airTimerRef.current);
        airTimerRef.current = null;
        if (soonest !== Infinity) {
          const delay = Math.min(Math.max(soonest - Date.now() + 30000, 30000), 21600000);
          airTimerRef.current = window.setTimeout(() => setAirTick((n) => n + 1), delay);
        }
      }
      if (!cancelled) {
        const store = readAdvanceCache();
        const bucket = { ...store[cacheScope] };
        const cacheNow = Date.now();
        const evalSigs = new Map<string, string>();
        for (const i of items) {
          const sig = itemAdvanceSig(i);
          evalSigs.set(i._id, sig);
          if (!sig) {
            delete bucket[i._id];
            continue;
          }
          if (remove.has(i._id)) {
            bucket[i._id] = { kind: "removed", sig, at: cacheNow };
          } else if (next.has(i._id)) {
            const adv = next.get(i._id)!;
            const advRec = adv as Record<string, unknown>;
            if (advRec.waitingForAir === true && typeof advRec.nextAirDate === "string") {
              bucket[i._id] = {
                kind: "waiting",
                sig,
                nextAirDate: advRec.nextAirDate,
                at: cacheNow,
              };
            } else if (adv.state?.season && adv.state?.episode) {
              bucket[i._id] = {
                kind: "advanced",
                sig,
                season: adv.state.season,
                episode: adv.state.episode,
                video_id: adv.state.video_id ?? `${i._id}:${adv.state.season}:${adv.state.episode}`,
                at: cacheNow,
              };
            }
          } else {
            delete bucket[i._id];
          }
        }
        store[cacheScope] = bucket;
        writeAdvanceCache(store);
        resolvedEvalRef.current = { scope: cacheScope, sigs: evalSigs };
        setResolvedOwner({
          privacyOwner,
          profileId,
          simklSession,
          simklEnabled,
        });
        setAdvanced((prev) => (sameMap(prev, next) ? prev : next));
        setExtra((prev) => (sameList(prev, extraItems) ? prev : extraItems));
        setRemoved((prev) => (sameSet(prev, remove) ? prev : remove));
      }
    })();
    return () => {
      cancelled = true;
      if (airTimerRef.current !== null) {
        window.clearTimeout(airTimerRef.current);
        airTimerRef.current = null;
      }
    };
  }, [
    items,
    tmdbKey,
    enabled,
    library,
    animeMode,
    watchedVersion,
    traktWatched,
    simklWatched,
    anilistWatched,
    simklStatus,
    animeVersion,
    episodeHiding,
    hideCaughtUp,
    animeCwEnd,
    airTick,
    privacyOwner,
    profileId,
    simklSession,
    simklEnabled,
    simkl,
    watchedThreshold,
  ]);

  if (!enabled) return items.filter((i) => !isCwDismissed(i));
  if (
    resolvedOwner.privacyOwner !== privacyOwner ||
    resolvedOwner.profileId !== profileId ||
    resolvedOwner.simklSession !== simklSession ||
    resolvedOwner.simklEnabled !== simklEnabled
  ) {
    return applyStartupAdvanceCache(items, cacheScope, episodeHiding);
  }
  const evalState = resolvedEvalRef.current;
  const injectedLive =
    evalState === null && (advanced.size > 0 || extra.length > 0 || removed.size > 0);
  const scopeMatches = evalState?.scope === cacheScope;
  const cacheBucket = readAdvanceCache()[cacheScope];
  const cacheNow = Date.now();
  // Dismissal targets the displayed up-next episode, which may differ from the
  // library entry. Filter stored display results immediately, without refetching.
  const base: LibraryItem[] = [];
  for (const i of items) {
    const sig = itemAdvanceSig(i);
    if (injectedLive || (scopeMatches && evalState!.sigs.get(i._id) === sig)) {
      if (removed.has(i._id)) continue;
      const resolved = advanced.get(i._id) ?? i;
      if (!isCwDismissed(resolved)) base.push(resolved);
    } else {
      const cached = applyCachedOutcomeForItem(i, sig, cacheBucket, episodeHiding, cacheNow);
      if (cached) base.push(cached);
    }
  }
  if (extra.length === 0 || (!injectedLive && !scopeMatches)) return base;
  const keyOf = (i: LibraryItem) => {
    const nm = franchiseDedupKey(i.name ?? "");
    return nm ? `${i.type}|${nm}` : `id|${i._id}`;
  };
  const seenKeys = new Set(base.map(keyOf));
  const dedupExtra: LibraryItem[] = [];
  for (const i of extra) {
    if (isCwDismissed(i)) continue;
    const k = keyOf(i);
    if (seenKeys.has(k)) continue;
    seenKeys.add(k);
    dedupExtra.push(i);
  }
  return dedupExtra.length === 0 ? base : base.concat(dedupExtra);
}
