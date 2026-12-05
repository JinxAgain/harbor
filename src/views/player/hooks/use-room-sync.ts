import { useEffect, useRef, type RefObject } from "react";
import type { PlayerBridge, PlayerSnapshot } from "@/lib/player/bridge";
import { getPlaybackBuffered, getPlaybackPosition } from "@/lib/player/playback-clock";
import type { PartialSyncState } from "@/lib/together/provider";
import type { RoomSnapshot } from "@/lib/together/client";
import type { EpisodeRef, SourceDescriptor, SyncState } from "@/lib/together/protocol";
import type { PlayerSrc } from "@/lib/view";
import type { RoomCommand } from "@/lib/together/protocol";
import type { SpeedFeedbackReason } from "@/components/player/speed-indicator";
import {
  HOST_HEARTBEAT_MS,
  SEEK_APPLY_DEBOUNCE_MS,
  SYNC_BEHIND_SUSTAINED_MS,
  SYNC_BURST_COALESCE_MS,
  SYNC_DEFAULT_REWIND_THRESHOLD_S,
  SYNC_DRIFT_CONVERGED_S,
  SYNC_DRIFT_TOLERANCE_S,
  SYNC_MAX_AGE_S,
  SYNC_PLAY_LOOKAHEAD_S,
  SYNC_SEEK_COOLDOWN_MS,
  SYNC_SEEK_JUMP_S,
  SYNC_SLOWDOWN_RATE,
  SYNC_SUPPRESS_MS,
  SYNC_SUSTAINED_DRIFT_MS,
  SYNC_SUSTAINED_MIN_SAMPLES,
  SYNC_SUSTAINED_MIN_SPAN_MS,
} from "../player-utils";
import { useSettings } from "@/lib/settings";

const CLOCK_WINDOW_BUCKET_MS = 60_000;

type MinWindowState = {
  bucketStart: number;
  currentMin: number;
  prevMin: number;
};

function pushMinWindow(
  win: MinWindowState | null,
  value: number,
  now: number,
): { win: MinWindowState; min: number } {
  if (!win || now < win.bucketStart || now - win.bucketStart >= CLOCK_WINDOW_BUCKET_MS * 2) {
    const next: MinWindowState = { bucketStart: now, currentMin: value, prevMin: value };
    return { win: next, min: value };
  }
  if (now - win.bucketStart >= CLOCK_WINDOW_BUCKET_MS) {
    const next: MinWindowState = { bucketStart: now, currentMin: value, prevMin: win.currentMin };
    return { win: next, min: Math.min(next.currentMin, next.prevMin) };
  }
  const currentMin = Math.min(win.currentMin, value);
  return {
    win: { bucketStart: win.bucketStart, currentMin, prevMin: win.prevMin },
    min: Math.min(currentMin, win.prevMin),
  };
}

type DriftTracker = {
  since: number;
  lastAt: number;
  samples: number;
};

function advanceDriftTracker(
  tracker: DriftTracker | null,
  active: boolean,
  now: number,
  minSpanMs: number,
): DriftTracker | null {
  if (!active) return null;
  if (!tracker) {
    return { since: now, lastAt: now, samples: 1 };
  }
  if (now - tracker.lastAt >= minSpanMs) {
    return {
      since: tracker.since,
      lastAt: now,
      samples: tracker.samples + 1,
    };
  }
  return tracker;
}

function isDriftSustained(
  tracker: DriftTracker | null,
  now: number,
  sustainedMs: number,
  minSamples: number,
): boolean {
  return tracker != null && tracker.samples >= minSamples && now - tracker.since >= sustainedMs;
}

type ForeignNotice = { title: string | null; from: string };

function syncRate(state: SyncState): number {
  return typeof state.speed === "number" && Number.isFinite(state.speed) && state.speed > 0
    ? state.speed
    : 1;
}

export function syncExpectedPosition(state: SyncState, duration: number): number {
  const age = Math.min(SYNC_MAX_AGE_S, Math.max(0, (Date.now() - state.updatedAt) / 1000));
  const expected =
    state.positionSeconds + (state.playing && !state.buffering ? age * syncRate(state) : 0);
  return duration > 0 ? Math.min(expected, Math.max(0, duration - 0.25)) : expected;
}

export function syncTarget(state: SyncState, duration: number): number {
  const age = Math.min(SYNC_MAX_AGE_S, Math.max(0, (Date.now() - state.updatedAt) / 1000));
  // Age and lookahead are wall-clock seconds; project them at the host's rate.
  const target =
    state.positionSeconds +
    (state.playing && !state.buffering ? (age + SYNC_PLAY_LOOKAHEAD_S) * syncRate(state) : 0);
  return duration > 0 ? Math.min(target, Math.max(0, duration - 0.25)) : target;
}

function isDifferentMedia(state: SyncState, src: PlayerSrc): boolean {
  if (!state.mediaId) return false;
  if (state.mediaId !== src.meta.id) return true;
  const se = state.episode;
  const le = src.episode;
  if (!!se !== !!le) return true;
  if (se && le && (se.season !== le.season || se.episode !== le.episode)) return true;
  return false;
}

export function useRoomSync(params: {
  inRoom: boolean;
  isHost: boolean;
  hasStarted: boolean;
  setHasStarted: (v: boolean) => void;
  selfFrameReadyRef: RefObject<boolean>;
  resumeReady?: boolean;
  resolvedStartSec?: number | null;
  roomSnapshot: RoomSnapshot;
  clientId: string;
  src: PlayerSrc;
  snap: PlayerSnapshot;
  bridgeRef: RefObject<PlayerBridge | null>;
  hostSourceRef: RefObject<SourceDescriptor | null>;
  guestPickRef: RefObject<boolean>;
  guestControlRef?: RefObject<boolean>;
  startRoom?: () => void;
  publishState: (state: PartialSyncState) => void;
  sendCommand?: (command: RoomCommand) => void;
  onIncomingState: (cb: (state: SyncState) => void) => () => void;
  onIncomingCommand: (cb: (from: string, command: RoomCommand) => void) => () => void;
  markReady: (ready: boolean) => void;
  suppressOutgoingFor: (ms: number) => void;
  setForeignNotice: (n: ForeignNotice | null) => void;
  onHostExplicitSeek?: () => void;
  onSpeedFeedback?: (rate: number, reason?: SpeedFeedbackReason) => void;
  syncSettings?: {
    togetherSlowOnDesync?: boolean;
    togetherRewindThresholdSec?: number;
    togetherSyncOnPause?: boolean;
  };
  cast?: {
    activeRef: RefObject<boolean>;
    play: () => Promise<void> | void;
    pause: () => Promise<void> | void;
    seek: (sec: number) => Promise<void> | void;
    getPosition: () => number;
    isPlaying: () => boolean;
  };
}) {
  const {
    inRoom,
    isHost,
    hasStarted,
    setHasStarted,
    selfFrameReadyRef,
    roomSnapshot,
    clientId,
    src,
    snap,
    bridgeRef,
    hostSourceRef,
    guestPickRef,
    guestControlRef,
    startRoom,
    publishState,
    sendCommand,
    onIncomingState,
    onIncomingCommand,
    markReady,
    suppressOutgoingFor,
    setForeignNotice,
    syncSettings,
    cast,
  } = params;

  const resumeReady = params.resumeReady ?? true;
  const resolvedStartSec = params.resolvedStartSec ?? null;
  const resumeReadyRef = useRef(resumeReady);
  resumeReadyRef.current = resumeReady;
  const resolvedStartSecRef = useRef(resolvedStartSec);
  resolvedStartSecRef.current = resolvedStartSec;
  const onHostExplicitSeekRef = useRef(params.onHostExplicitSeek);
  onHostExplicitSeekRef.current = params.onHostExplicitSeek;
  const onSpeedFeedbackRef = useRef(params.onSpeedFeedback);
  onSpeedFeedbackRef.current = params.onSpeedFeedback;

  let settingsCtx: { settings?: Record<string, any> } | null = null;
  try {
    settingsCtx = typeof useSettings === "function" ? useSettings() : null;
  } catch {
    // Isolated unit test execution without SettingsProvider
  }
  const settings = settingsCtx?.settings;
  const togetherSlowOnDesync =
    syncSettings?.togetherSlowOnDesync ?? settings?.togetherSlowOnDesync ?? true;
  const togetherRewindThresholdSec =
    syncSettings?.togetherRewindThresholdSec ??
    settings?.togetherRewindThresholdSec ??
    SYNC_DEFAULT_REWIND_THRESHOLD_S;
  const togetherSyncOnPause =
    syncSettings?.togetherSyncOnPause ?? settings?.togetherSyncOnPause ?? false;

  const inRoomRef = useRef(inRoom);
  inRoomRef.current = inRoom;
  const isHostRef = useRef(isHost);
  isHostRef.current = isHost;
  const hasStartedRef = useRef(hasStarted);
  hasStartedRef.current = hasStarted;
  const srcRef = useRef(src);
  srcRef.current = src;
  const snapRef = useRef(snap);
  snapRef.current = snap;
  const syncCatchUpRef = useRef(false);
  const syncCatchUpUntilRef = useRef(0);
  const syncSpeedAdjustedRef = useRef<-1 | 0 | 1>(0);
  const behindTrackerRef = useRef<DriftTracker | null>(null);
  const aheadTrackerRef = useRef<DriftTracker | null>(null);
  const behindResetUntilRef = useRef(0);
  const aheadResetUntilRef = useRef(0);
  const lastAppliedStateAtRef = useRef(0);
  const lastSeekAtRef = useRef(0);
  const lastSeekTargetRef = useRef<number | null>(null);
  const bufferingRef = useRef(snap.buffering);
  bufferingRef.current = snap.buffering;
  const guestReportsRef = useRef<
    Map<
      string,
      {
        positionSeconds: number;
        playing: boolean;
        buffering?: boolean;
        mediaId?: string | null;
        episode?: EpisodeRef | null;
        updatedAt?: number;
        rtt?: number;
        receivedAt: number;
        sentLocalAt: number;
      }
    >
  >(new Map());
  const guestClockWindowsRef = useRef<Map<string, MinWindowState>>(new Map());
  const guestRttWindowsRef = useRef<Map<string, MinWindowState>>(new Map());
  const hostSeekGraceUntilRef = useRef(0);
  const hostRewindCooldownUntilRef = useRef(0);
  const hostBehindSinceRef = useRef<number | null>(null);
  const hostSlowdownTrackerRef = useRef<DriftTracker | null>(null);
  const hostSlowdownActiveRef = useRef(false);
  const hostSlowdownClearUntilRef = useRef(0);
  const lastHostReportAtRef = useRef(0);
  const lastHostPosRef = useRef(0);
  const lastHostTickAtRef = useRef(0);
  const hostPendingSeekRef = useRef<{ targetPos: number; at: number; until: number } | null>(null);
  const hostPendingPlayRef = useRef<{ playing: boolean; until: number } | null>(null);
  const guestSeekGraceRef = useRef<{ targetPos: number; until: number } | null>(null);
  const guestPlayGraceRef = useRef<{ playing: boolean; until: number } | null>(null);
  const hostExplicitSeekRef = useRef(false);
  const lobbySeededRef = useRef(false);
  const lastLobbySeedPosRef = useRef<number | null>(null);
  const mediaKey = `${src.meta.id}|${src.episode?.season ?? ""}|${src.episode?.episode ?? ""}`;
  const prevMediaKeyRef = useRef(mediaKey);
  if (prevMediaKeyRef.current !== mediaKey) {
    prevMediaKeyRef.current = mediaKey;
    if (inRoomRef.current) {
      hasStartedRef.current = false;
      hostExplicitSeekRef.current = false;
      lastHostPosRef.current = 0;
      lastHostTickAtRef.current = 0;
      selfFrameReadyRef.current = false;
    }
  }
  useEffect(() => {
    if (inRoomRef.current) setHasStarted(false);
  }, [mediaKey, setHasStarted]);

  const selectedAudioId = snap.audioTracks?.find((t) => t.selected)?.id ?? null;
  const selectedSubId = snap.subtitleTracks?.find((t) => t.selected)?.id ?? null;
  const prevAudioIdRef = useRef<string | null>(selectedAudioId);
  const prevSubIdRef = useRef<string | null>(selectedSubId);

  const rateRef = useRef(snap.rate);
  rateRef.current = snap.rate;
  const hostBaseRateRef = useRef(snap.rate || 1);
  const syncSlowdownActive =
    hostSlowdownActiveRef.current ||
    syncSpeedAdjustedRef.current !== 0 ||
    Date.now() < hostSlowdownClearUntilRef.current;
  if (
    !syncSlowdownActive ||
    Math.abs(snap.rate - hostBaseRateRef.current * SYNC_SLOWDOWN_RATE) > 0.005
  ) {
    hostBaseRateRef.current = snap.rate || 1;
  }

  const applySyncRate = (
    b: PlayerBridge,
    targetRate: number,
    baseRate: number,
    isSyncSlowdown: boolean,
  ) => {
    const preservePitch = !(isSyncSlowdown && Math.abs(baseRate - 1) < 0.01);
    hostBaseRateRef.current = baseRate;
    rateRef.current = targetRate;
    b.setRate(targetRate, { preservePitch });
  };

  useEffect(() => {
    if (syncSpeedAdjustedRef.current !== 0 || hostSlowdownActiveRef.current) {
      const restoreBase = hostBaseRateRef.current || 1;
      if (bridgeRef.current) {
        applySyncRate(bridgeRef.current, restoreBase, restoreBase, false);
      }
      hostSlowdownClearUntilRef.current = Date.now() + 600;
      hostBaseRateRef.current = restoreBase;
    } else {
      hostBaseRateRef.current = snap.rate || 1;
    }
    syncCatchUpRef.current = false;
    syncCatchUpUntilRef.current = 0;
    syncSpeedAdjustedRef.current = 0;
    behindTrackerRef.current = null;
    aheadTrackerRef.current = null;
    behindResetUntilRef.current = 0;
    aheadResetUntilRef.current = 0;
    lastAppliedStateAtRef.current = 0;
    lastSeekTargetRef.current = null;
    guestReportsRef.current.clear();
    guestClockWindowsRef.current.clear();
    guestRttWindowsRef.current.clear();
    hostSeekGraceUntilRef.current = 0;
    hostRewindCooldownUntilRef.current = 0;
    hostBehindSinceRef.current = null;
    hostSlowdownTrackerRef.current = null;
    hostSlowdownActiveRef.current = false;
    lastHostReportAtRef.current = 0;
    lastHostPosRef.current = 0;
    lastHostTickAtRef.current = 0;
    hostPendingSeekRef.current = null;
    hostPendingPlayRef.current = null;
    guestSeekGraceRef.current = null;
    guestPlayGraceRef.current = null;
    hostExplicitSeekRef.current = false;
    prevAudioIdRef.current = selectedAudioId;
    prevSubIdRef.current = selectedSubId;
  }, [src.url, mediaKey, inRoom]);

  useEffect(() => {
    return () => {
      if (syncSpeedAdjustedRef.current !== 0 || hostSlowdownActiveRef.current) {
        if (bridgeRef.current) {
          applySyncRate(
            bridgeRef.current,
            hostBaseRateRef.current || 1,
            hostBaseRateRef.current || 1,
            false,
          );
        }
        hostSlowdownClearUntilRef.current = Date.now() + 600;
        syncSpeedAdjustedRef.current = 0;
        hostSlowdownActiveRef.current = false;
      }
    };
  }, [bridgeRef]);

  const publishedRef = useRef<{ status: string; positionSec: number; at: number }>({
    status: "",
    positionSec: 0,
    at: 0,
  });
  const statusRef = useRef(snap.status);
  statusRef.current = snap.status;
  const durationRef = useRef(snap.durationSec);
  durationRef.current = snap.durationSec;
  const initialSyncDoneRef = useRef(false);
  const isHostLiveStatus = (s: PlayerSnapshot["status"]) => s === "playing" || s === "paused";

  const getHostEffectivePosition = () => {
    const now = Date.now();
    if (hostPendingSeekRef.current && now < hostPendingSeekRef.current.until) {
      return hostPendingSeekRef.current.targetPos;
    }
    const rawPos = getPlaybackPosition();
    if (hostExplicitSeekRef.current || (resumeReadyRef.current && rawPos > 0.5)) {
      return rawPos;
    }
    return Math.max(0, resolvedStartSecRef.current ?? 0);
  };

  const publishHostStateNow = (opts?: {
    positionSeconds?: number;
    playing?: boolean;
    doSeek?: boolean;
  }) => {
    if (!inRoomRef.current || !isHostRef.current) return;
    if (cast?.activeRef.current) return;
    const rawStatus = statusRef.current;
    const allowLobbyLoadingSeek =
      !hasStartedRef.current && rawStatus === "loading" && opts?.positionSeconds != null;
    if (!isHostLiveStatus(rawStatus) && !allowLobbyLoadingSeek) return;
    const curSrc = srcRef.current;
    const now = Date.now();
    const baseRate = hostBaseRateRef.current || 1;
    let pos =
      typeof opts?.positionSeconds === "number" && Number.isFinite(opts.positionSeconds)
        ? opts.positionSeconds
        : resumeReadyRef.current
          ? getPlaybackPosition()
          : (resolvedStartSecRef.current ?? 0);
    if (
      opts?.positionSeconds == null &&
      !hasStartedRef.current &&
      !hostExplicitSeekRef.current &&
      pos <= 0.5 &&
      (resolvedStartSecRef.current ?? 0) > 5
    ) {
      pos = resolvedStartSecRef.current ?? 0;
    }
    if (
      opts?.positionSeconds == null &&
      hostPendingSeekRef.current &&
      now < hostPendingSeekRef.current.until
    ) {
      pos = hostPendingSeekRef.current.targetPos;
    }
    if (!Number.isFinite(pos) || pos < 0) pos = 0;
    if (
      !hasStartedRef.current &&
      durationRef.current > 0 &&
      pos >= Math.max(0, durationRef.current - 20)
    ) {
      pos = 0;
    }
    let isPlaying =
      typeof opts?.playing === "boolean" ? opts.playing : statusRef.current === "playing";
    if (
      opts?.playing == null &&
      hostPendingPlayRef.current &&
      now < hostPendingPlayRef.current.until
    ) {
      isPlaying = hostPendingPlayRef.current.playing;
    }
    if (!hasStartedRef.current && opts?.playing !== true) {
      isPlaying = false;
    }
    publishState({
      mediaId: curSrc.meta.id,
      mediaTitle: curSrc.meta.name ?? null,
      episode: curSrc.episode
        ? {
            season: curSrc.episode.season,
            episode: curSrc.episode.episode,
            name: curSrc.episode.name,
          }
        : null,
      posterUrl: curSrc.meta.poster ?? null,
      positionSeconds: pos,
      playing: isPlaying,
      buffering: bufferingRef.current === true ? true : undefined,
      speed: baseRate,
      source: hostSourceRef.current ?? undefined,
      guestPick: guestPickRef.current || undefined,
      guestControl: guestControlRef ? guestControlRef.current : undefined,
      doSeek: opts?.doSeek ? true : undefined,
    });
  };

  const notifyHostPlayPause = (playing: boolean) => {
    const now = Date.now();
    hostPendingPlayRef.current = { playing, until: now + 1500 };
    if (playing) {
      hasStartedRef.current = true;
    }
    if (!playing && hostSlowdownActiveRef.current) {
      const base = hostBaseRateRef.current || 1;
      if (bridgeRef.current) applySyncRate(bridgeRef.current, base, base, false);
      hostSlowdownActiveRef.current = false;
      hostSlowdownClearUntilRef.current = now + 600;
      hostSlowdownTrackerRef.current = null;
    }
    publishHostStateNow({ playing });
  };

  const notifyHostSeek = (targetSec: number) => {
    const dur = durationRef.current;
    const targetPos =
      dur > 0 ? Math.max(0, Math.min(targetSec, dur - 0.5)) : Math.max(0, targetSec);
    const now = Date.now();
    hostExplicitSeekRef.current = true;
    onHostExplicitSeekRef.current?.();
    lobbySeededRef.current = true;
    lastLobbySeedPosRef.current = targetPos;
    hostSeekGraceUntilRef.current = now + 5000;
    hostPendingSeekRef.current = { targetPos, at: now, until: now + 6000 };
    hostBehindSinceRef.current = null;
    hostSlowdownTrackerRef.current = null;
    lastHostPosRef.current = targetPos;
    lastHostTickAtRef.current = now;
    if (hostSlowdownActiveRef.current) {
      const base = hostBaseRateRef.current || 1;
      if (bridgeRef.current) applySyncRate(bridgeRef.current, base, base, false);
      hostSlowdownActiveRef.current = false;
      hostSlowdownClearUntilRef.current = now + 600;
    }
    publishHostStateNow({
      positionSeconds: targetPos,
      doSeek: hasStartedRef.current ? true : undefined,
    });
  };

  const notifyGuestPlayPause = (playing: boolean) => {
    guestPlayGraceRef.current = { playing, until: Date.now() + 2000 };
  };

  const notifyGuestSeek = (targetSec: number) => {
    const now = Date.now();
    guestSeekGraceRef.current = { targetPos: Math.max(0, targetSec), until: now + 4000 };
    lastSeekAtRef.current = now;
    syncCatchUpRef.current = true;
    syncCatchUpUntilRef.current = now + 4000;
    behindTrackerRef.current = null;
    aheadTrackerRef.current = null;
    behindResetUntilRef.current = now + 3000;
    aheadResetUntilRef.current = now + 3000;
  };

  useEffect(() => {
    if (!inRoom || !isHost || !hasStarted || !hasStartedRef.current || !resumeReady) return;
    if (cast?.activeRef.current) return;
    const tick = () => {
      if (!hasStartedRef.current || !resumeReadyRef.current) return;
      if (cast?.activeRef.current) return;
      const now = Date.now();
      const rawStatus = statusRef.current;
      if (!isHostLiveStatus(rawStatus)) return;
      let status: PlayerSnapshot["status"] = rawStatus;
      if (hostPendingPlayRef.current) {
        if (now < hostPendingPlayRef.current.until) {
          if ((status === "playing") === hostPendingPlayRef.current.playing) {
            hostPendingPlayRef.current = null;
          } else {
            status = hostPendingPlayRef.current.playing ? "playing" : "paused";
          }
        } else {
          hostPendingPlayRef.current = null;
        }
      }
      if (durationRef.current <= 0) return;
      let pos = getPlaybackPosition();
      if (!Number.isFinite(pos) || pos < 0) return;
      const isBuffering = bufferingRef.current === true;
      const baseRate = hostBaseRateRef.current || 1;
      if (hostPendingSeekRef.current) {
        if (now < hostPendingSeekRef.current.until) {
          if (Math.abs(pos - hostPendingSeekRef.current.targetPos) <= 3.0) {
            hostPendingSeekRef.current = null;
          } else {
            const seekElapsed = Math.max(0, (now - hostPendingSeekRef.current.at) / 1000);
            pos =
              hostPendingSeekRef.current.targetPos +
              (status === "playing" && !isBuffering ? seekElapsed * baseRate : 0);
          }
        } else {
          hostPendingSeekRef.current = null;
        }
      }
      const elapsed = lastHostTickAtRef.current > 0 ? (now - lastHostTickAtRef.current) / 1000 : 0;
      const expectedHostPos =
        lastHostPosRef.current + (status === "playing" ? elapsed * baseRate : 0);
      const isHostJump = lastHostTickAtRef.current > 0 && Math.abs(pos - expectedHostPos) > 1.5;
      if (isHostJump) {
        hostSeekGraceUntilRef.current = now + 5000;
        hostBehindSinceRef.current = null;
        hostSlowdownTrackerRef.current = null;
        if (hostSlowdownActiveRef.current) {
          if (bridgeRef.current) applySyncRate(bridgeRef.current, baseRate, baseRate, false);
          hostSlowdownActiveRef.current = false;
          hostSlowdownClearUntilRef.current = now + 600;
        }
      }
      lastHostPosRef.current = pos;
      lastHostTickAtRef.current = now;

      // Clean up stale or disconnected guest reports
      const activeParticipantIds = new Set(roomSnapshot.participants.map((p) => p.id));
      for (const [from, report] of guestReportsRef.current) {
        if (!activeParticipantIds.has(from) || now - report.receivedAt > 5000) {
          guestReportsRef.current.delete(from);
          if (!activeParticipantIds.has(from)) {
            guestClockWindowsRef.current.delete(from);
            guestRttWindowsRef.current.delete(from);
          }
        }
      }

      // Filter matching guests on same media
      const matchingGuestPositions: number[] = [];
      const bufferingGuestPositions: number[] = [];
      let anyGuestBuffering = false;
      let newestReportAt = 0;
      for (const [from, r] of guestReportsRef.current) {
        if (from === clientId) continue;
        if (r.mediaId !== src.meta.id) continue;
        const se = r.episode;
        const le = src.episode;
        if (!!se !== !!le) continue;
        if (se && le && (se.season !== le.season || se.episode !== le.episode)) continue;
        if (r.positionSeconds <= 2) continue;
        if (!r.playing && !r.buffering) continue;
        if (r.receivedAt > newestReportAt) newestReportAt = r.receivedAt;
        const age = Math.max(0, (now - r.sentLocalAt) / 1000);
        const guestPos = r.positionSeconds + (r.playing && !r.buffering ? age * baseRate : 0);
        matchingGuestPositions.push(guestPos);
        if (r.buffering) {
          anyGuestBuffering = true;
          bufferingGuestPositions.push(guestPos);
        }
      }
      if (matchingGuestPositions.length === 0) {
        lastHostReportAtRef.current = 0;
      }

      const b = bridgeRef.current;
      const sustainedMs = SYNC_SUSTAINED_DRIFT_MS ?? 3000;
      const minSamples = SYNC_SUSTAINED_MIN_SAMPLES ?? 2;
      const minSpanMs = SYNC_SUSTAINED_MIN_SPAN_MS ?? 800;
      if (
        b &&
        matchingGuestPositions.length > 0 &&
        now >= hostSeekGraceUntilRef.current &&
        now >= hostRewindCooldownUntilRef.current &&
        status === "playing"
      ) {
        const minGuestPos = Math.min(...matchingGuestPositions);
        const hostDrift = pos - minGuestPos;
        const minBufferingPos =
          bufferingGuestPositions.length > 0 ? Math.min(...bufferingGuestPositions) : null;
        const bufferingDrift = minBufferingPos != null ? pos - minBufferingPos : 0;

        if (
          minBufferingPos != null &&
          bufferingDrift >= togetherRewindThresholdSec &&
          bufferingDrift < 30
        ) {
          if (hostBehindSinceRef.current == null) {
            hostBehindSinceRef.current = now;
          } else if (now - hostBehindSinceRef.current >= SYNC_BEHIND_SUSTAINED_MS) {
            console.info(
              `[together] host-rewind to ${minBufferingPos.toFixed(2)}s (drift ${bufferingDrift.toFixed(2)}s)`,
            );
            b.seek(minBufferingPos);
            lastHostPosRef.current = minBufferingPos;
            lastHostTickAtRef.current = now;
            hostBehindSinceRef.current = null;
            hostSlowdownTrackerRef.current = null;
            hostRewindCooldownUntilRef.current = now + 5000;
            if (hostSlowdownActiveRef.current) {
              applySyncRate(b, baseRate, baseRate, false);
              hostSlowdownActiveRef.current = false;
              hostSlowdownClearUntilRef.current = now + 600;
            }
            publishState({
              mediaId: src.meta.id,
              mediaTitle: src.meta.name ?? null,
              episode: src.episode
                ? {
                    season: src.episode.season,
                    episode: src.episode.episode,
                    name: src.episode.name,
                  }
                : null,
              posterUrl: src.meta.poster ?? null,
              positionSeconds: minBufferingPos,
              playing: true,
              buffering: isBuffering || undefined,
              speed: baseRate,
              source: hostSourceRef.current ?? undefined,
              guestPick: guestPickRef.current || undefined,
              guestControl: guestControlRef ? guestControlRef.current : undefined,
              doSeek: false,
            });
            return;
          }
        } else {
          hostBehindSinceRef.current = null;
        }

        const hostAheadRaw =
          togetherSlowOnDesync &&
          hostDrift > SYNC_DRIFT_TOLERANCE_S &&
          hostDrift < togetherRewindThresholdSec;
        if (!hostAheadRaw) {
          hostSlowdownTrackerRef.current = null;
        } else if (newestReportAt > lastHostReportAtRef.current) {
          lastHostReportAtRef.current = newestReportAt;
          hostSlowdownTrackerRef.current = advanceDriftTracker(
            hostSlowdownTrackerRef.current,
            true,
            newestReportAt,
            minSpanMs,
          );
        }
        const hostAheadSustained = isDriftSustained(
          hostSlowdownTrackerRef.current,
          now,
          sustainedMs,
          minSamples,
        );
        const shouldSlowdown =
          togetherSlowOnDesync &&
          ((hostAheadRaw && (hostSlowdownActiveRef.current || hostAheadSustained)) ||
            (anyGuestBuffering && hostDrift > 0.5));

        if (shouldSlowdown) {
          const slowRate = baseRate * SYNC_SLOWDOWN_RATE;
          if (Math.abs(rateRef.current - slowRate) > 0.005) {
            applySyncRate(b, slowRate, baseRate, true);
            hostSlowdownActiveRef.current = true;
            console.info(
              `[together] host-slowdown to ${slowRate.toFixed(3)} (drift ${hostDrift.toFixed(2)}s)`,
            );
          }
        } else if (hostSlowdownActiveRef.current) {
          if (hostDrift <= SYNC_DRIFT_CONVERGED_S && !anyGuestBuffering) {
            applySyncRate(b, baseRate, baseRate, false);
            hostSlowdownActiveRef.current = false;
            hostSlowdownClearUntilRef.current = now + 600;
            hostSlowdownTrackerRef.current = null;
            console.info(`[together] host-slowdown converged (drift ${hostDrift.toFixed(2)}s)`);
          }
        }
      } else {
        hostSlowdownTrackerRef.current = null;
        if (hostSlowdownActiveRef.current && b) {
          applySyncRate(b, baseRate, baseRate, false);
          hostSlowdownActiveRef.current = false;
          hostSlowdownClearUntilRef.current = now + 600;
          hostBehindSinceRef.current = null;
        }
      }

      publishState({
        mediaId: src.meta.id,
        mediaTitle: src.meta.name ?? null,
        episode: src.episode
          ? { season: src.episode.season, episode: src.episode.episode, name: src.episode.name }
          : null,
        posterUrl: src.meta.poster ?? null,
        positionSeconds: pos,
        playing: status === "playing",
        buffering: isBuffering || undefined,
        speed: baseRate,
        source: hostSourceRef.current ?? undefined,
        guestPick: guestPickRef.current || undefined,
        guestControl: guestControlRef ? guestControlRef.current : undefined,
        doSeek: isHostJump || now < hostSeekGraceUntilRef.current ? true : undefined,
      });
    };
    tick();
    const id = window.setInterval(tick, HOST_HEARTBEAT_MS);
    return () => window.clearInterval(id);
  }, [
    inRoom,
    isHost,
    hasStarted,
    resumeReady,
    publishState,
    src.meta.id,
    src.meta.name,
    src.meta.poster,
    src.episode,
    cast,
    togetherSlowOnDesync,
    togetherRewindThresholdSec,
    roomSnapshot.participants,
    clientId,
  ]);

  const seekSeqRef = useRef<Map<string, number>>(new Map());
  const pendingSeekRef = useRef<number | null>(null);
  const seekApplyTimerRef = useRef<number | null>(null);
  const clearPendingSeek = () => {
    if (seekApplyTimerRef.current != null) {
      window.clearTimeout(seekApplyTimerRef.current);
      seekApplyTimerRef.current = null;
    }
    pendingSeekRef.current = null;
  };
  useEffect(() => {
    if (inRoom && isHost) return;
    clearPendingSeek();
  }, [inRoom, isHost]);
  useEffect(() => clearPendingSeek, []);
  useEffect(() => {
    if (!inRoom || !isHost) return;
    const applySeek = (pos: number) => {
      const b = bridgeRef.current;
      if (!b || durationRef.current <= 0) return;
      const st = statusRef.current;
      if (st === "ended" || st === "error" || st === "idle") return;
      const targetPos = Math.max(0, Math.min(pos, durationRef.current - 1));
      b.seek(targetPos);
      notifyHostSeek(targetPos);
    };
    const fireTimer = () => {
      seekApplyTimerRef.current = null;
      const pos = pendingSeekRef.current;
      pendingSeekRef.current = null;
      if (pos == null) return;
      if (!inRoomRef.current || !isHostRef.current) return;
      applySeek(pos);
    };
    const flushPending = () => {
      if (seekApplyTimerRef.current != null) {
        window.clearTimeout(seekApplyTimerRef.current);
        seekApplyTimerRef.current = null;
      }
      const pos = pendingSeekRef.current;
      pendingSeekRef.current = null;
      if (pos != null) applySeek(pos);
    };
    const off = onIncomingCommand((from, command) => {
      if (cast?.activeRef.current) return;
      const b = bridgeRef.current;
      if (!b) return;
      if (command.action === "report") {
        const receivedAt = Date.now();
        const rawRtt =
          typeof command.rtt === "number" && Number.isFinite(command.rtt) && command.rtt > 0
            ? command.rtt
            : null;
        let transit = 0;
        if (rawRtt != null && rawRtt <= 10_000) {
          const prevRttWin = guestRttWindowsRef.current.get(from) ?? null;
          const { win: rttWin, min: minRtt } = pushMinWindow(prevRttWin, rawRtt, receivedAt);
          guestRttWindowsRef.current.set(from, rttWin);
          transit = Math.min(1000, minRtt / 2);
        } else {
          const prevRttWin = guestRttWindowsRef.current.get(from) ?? null;
          if (prevRttWin) {
            transit = Math.min(1000, Math.min(prevRttWin.currentMin, prevRttWin.prevMin) / 2);
          }
        }
        const arrivalEst = receivedAt - transit;
        let sentLocalAt = arrivalEst;
        if (typeof command.updatedAt === "number" && Number.isFinite(command.updatedAt)) {
          const prevWin = guestClockWindowsRef.current.get(from) ?? null;
          const { win, min: minRawOffset } = pushMinWindow(
            prevWin,
            receivedAt - command.updatedAt,
            receivedAt,
          );
          guestClockWindowsRef.current.set(from, win);
          const estimated = Math.min(arrivalEst, command.updatedAt + minRawOffset - transit);
          sentLocalAt = Math.max(receivedAt - 30_000, estimated);
        }
        guestReportsRef.current.set(from, { ...command, receivedAt, sentLocalAt });
        return;
      }
      if (guestControlRef && !guestControlRef.current) {
        return;
      }
      if (
        statusRef.current === "ended" ||
        statusRef.current === "error" ||
        statusRef.current === "idle"
      ) {
        return;
      }
      if (command.action === "play") {
        flushPending();
        if (!hasStartedRef.current) {
          setHasStarted(true);
          startRoom?.();
          suppressOutgoingFor(0);
        }
        b.play().catch(() => {});
        notifyHostPlayPause(true);
      } else if (command.action === "pause") {
        flushPending();
        b.pause();
        notifyHostPlayPause(false);
      } else if (command.action === "seek") {
        if (durationRef.current <= 0) return;
        hostSeekGraceUntilRef.current = Date.now() + 5000;
        hostBehindSinceRef.current = null;
        hostSlowdownTrackerRef.current = null;
        if (hostSlowdownActiveRef.current) {
          const base = hostBaseRateRef.current || 1;
          applySyncRate(b, base, base, false);
          hostSlowdownActiveRef.current = false;
          hostSlowdownClearUntilRef.current = Date.now() + 600;
        }
        if (typeof command.seq === "number") {
          const last = seekSeqRef.current.get(from);
          if (last != null && command.seq <= last) return;
          seekSeqRef.current.set(from, command.seq);
        }
        pendingSeekRef.current = command.positionSeconds;
        if (seekApplyTimerRef.current != null) window.clearTimeout(seekApplyTimerRef.current);
        seekApplyTimerRef.current = window.setTimeout(fireTimer, SEEK_APPLY_DEBOUNCE_MS);
      }
    });
    return off;
  }, [inRoom, isHost, onIncomingCommand, bridgeRef, cast]);

  const pendingHeartbeatRef = useRef<SyncState | null>(null);
  const coalesceTimerRef = useRef<number | null>(null);
  const lastIncomingRateRef = useRef(1);
  const lastIncomingBufferingRef = useRef(false);

  useEffect(() => {
    if (!inRoom) return;
    const clearCoalesce = () => {
      if (coalesceTimerRef.current != null) {
        if (typeof window !== "undefined" && typeof window.clearTimeout === "function") {
          window.clearTimeout(coalesceTimerRef.current);
        }
        coalesceTimerRef.current = null;
      }
      pendingHeartbeatRef.current = null;
    };

    const processIncomingState = (state: SyncState) => {
      if (cast?.activeRef.current) return;
      const b = bridgeRef.current;
      if (!b) return;
      const curSrc = srcRef.current;
      if (isDifferentMedia(state, curSrc)) {
        setForeignNotice({ title: state.mediaTitle, from: state.updatedBy });
        return;
      }
      if (!state.mediaId) return;

      const curSnap = snapRef.current;
      const isFrameReady =
        curSnap.firstFrameReady !== undefined
          ? Boolean(curSnap.firstFrameReady || selfFrameReadyRef.current)
          : selfFrameReadyRef.current
            ? true
            : curSnap.status === "playing";
      if (
        curSnap.status === "loading" ||
        curSnap.status === "idle" ||
        curSnap.status === "error" ||
        curSnap.status === "ended" ||
        durationRef.current <= 0 ||
        !isFrameReady
      ) {
        if (state.playing && curSnap.status === "loading") {
          b.play().catch(() => {});
        }
        return;
      }

      const now = Date.now();
      if (guestSeekGraceRef.current) {
        if (now < guestSeekGraceRef.current.until) {
          if (Math.abs(state.positionSeconds - guestSeekGraceRef.current.targetPos) <= 5.0) {
            guestSeekGraceRef.current = null;
          } else {
            return;
          }
        } else {
          guestSeekGraceRef.current = null;
        }
      }

      if (guestPlayGraceRef.current) {
        if (now < guestPlayGraceRef.current.until) {
          if (state.playing === guestPlayGraceRef.current.playing) {
            guestPlayGraceRef.current = null;
          }
        } else {
          guestPlayGraceRef.current = null;
        }
      }

      const prevIncomingRate = lastIncomingRateRef.current;
      const rate = syncRate(state);
      const hostRateChanged = Math.abs(rate - prevIncomingRate) > 0.005;
      lastIncomingRateRef.current = rate;
      lastIncomingBufferingRef.current = Boolean(state.buffering);
      const isFirstSync = !initialSyncDoneRef.current;
      initialSyncDoneRef.current = true;
      if (hostRateChanged) {
        onSpeedFeedbackRef.current?.(rate, "manual");
      }
      const isPlaying = curSnap.status === "playing";
      const playStateChanged = state.playing !== isPlaying;

      const livePos = getPlaybackPosition();
      const expectedPos = syncExpectedPosition(state, durationRef.current);
      const target = syncTarget(state, durationRef.current);

      const signedDrift = livePos - expectedPos;
      const absDrift = Math.abs(signedDrift);

      // Check settlement of post-seek buffer
      const nearEof = durationRef.current > 0 && livePos >= durationRef.current - 5;
      if (
        syncCatchUpRef.current &&
        ((isPlaying && !bufferingRef.current && (getPlaybackBuffered() >= 2.0 || nearEof)) ||
          (syncCatchUpUntilRef.current > 0 && now >= syncCatchUpUntilRef.current))
      ) {
        syncCatchUpRef.current = false;
        syncCatchUpUntilRef.current = 0;
      }

      const sustainedMs = SYNC_SUSTAINED_DRIFT_MS ?? 3000;
      const minSamples = SYNC_SUSTAINED_MIN_SAMPLES ?? 2;
      const minSpanMs = SYNC_SUSTAINED_MIN_SPAN_MS ?? 800;
      const bothPaused = !state.playing && !isPlaying;
      const largeJump = absDrift >= SYNC_SEEK_JUMP_S;

      // Track sustained drift symmetrically in both directions
      const canAccumulateBehind =
        signedDrift < -SYNC_DRIFT_TOLERANCE_S &&
        !state.buffering &&
        (isPlaying || bothPaused) &&
        ((!bufferingRef.current && !syncCatchUpRef.current) || largeJump) &&
        now >= behindResetUntilRef.current;
      behindTrackerRef.current = advanceDriftTracker(
        behindTrackerRef.current,
        canAccumulateBehind,
        now,
        minSpanMs,
      );

      const canAccumulateAhead =
        signedDrift > SYNC_DRIFT_TOLERANCE_S &&
        !state.buffering &&
        (isPlaying || bothPaused) &&
        ((!bufferingRef.current && !syncCatchUpRef.current) || largeJump) &&
        now >= aheadResetUntilRef.current;
      aheadTrackerRef.current = advanceDriftTracker(
        aheadTrackerRef.current,
        canAccumulateAhead,
        now,
        minSpanMs,
      );

      if (bufferingRef.current && !largeJump) {
        behindResetUntilRef.current = now + 3000;
        aheadResetUntilRef.current = now + 3000;
      }

      const aheadSustained = isDriftSustained(
        aheadTrackerRef.current,
        now,
        sustainedMs,
        minSamples,
      );

      // 1. Smooth speed catch-up (Syncplay-style)
      // Only slow down when ahead (signedDrift > SYNC_DRIFT_TOLERANCE_S).
      // Never speed up above normal rate when lagging behind! Lag is absorbed by the host slowing down/rewinding.
      if (togetherSlowOnDesync && state.playing && isPlaying) {
        const keepOrStartSlowdown =
          signedDrift > SYNC_DRIFT_TOLERANCE_S &&
          absDrift < togetherRewindThresholdSec &&
          (syncSpeedAdjustedRef.current === 1 || aheadSustained);
        const stayInHysteresis =
          syncSpeedAdjustedRef.current === 1 &&
          signedDrift > SYNC_DRIFT_CONVERGED_S &&
          absDrift < togetherRewindThresholdSec;

        if (keepOrStartSlowdown || stayInHysteresis) {
          const slowRate = rate * SYNC_SLOWDOWN_RATE;
          if (Math.abs(rateRef.current - slowRate) > 0.005 || hostRateChanged) {
            console.info(
              `[together] speed-adjust slow down to ${slowRate.toFixed(3)} (drift ${signedDrift.toFixed(2)}s)`,
            );
            applySyncRate(b, slowRate, rate, true);
          }
          syncSpeedAdjustedRef.current = 1;
        } else {
          if (syncSpeedAdjustedRef.current === 1) {
            console.info(
              `[together] speed-adjust restored to ${rate.toFixed(3)} (drift ${signedDrift.toFixed(2)}s)`,
            );
            applySyncRate(b, rate, rate, false);
            syncSpeedAdjustedRef.current = 0;
            hostSlowdownClearUntilRef.current = now + 600;
          } else if (Math.abs(rate - rateRef.current) > 0.005 || hostRateChanged) {
            applySyncRate(b, rate, rate, false);
          }
        }
      } else if (!state.playing || !isPlaying) {
        if (syncSpeedAdjustedRef.current !== 0) {
          applySyncRate(b, rate, rate, false);
          syncSpeedAdjustedRef.current = 0;
          hostSlowdownClearUntilRef.current = now + 600;
        } else if (Math.abs(rate - rateRef.current) > 0.005 || hostRateChanged) {
          applySyncRate(b, rate, rate, false);
        }
      } else if (Math.abs(rate - rateRef.current) > 0.005 || hostRateChanged) {
        if (syncSpeedAdjustedRef.current !== 0) {
          hostSlowdownClearUntilRef.current = now + 600;
        }
        syncSpeedAdjustedRef.current = 0;
        applySyncRate(b, rate, rate, false);
      }

      // 2. Hard seek check:
      // While still settling after a seek, block hard seeks unless explicit doSeek or big jump
      if (syncCatchUpRef.current && state.doSeek !== true && absDrift < SYNC_SEEK_JUMP_S) {
        if (!guestPlayGraceRef.current || now >= guestPlayGraceRef.current.until) {
          if (state.playing && !isPlaying) b.play().catch(() => {});
          if (!state.playing && isPlaying) b.pause();
        }
        return;
      }

      const forwardSeekThreshold =
        state.doSeek === true
          ? togetherRewindThresholdSec
          : Math.max(togetherRewindThresholdSec + 1, 5);
      const effectiveThreshold =
        signedDrift < 0 ? forwardSeekThreshold : togetherRewindThresholdSec;

      const sustainedBehind =
        !state.buffering &&
        isDriftSustained(behindTrackerRef.current, now, sustainedMs, minSamples);
      const sustainedAhead = isDriftSustained(
        aheadTrackerRef.current,
        now,
        sustainedMs,
        minSamples,
      );
      const driftEligible =
        state.doSeek === true ||
        isFirstSync ||
        (signedDrift >= 0 ? sustainedAhead : sustainedBehind);
      const driftRequiresHardSeek = absDrift >= effectiveThreshold && driftEligible;

      const playStateRequiresSeek =
        playStateChanged && (togetherSyncOnPause || absDrift >= effectiveThreshold);

      const shouldSeek = driftRequiresHardSeek || playStateRequiresSeek;

      if (shouldSeek) {
        const inCooldown =
          now - lastSeekAtRef.current < SYNC_SEEK_COOLDOWN_MS &&
          absDrift < SYNC_SEEK_JUMP_S &&
          state.doSeek !== true;
        const isDuplicateSeek =
          lastSeekTargetRef.current != null &&
          now - lastSeekAtRef.current < 300 &&
          Math.abs(lastSeekTargetRef.current - target) < 0.5;
        if (
          !inCooldown &&
          !isDuplicateSeek &&
          (!bufferingRef.current || absDrift >= SYNC_SEEK_JUMP_S || state.doSeek === true)
        ) {
          console.info(
            `[together] hard-seek to ${target.toFixed(2)}s (drift ${signedDrift.toFixed(2)}s, doSeek: ${state.doSeek === true})`,
          );
          b.seek(target);
          lastSeekAtRef.current = now;
          lastSeekTargetRef.current = target;
          if (syncSpeedAdjustedRef.current !== 0) {
            applySyncRate(b, rate, rate, false);
            syncSpeedAdjustedRef.current = 0;
            hostSlowdownClearUntilRef.current = now + 600;
          }
          behindTrackerRef.current = null;
          aheadTrackerRef.current = null;
          behindResetUntilRef.current = now + 3000;
          aheadResetUntilRef.current = now + 3000;
          syncCatchUpRef.current = true;
          syncCatchUpUntilRef.current = now + 6000;
        }
      }

      if (!guestPlayGraceRef.current || now >= guestPlayGraceRef.current.until) {
        if (state.playing && !isPlaying) b.play().catch(() => {});
        if (!state.playing && isPlaying) b.pause();
      }
    };

    const off = onIncomingState((state) => {
      if (state.updatedBy === clientId) return;
      if (cast?.activeRef.current) return;
      if (!bridgeRef.current) return;
      const curSrc = srcRef.current;
      if (isDifferentMedia(state, curSrc)) {
        clearCoalesce();
        setForeignNotice({ title: state.mediaTitle, from: state.updatedBy });
        return;
      }
      if (!state.mediaId) return;
      const now = Date.now();
      if (lastAppliedStateAtRef.current > now + 5_000) {
        lastAppliedStateAtRef.current = 0;
      }
      if (state.updatedAt < lastAppliedStateAtRef.current) return;
      lastAppliedStateAtRef.current = state.updatedAt;

      const curSnap = snapRef.current;
      const isFrameReady =
        curSnap.firstFrameReady !== undefined
          ? Boolean(curSnap.firstFrameReady || selfFrameReadyRef.current)
          : selfFrameReadyRef.current
            ? true
            : curSnap.status === "playing";
      const canCoalesce = typeof window !== "undefined" && typeof window.setTimeout === "function";
      const rate = syncRate(state);
      const isPlaying = curSnap.status === "playing";
      const isRoutineHeartbeat =
        canCoalesce &&
        initialSyncDoneRef.current &&
        state.doSeek !== true &&
        curSnap.status !== "loading" &&
        curSnap.status !== "idle" &&
        curSnap.status !== "error" &&
        curSnap.status !== "ended" &&
        durationRef.current > 0 &&
        isFrameReady &&
        state.playing === isPlaying &&
        Boolean(state.buffering) === Boolean(lastIncomingBufferingRef.current) &&
        Math.abs(rate - lastIncomingRateRef.current) <= 0.005;

      if (isRoutineHeartbeat) {
        pendingHeartbeatRef.current = state;
        if (coalesceTimerRef.current == null) {
          const coalesceMs = SYNC_BURST_COALESCE_MS ?? 80;
          let fired = false;
          const timerId = window.setTimeout(() => {
            fired = true;
            coalesceTimerRef.current = null;
            const latest = pendingHeartbeatRef.current;
            pendingHeartbeatRef.current = null;
            if (latest) processIncomingState(latest);
          }, coalesceMs);
          coalesceTimerRef.current = fired ? null : timerId;
        }
        return;
      }

      clearCoalesce();
      processIncomingState(state);
    });

    return () => {
      clearCoalesce();
      lastIncomingRateRef.current = 1;
      lastIncomingBufferingRef.current = false;
      off();
    };
  }, [
    inRoom,
    onIncomingState,
    clientId,
    src.url,
    mediaKey,
    suppressOutgoingFor,
    snap.status,
    snap.durationSec,
    snap.firstFrameReady,
    cast,
    togetherSlowOnDesync,
    togetherRewindThresholdSec,
    togetherSyncOnPause,
  ]);

  useEffect(() => {
    if (!inRoom || !cast) return;
    return onIncomingState((state) => {
      if (state.updatedBy === clientId) return;
      if (!cast.activeRef.current) return;
      if (!state.mediaId) return;
      if (isDifferentMedia(state, src)) {
        setForeignNotice({ title: state.mediaTitle, from: state.updatedBy });
        return;
      }
      if (state.updatedAt < lastAppliedStateAtRef.current) return;
      lastAppliedStateAtRef.current = state.updatedAt;
      const expectedPos = syncExpectedPosition(state, durationRef.current);
      const target = syncTarget(state, durationRef.current);
      const playing = cast.isPlaying();
      const drift = Math.abs(cast.getPosition() - expectedPos);
      const playStateChanged = state.playing !== playing;
      const driftTooBig = drift >= togetherRewindThresholdSec;
      if (!playStateChanged && !driftTooBig) return;
      if (
        !playStateChanged &&
        drift < SYNC_SEEK_JUMP_S &&
        Date.now() - lastSeekAtRef.current < SYNC_SEEK_COOLDOWN_MS
      ) {
        return;
      }
      const shouldCastSeek =
        driftTooBig || (playStateChanged && (togetherSyncOnPause || driftTooBig));
      suppressOutgoingFor(SYNC_SUPPRESS_MS);
      if (shouldCastSeek) {
        void cast.seek(target);
        lastSeekAtRef.current = Date.now();
      }
      if (state.playing && !playing) void cast.play();
      if (!state.playing && playing) void cast.pause();
    });
  }, [
    inRoom,
    cast,
    onIncomingState,
    clientId,
    mediaKey,
    suppressOutgoingFor,
    setForeignNotice,
    togetherRewindThresholdSec,
    togetherSyncOnPause,
  ]);

  useEffect(() => {
    if (!inRoom || !isHost || !cast) return;
    const publishCast = () => {
      if (!cast.activeRef.current) return;
      const pos = cast.getPosition();
      const playing = cast.isPlaying();
      if (durationRef.current <= 0) return;
      if (pos <= 0 && playing) return;
      publishedRef.current = {
        status: playing ? "playing" : "paused",
        positionSec: pos,
        at: Date.now(),
      };
      publishState({
        mediaId: src.meta.id,
        mediaTitle: src.meta.name ?? null,
        episode: src.episode
          ? { season: src.episode.season, episode: src.episode.episode, name: src.episode.name }
          : null,
        posterUrl: src.meta.poster ?? null,
        positionSeconds: pos,
        playing,
        source: hostSourceRef.current ?? undefined,
        guestPick: guestPickRef.current || undefined,
      });
    };
    publishCast();
    const id = window.setInterval(publishCast, 3000);
    return () => window.clearInterval(id);
  }, [
    inRoom,
    isHost,
    cast,
    publishState,
    src.meta.id,
    src.meta.name,
    src.meta.poster,
    src.episode,
  ]);

  useEffect(() => {
    selfFrameReadyRef.current = false;
    markReady(false);
    return () => {
      selfFrameReadyRef.current = false;
      if (inRoomRef.current) markReady(false);
    };
  }, [src.url, mediaKey, inRoom, markReady, selfFrameReadyRef]);
  useEffect(() => {
    if (!inRoom || !resumeReady) return;
    if (!isHost && roomSnapshot.syncState && isDifferentMedia(roomSnapshot.syncState, src)) {
      return;
    }
    if (selfFrameReadyRef.current) {
      if (
        !hasStarted ||
        (roomSnapshot.started &&
          roomSnapshot.syncState &&
          !isDifferentMedia(roomSnapshot.syncState, src))
      ) {
        const self = roomSnapshot.participants.find((p) => p.id === clientId);
        if (self && self.ready === false) {
          markReady(true);
        }
      }
      return;
    }
    const isFirstFrameReady =
      snap.firstFrameReady !== undefined ? Boolean(snap.firstFrameReady) : true;
    if (
      snap.videoWidth > 0 &&
      snap.videoHeight > 0 &&
      snap.durationSec > 0 &&
      snap.status !== "loading" &&
      snap.status !== "idle" &&
      isFirstFrameReady
    ) {
      selfFrameReadyRef.current = true;
      markReady(true);
    }
  }, [
    inRoom,
    resumeReady,
    isHost,
    hasStarted,
    roomSnapshot.started,
    roomSnapshot.syncState,
    src,
    snap.videoWidth,
    snap.videoHeight,
    snap.durationSec,
    snap.status,
    snap.firstFrameReady,
    markReady,
    selfFrameReadyRef,
    roomSnapshot.participants,
    clientId,
  ]);

  useEffect(() => {
    const startedForCurrentMedia =
      roomSnapshot.started &&
      !!roomSnapshot.syncState &&
      !isDifferentMedia(roomSnapshot.syncState, src);
    if (!inRoom || hasStarted || (!isHost && startedForCurrentMedia)) return;
    const seed = roomSnapshot.syncState;
    const hostId = roomSnapshot.hostClientId;
    const isReady = Boolean(snap.firstFrameReady || selfFrameReadyRef.current);
    if (
      !isHost &&
      seed &&
      !isDifferentMedia(seed, src) &&
      !seed.playing &&
      !!hostId &&
      seed.updatedBy === hostId &&
      snap.durationSec > 0 &&
      snap.status !== "loading" &&
      isReady &&
      Math.abs(getPlaybackPosition() - seed.positionSeconds) > 1.5
    ) {
      const safeTarget =
        seed.positionSeconds >= Math.max(0, snap.durationSec - 20) ? 0 : seed.positionSeconds;
      const now = Date.now();
      if (
        guestSeekGraceRef.current &&
        now < guestSeekGraceRef.current.until &&
        Math.abs(safeTarget - guestSeekGraceRef.current.targetPos) > 5.0
      ) {
        if (snap.status === "playing") bridgeRef.current?.pause();
        return;
      }
      const isDuplicateSeek =
        lastSeekTargetRef.current != null &&
        now - lastSeekAtRef.current < 300 &&
        Math.abs(lastSeekTargetRef.current - safeTarget) < 0.5;
      if (!isDuplicateSeek) {
        lastSeekAtRef.current = now;
        lastSeekTargetRef.current = safeTarget;
        bridgeRef.current?.seek(safeTarget);
      }
    }
    if (snap.status === "playing") bridgeRef.current?.pause();
  }, [
    inRoom,
    hasStarted,
    snap.status,
    snap.durationSec,
    snap.firstFrameReady,
    isHost,
    roomSnapshot.started,
    roomSnapshot.syncState,
    roomSnapshot.hostClientId,
    src,
  ]);

  useEffect(() => {
    lobbySeededRef.current = false;
    lastLobbySeedPosRef.current = null;
  }, [src.url, mediaKey]);
  useEffect(() => {
    if (!inRoom || !isHost || hasStarted || !resumeReady) return;
    if (snap.status === "error" || snap.status === "ended" || snap.status === "idle") return;
    if (snap.durationSec <= 0) return;
    const now = Date.now();
    const pendingSeekTarget =
      hostPendingSeekRef.current && now < hostPendingSeekRef.current.until
        ? hostPendingSeekRef.current.targetPos
        : null;
    const rawPos = pendingSeekTarget ?? getPlaybackPosition();
    const effectivePos =
      pendingSeekTarget != null || hostExplicitSeekRef.current || rawPos > 0.5
        ? rawPos
        : Math.max(0, resolvedStartSecRef.current ?? 0);
    const safePos =
      Number.isFinite(effectivePos) &&
      effectivePos >= 0 &&
      effectivePos < Math.max(0, snap.durationSec - 20)
        ? effectivePos
        : 0;
    if (
      lobbySeededRef.current &&
      lastLobbySeedPosRef.current != null &&
      Math.abs(safePos - lastLobbySeedPosRef.current) <= 1.5
    ) {
      return;
    }
    lobbySeededRef.current = true;
    lastLobbySeedPosRef.current = safePos;
    publishState({
      mediaId: src.meta.id,
      mediaTitle: src.meta.name ?? null,
      episode: src.episode
        ? { season: src.episode.season, episode: src.episode.episode, name: src.episode.name }
        : null,
      posterUrl: src.meta.poster ?? null,
      positionSeconds: safePos,
      playing: false,
      speed: rateRef.current,
      source: hostSourceRef.current ?? undefined,
      guestPick: guestPickRef.current || undefined,
      guestControl: guestControlRef ? guestControlRef.current : undefined,
    });
  }, [
    inRoom,
    isHost,
    hasStarted,
    resumeReady,
    resolvedStartSec,
    snap.status,
    snap.durationSec,
    snap.positionSec,
    publishState,
    src.meta.id,
    src.meta.name,
    src.meta.poster,
    src.episode,
  ]);

  useEffect(() => {
    if (!inRoom || isHost || hasStarted) return;
    if (
      roomSnapshot.started &&
      roomSnapshot.syncState &&
      !isDifferentMedia(roomSnapshot.syncState, src)
    ) {
      setHasStarted(true);
    }
  }, [inRoom, isHost, hasStarted, roomSnapshot.started, roomSnapshot.syncState, src]);

  useEffect(() => {
    initialSyncDoneRef.current = false;
  }, [src.url, mediaKey, inRoom]);
  useEffect(() => {
    if (!inRoom || isHost || !hasStarted || initialSyncDoneRef.current) return;
    const state = roomSnapshot.syncState;
    if (!state?.mediaId || isDifferentMedia(state, src)) return;
    const curSnap = snapRef.current;
    const isReady =
      curSnap.firstFrameReady !== undefined
        ? Boolean(curSnap.firstFrameReady || selfFrameReadyRef.current)
        : selfFrameReadyRef.current
          ? true
          : curSnap.status === "playing";
    if (
      curSnap.status === "loading" ||
      curSnap.status === "idle" ||
      curSnap.status === "error" ||
      curSnap.status === "ended" ||
      durationRef.current <= 0 ||
      !isReady
    ) {
      return;
    }
    const b = bridgeRef.current;
    if (!b) return;
    initialSyncDoneRef.current = true;
    const target = syncTarget(state, durationRef.current);
    suppressOutgoingFor(SYNC_SUPPRESS_MS);
    const initialRate = syncRate(state);
    lastIncomingRateRef.current = initialRate;
    lastIncomingBufferingRef.current = Boolean(state.buffering);
    console.info(`[together] initial-sync to ${target.toFixed(2)}s (rate ${initialRate})`);
    applySyncRate(b, initialRate, initialRate, false);
    const now = Date.now();
    lastSeekAtRef.current = now;
    syncCatchUpRef.current = true;
    syncCatchUpUntilRef.current = now + 6000;
    b.seek(target);
    if (state.playing) b.play().catch(() => {});
    else b.pause();
  }, [
    inRoom,
    isHost,
    hasStarted,
    roomSnapshot.syncState,
    src.url,
    mediaKey,
    suppressOutgoingFor,
    snap.status,
    snap.durationSec,
    snap.firstFrameReady,
  ]);

  useEffect(() => {
    if (!inRoom || isHost || !hasStarted) return;
    if (!sendCommand) return;
    const reportState = () => {
      const curSnap = snapRef.current;
      const isReady = Boolean(curSnap.firstFrameReady || selfFrameReadyRef.current);
      if (!initialSyncDoneRef.current || durationRef.current <= 0 || !isReady) return;
      sendCommand({
        action: "report",
        positionSeconds: getPlaybackPosition(),
        playing: statusRef.current === "playing",
        buffering: bufferingRef.current === true,
        mediaId: src.meta.id,
        episode: src.episode ? { season: src.episode.season, episode: src.episode.episode } : null,
        updatedAt: Date.now(),
      });
    };
    reportState();
    const id = window.setInterval(reportState, HOST_HEARTBEAT_MS);
    return () => window.clearInterval(id);
  }, [
    inRoom,
    isHost,
    hasStarted,
    sendCommand,
    src.meta.id,
    src.episode,
    snap.firstFrameReady,
    selfFrameReadyRef,
  ]);

  useEffect(() => {
    if (!inRoom || isHost || !hasStarted) return;
    if (!snap.buffering) return;
    const isReady = Boolean(snap.firstFrameReady || selfFrameReadyRef.current);
    if (!sendCommand || !initialSyncDoneRef.current || durationRef.current <= 0 || !isReady) return;
    sendCommand({
      action: "report",
      positionSeconds: getPlaybackPosition(),
      playing: statusRef.current === "playing",
      buffering: true,
      mediaId: src.meta.id,
      episode: src.episode ? { season: src.episode.season, episode: src.episode.episode } : null,
      updatedAt: Date.now(),
    });
  }, [
    inRoom,
    isHost,
    hasStarted,
    sendCommand,
    snap.buffering,
    src.meta.id,
    src.episode,
    snap.firstFrameReady,
    selfFrameReadyRef,
  ]);

  useEffect(() => {
    if (!inRoom) return;
    const isReady = Boolean(snap.firstFrameReady || selfFrameReadyRef.current);
    if (durationRef.current <= 0 || !isReady) {
      prevAudioIdRef.current = selectedAudioId;
      prevSubIdRef.current = selectedSubId;
      return;
    }
    const audioChanged =
      prevAudioIdRef.current !== undefined && prevAudioIdRef.current !== selectedAudioId;
    const subChanged = prevSubIdRef.current !== undefined && prevSubIdRef.current !== selectedSubId;

    prevAudioIdRef.current = selectedAudioId;
    prevSubIdRef.current = selectedSubId;

    if (audioChanged) {
      console.info(
        `[together] track-switch-grace (audio: ${selectedAudioId}, sub: ${selectedSubId})`,
      );
      const now = Date.now();
      behindResetUntilRef.current = now + 4000;
      aheadResetUntilRef.current = now + 4000;
      behindTrackerRef.current = null;
      aheadTrackerRef.current = null;
      syncCatchUpRef.current = true;
      syncCatchUpUntilRef.current = now + 4000;
      if (!isHost && sendCommand && (initialSyncDoneRef.current || hasStarted)) {
        sendCommand({
          action: "report",
          positionSeconds: getPlaybackPosition(),
          playing: statusRef.current === "playing",
          buffering: true,
          mediaId: src.meta.id,
          episode: src.episode
            ? { season: src.episode.season, episode: src.episode.episode }
            : null,
          updatedAt: now,
        });
      }
    } else if (subChanged) {
      const now = Date.now();
      behindResetUntilRef.current = now + 2000;
      aheadResetUntilRef.current = now + 2000;
      behindTrackerRef.current = null;
      aheadTrackerRef.current = null;
    }
  }, [
    inRoom,
    isHost,
    selectedAudioId,
    selectedSubId,
    snap.firstFrameReady,
    selfFrameReadyRef,
    sendCommand,
    src.meta.id,
    src.episode,
  ]);

  return {
    inRoomRef,
    isHostRef,
    initialSyncDoneRef,
    notifyHostPlayPause,
    notifyHostSeek,
    notifyGuestPlayPause,
    notifyGuestSeek,
    getHostEffectivePosition,
  };
}
