import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { PlayerBridge, PlayerSnapshot, TrackInfo } from "@/lib/player/bridge";
import { isLocalUrl } from "@/lib/player/local-url";
import { resetMpvSubtitleFpsForTransition } from "@/lib/player/mpv-properties";
import {
  adoptSecondarySubTrackId,
  getSecondarySubSelectionOrigin,
} from "@/lib/player/secondary-sub";
import { isImageSubTrack } from "@/lib/player/sub-format";
import {
  buildSubtitleTimingMediaKey,
  isAutoSyncScopeCurrent,
  runAfterSubtitleFpsReset,
} from "@/lib/player/subtitle-fps";
import type { Settings } from "@/lib/settings";
import { isDesktopTauri } from "@/lib/platform";
import { dwarn } from "@/lib/debug";
import {
  alignSubtitlesAgainstEmbedded,
  cancelSubtitleAutoSync,
  collectSameLanguageCandidates,
  prefetchEmbeddedSubtitles,
  resolveAutoSyncScope,
  trackAutoSyncKey,
  type AutoSyncCandidateScope,
  type AutoSyncReferenceKind,
  type AutoSyncTrigger,
  type SubtitleCandidateInput,
} from "@/lib/subtitles/autosync/embedded-sync";
import type { SubResult } from "@/lib/subtitles/types";
import type { PlayerSrc } from "@/lib/view";
import {
  buildFallbackPrimaryReferenceInput,
  buildRestoreMetadata,
  canPrefetchEmbeddedMedia,
  commitSyncedSubtitleTrack,
  EMPTY_APPLIED_STATE,
  isAutoSyncEligibleMedia,
  matchesCommittedSyncedTrack,
  normalizeTextSubFormat,
  normalizeUrlKey,
  resolveAutoSyncRunTarget,
  restoreRevertedSubtitleTrack,
  shouldResetAutoSyncOnTrackChange,
  summarizeDualAutoSyncNotice,
  type AppliedAutoSyncState,
  type AutoSyncRole,
  type AutoSyncScope,
  type DualAutoSyncSummary,
  type SlotAutoSyncSnapshot,
  type SlotAutoSyncStatus,
} from "./use-auto-sync.helpers";

export type AutoSyncStatus = SlotAutoSyncStatus;

export type AutoSyncHandle = {
  status: AutoSyncStatus;
  trigger: AutoSyncTrigger;
  offsetMs: number | null;
  secondaryOffsetMs?: number | null;
  scale: number | null;
  withinTolerance: boolean;
  canRevert: boolean;
  errorMessage: string | null;
  errorAction?: "run" | "revert";
  noticeSeq?: number;
  transitioningTrack?: boolean;
  syncedTarget?: "primary" | "secondary" | "both" | null;
  referenceKind?: AutoSyncReferenceKind | null;
  secondaryFailed?: boolean;
  noFitReason?: "incompatible" | null;
  run: () => void;
  cancel?: () => void;
  stop: () => void;
  revert: () => void;
  dismiss: () => void;
  suspendForManualTiming?: () => void;
};

export type LiveSyncSavedTrack = {
  source?: string | null;
  url?: string | null;
  format?: string | null;
  lang?: string | null;
  title?: string | null;
};

type SlotRuntime = {
  attempted: { mediaKey: string; keys: Set<string> };
  reverted: { mediaKey: string; keys: Set<string> };
  applied: AppliedAutoSyncState;
  activeRunId: string | null;
  activeDispose: (() => void) | null;
  revertToken: number;
  statusScope: AutoSyncScope | null;
  committingScope: AutoSyncScope | null;
  awaitingCommit: {
    mediaKey: string;
    deadlineMs: number;
    replacedTrackId?: string;
  } | null;
  awaitingRevert: {
    mediaKey: string;
    deadlineMs: number;
    replacedTrackId?: string;
  } | null;
  snapshot: SlotAutoSyncSnapshot;
};

const EMPTY_SLOT_SNAPSHOT: SlotAutoSyncSnapshot = {
  status: "idle",
  offsetMs: null,
  scale: null,
  withinTolerance: false,
  canRevert: false,
  errorMessage: null,
  errorAction: "run",
  referenceKind: null,
  noFitReason: null,
};

function createSlotRuntime(): SlotRuntime {
  return {
    attempted: { mediaKey: "", keys: new Set() },
    reverted: { mediaKey: "", keys: new Set() },
    applied: { ...EMPTY_APPLIED_STATE },
    activeRunId: null,
    activeDispose: null,
    revertToken: 0,
    statusScope: null,
    committingScope: null,
    awaitingCommit: null,
    awaitingRevert: null,
    snapshot: { ...EMPTY_SLOT_SNAPSHOT },
  };
}

function isSyncedTrack(t: { autoSynced?: boolean } | null | undefined): boolean {
  return t?.autoSynced === true;
}

function autoSyncMediaKey(src: PlayerSrc): string {
  return buildSubtitleTimingMediaKey({
    sourceUrl: src.url,
    mediaId: src.meta.id,
    season: src.episode?.season,
    episode: src.episode?.episode,
  });
}

function autoSyncRunKey(mediaKey: string, trackKey: string): string {
  return JSON.stringify([mediaKey, trackKey]);
}

function nextRunId(): string {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `autosync-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function activeTrackForRole(snap: PlayerSnapshot, role: AutoSyncRole): TrackInfo | null {
  return role === "secondary"
    ? (snap.subtitleTracks.find((t) => t.secondary) ?? null)
    : (snap.subtitleTracks.find((t) => t.selected) ?? null);
}

export function useAutoSync(params: {
  bridgeRef: RefObject<PlayerBridge | null>;
  src: PlayerSrc;
  snap: PlayerSnapshot;
  engine: "html5" | "mpv";
  settings: Settings;
  subtitlePreflightSettled: boolean;
  availableSubtitles: readonly SubResult[];
}): AutoSyncHandle & {
  suspendForManualTiming: () => void;
  secondaryPinnedId: string | null;
  secondaryTransitioningTrack: boolean;
  onLiveSyncPrimarySaved: (saved: LiveSyncSavedTrack) => void;
} {
  const { bridgeRef, src, snap, engine, settings, subtitlePreflightSettled, availableSubtitles } =
    params;

  const [summary, setSummary] = useState<DualAutoSyncSummary>(() =>
    summarizeDualAutoSyncNotice({
      primary: EMPTY_SLOT_SNAPSHOT,
      secondary: EMPTY_SLOT_SNAPSHOT,
      batchSlots: new Set(),
    }),
  );
  const [trigger, setTrigger] = useState<AutoSyncTrigger>("automatic");
  const [noticeSeq, setNoticeSeq] = useState(0);
  const [transitioningTrack, setTransitioningTrack] = useState(false);
  const [secondaryTransitioningTrack, setSecondaryTransitioningTrack] = useState(false);
  const [secondaryPinnedId, setSecondaryPinnedId] = useState<string | null>(null);

  const statusRef = useRef<AutoSyncStatus>("idle");
  statusRef.current = summary.status;

  const transitionTimerRef = useRef<Record<AutoSyncRole, number | null>>({
    primary: null,
    secondary: null,
  });

  const clearTransitionTimer = useCallback((role: AutoSyncRole) => {
    const id = transitionTimerRef.current[role];
    if (id != null) {
      window.clearTimeout(id);
      transitionTimerRef.current[role] = null;
    }
  }, []);

  const setRoleTransitioning = useCallback((role: AutoSyncRole, active: boolean) => {
    if (role === "secondary") {
      setSecondaryTransitioningTrack(active);
    } else {
      setTransitioningTrack(active);
    }
  }, []);

  const beginTrackTransition = useCallback(
    (role: AutoSyncRole) => {
      clearTransitionTimer(role);
      setRoleTransitioning(role, true);
    },
    [clearTransitionTimer, setRoleTransitioning],
  );

  const endTrackTransition = useCallback(
    (role: AutoSyncRole) => {
      clearTransitionTimer(role);
      setRoleTransitioning(role, false);
    },
    [clearTransitionTimer, setRoleTransitioning],
  );

  const scheduleTrackTransitionTimeout = useCallback(
    (role: AutoSyncRole) => {
      clearTransitionTimer(role);
      transitionTimerRef.current[role] = window.setTimeout(() => {
        transitionTimerRef.current[role] = null;
        setRoleTransitioning(role, false);
      }, 2100);
    },
    [clearTransitionTimer, setRoleTransitioning],
  );

  const slotsRef = useRef<Record<AutoSyncRole, SlotRuntime>>({
    primary: createSlotRuntime(),
    secondary: createSlotRuntime(),
  });
  const batchRef = useRef<{
    slots: Set<AutoSyncRole>;
    pending: Set<AutoSyncRole>;
    trigger: AutoSyncTrigger;
  }>({
    slots: new Set(),
    pending: new Set(),
    trigger: "automatic",
  });
  const prefetchedUrlRef = useRef<string | null>(null);
  const triggerRef = useRef<AutoSyncTrigger>("automatic");
  const manualTimingMediaRef = useRef<string | null>(null);
  const secondaryAlignedToPrimaryRef = useRef<{
    mediaKey: string;
    primaryTrackKey: string;
    preservedApplied: AppliedAutoSyncState | null;
  } | null>(null);

  const liveSnapRef = useRef(snap);
  const srcRef = useRef(src);
  const engineRef = useRef(engine);
  const settingsRef = useRef(settings);
  const availableSubsRef = useRef(availableSubtitles);

  liveSnapRef.current = snap;
  srcRef.current = src;
  engineRef.current = engine;
  settingsRef.current = settings;
  availableSubsRef.current = availableSubtitles;

  const publishSummary = useCallback((bumpNotice = false) => {
    const next = summarizeDualAutoSyncNotice({
      primary: slotsRef.current.primary.snapshot,
      secondary: slotsRef.current.secondary.snapshot,
      batchSlots: batchRef.current.slots,
    });
    statusRef.current = next.status;
    setSummary(next);
    if (bumpNotice) {
      setNoticeSeq((seq) => seq + 1);
    }
  }, []);

  const updateSlotSnapshot = useCallback(
    (
      role: AutoSyncRole,
      patch: Partial<SlotAutoSyncSnapshot>,
      options?: { settle?: boolean; bumpNotice?: boolean },
    ) => {
      const slot = slotsRef.current[role];
      slot.snapshot = { ...slot.snapshot, ...patch };
      let shouldBump = options?.bumpNotice === true;
      if (options?.settle) {
        batchRef.current.pending.delete(role);
        if (batchRef.current.pending.size === 0 && batchRef.current.slots.has(role)) {
          shouldBump = shouldBump || slot.snapshot.status !== "idle";
        }
      }
      publishSummary(shouldBump);
    },
    [publishSummary],
  );

  const selected = snap.subtitleTracks.find((t) => t.selected) ?? null;
  const selectedSynced = isSyncedTrack(selected);
  const selectedTrackKey = selected ? trackAutoSyncKey(selected) : null;

  const secondary = snap.subtitleTracks.find((t) => t.secondary) ?? null;
  const secondarySynced = isSyncedTrack(secondary);
  const secondaryTrackKey = secondary ? trackAutoSyncKey(secondary) : null;

  const mediaKey = autoSyncMediaKey(src);
  const baseEligible =
    settings.subtitleAutoSync === true &&
    subtitlePreflightSettled &&
    isAutoSyncEligibleMedia(src.url, snap.durationSec, src.isLive);

  const primaryReady = baseEligible && selected?.external === true && !selectedSynced;
  const secondaryReady = baseEligible && secondary?.external === true && !secondarySynced;

  const primaryRunKey =
    primaryReady && selectedTrackKey ? autoSyncRunKey(mediaKey, selectedTrackKey) : null;
  const secondaryRunKey =
    secondaryReady && secondaryTrackKey ? autoSyncRunKey(mediaKey, secondaryTrackKey) : null;

  const runWithSubtitleFpsReset = useCallback(
    (
      role: AutoSyncRole,
      action: () => void | Promise<void>,
      cancelled?: { current: boolean },
      isCurrent: () => boolean = () => true,
    ) =>
      runAfterSubtitleFpsReset(
        () =>
          role === "primary" && engineRef.current === "mpv"
            ? resetMpvSubtitleFpsForTransition()
            : Promise.resolve(),
        action,
        (error) => {
          dwarn("[auto-sync] subtitle FPS reset failed", error);
          if (!cancelled?.current) {
            updateSlotSnapshot(
              role,
              {
                status: "error",
                errorAction: "run",
                errorMessage: error instanceof Error ? error.message : String(error),
              },
              { settle: true, bumpNotice: true },
            );
          }
        },
        () => cancelled?.current !== true && isCurrent(),
      ),
    [updateSlotSnapshot],
  );

  const isCurrentAutoSyncScope = useCallback(
    (role: AutoSyncRole, scope: AutoSyncScope | null, bypassManualTiming = false) => {
      const curMediaKey = autoSyncMediaKey(srcRef.current);
      if (!bypassManualTiming && manualTimingMediaRef.current === curMediaKey) return false;
      const slot = slotsRef.current[role];
      if (
        scope != null &&
        slot.committingScope?.mediaKey === scope.mediaKey &&
        slot.committingScope?.trackId === scope.trackId
      ) {
        return scope.mediaKey === curMediaKey;
      }
      const currentTrack = activeTrackForRole(liveSnapRef.current, role);
      return isAutoSyncScopeCurrent(scope, {
        mediaKey: curMediaKey,
        trackId: currentTrack?.id ?? null,
        syncedTrack: isSyncedTrack(currentTrack),
      });
    },
    [],
  );

  const resetSlot = useCallback(
    (role: AutoSyncRole, clearPending = true) => {
      const slot = slotsRef.current[role];
      slot.revertToken += 1;
      slot.activeDispose?.();
      slot.activeDispose = null;
      slot.committingScope = null;
      slot.awaitingCommit = null;
      slot.awaitingRevert = null;
      slot.statusScope = null;
      slot.applied = { ...EMPTY_APPLIED_STATE };
      slot.snapshot = { ...EMPTY_SLOT_SNAPSHOT };
      endTrackTransition(role);
      if (role === "secondary") {
        setSecondaryPinnedId(null);
      }
      if (clearPending) {
        batchRef.current.pending.delete(role);
        batchRef.current.slots.delete(role);
      }
    },
    [endTrackTransition],
  );

  // Unmount cleanup cancels any active backend auto-sync tasks.
  useEffect(
    () => () => {
      for (const role of ["primary", "secondary"] as const) {
        const slot = slotsRef.current[role];
        slot.revertToken += 1;
        slot.activeDispose?.();
        slot.activeDispose = null;
        slot.committingScope = null;
        slot.awaitingCommit = null;
        slot.awaitingRevert = null;
        clearTransitionTimer(role);
      }
    },
    [clearTransitionTimer],
  );

  // Reset per-media caches & state whenever mediaKey changes.
  useEffect(() => {
    resetSlot("primary");
    resetSlot("secondary");
    batchRef.current = { slots: new Set(), pending: new Set(), trigger: "automatic" };
    secondaryAlignedToPrimaryRef.current = null;
    triggerRef.current = "automatic";
    setTrigger("automatic");
    publishSummary(false);
  }, [mediaKey, publishSummary, resetSlot]);

  // Cancel in-flight automatic analysis if the user turns off the setting before commit begins.
  useEffect(() => {
    if (settings.subtitleAutoSync !== false || triggerRef.current !== "automatic") return;
    let changed = false;
    for (const role of ["primary", "secondary"] as const) {
      const slot = slotsRef.current[role];
      if (slot.committingScope == null && slot.activeRunId != null) {
        slot.activeDispose?.();
        slot.activeDispose = null;
        slot.statusScope = null;
        slot.snapshot = { ...slot.snapshot, status: slot.applied.changed ? "synced" : "idle" };
        batchRef.current.pending.delete(role);
        changed = true;
      }
    }
    if (changed) publishSummary(false);
  }, [publishSummary, settings.subtitleAutoSync]);

  // Prefetch embedded MKV/MP4 subtitle timeline index once VOD media is ready with auto-sync on.
  useEffect(() => {
    if (settings.subtitleAutoSync !== true || !isDesktopTauri()) return;
    if (!canPrefetchEmbeddedMedia(src.url, src.isLive)) return;
    const mediaReady = isLocalUrl(src.url) || snap.firstFrameReady || snap.durationSec > 0;
    if (!mediaReady) return;
    if (prefetchedUrlRef.current === src.url) return;
    prefetchedUrlRef.current = src.url;
    void prefetchEmbeddedSubtitles(src.url, src.headers).catch((err) => {
      dwarn("[auto-sync] embedded index prefetch failed", err);
    });
  }, [
    settings.subtitleAutoSync,
    src.url,
    src.headers,
    src.isLive,
    snap.firstFrameReady,
    snap.durationSec,
  ]);

  const beginSlotRun = useCallback(
    (
      role: AutoSyncRole,
      options: {
        manual: boolean;
        skipEmbedded?: boolean;
        overrideFallbackReference?: SubtitleCandidateInput | null;
        bypassManualTiming?: boolean;
        toleranceOverrideMs?: number;
        scopeOverride?: AutoSyncCandidateScope;
        preservedAppliedOverride?: AppliedAutoSyncState | null;
      },
    ): (() => void) | null => {
      const {
        manual,
        skipEmbedded = false,
        overrideFallbackReference,
        bypassManualTiming,
        toleranceOverrideMs,
        scopeOverride,
        preservedAppliedOverride,
      } = options;
      const b = bridgeRef.current;
      const curSrc = srcRef.current;
      const curSnap = liveSnapRef.current;
      const curSettings = settingsRef.current;
      const curTrack = activeTrackForRole(curSnap, role);
      if (!b || !curTrack?.external || !curSrc.url || curSrc.isLive) return null;

      if (!isDesktopTauri()) {
        if (manual) {
          triggerRef.current = "manual";
          setTrigger("manual");
          batchRef.current = { slots: new Set([role]), pending: new Set(), trigger: "manual" };
          updateSlotSnapshot(
            role,
            {
              status: "error",
              errorAction: "run",
              errorMessage: "Embedded subtitle auto-sync requires desktop runtime.",
            },
            { bumpNotice: true },
          );
        }
        return null;
      }

      const curMediaKey = autoSyncMediaKey(curSrc);
      const slot = slotsRef.current[role];
      const appliedForRun = preservedAppliedOverride ?? slot.applied;
      const runTarget = resolveAutoSyncRunTarget({
        currentSelected: curTrack,
        applied: appliedForRun,
        currentMediaKey: curMediaKey,
        season: curSrc.episode?.season,
        episode: curSrc.episode?.episode,
        getInlineCues: () =>
          role === "secondary" ? b.getSecondaryTrackCues?.() : b.getSelectedTrackCues?.(),
      });
      if (!runTarget) {
        if (manual) {
          triggerRef.current = "manual";
          setTrigger("manual");
          batchRef.current = { slots: new Set([role]), pending: new Set(), trigger: "manual" };
          updateSlotSnapshot(
            role,
            {
              status: "error",
              errorAction: "run",
              errorMessage: curTrack.autoSynced
                ? "Original subtitle source is unavailable for re-sync."
                : "Subtitle source is unavailable for auto-sync.",
            },
            { bumpNotice: true },
          );
        }
        return null;
      }

      const {
        sourceTrack,
        selectedInput,
        replaceTrackId: resyncReplaceTrackId,
        preservedApplied,
      } = runTarget;

      if (manual) {
        if (manualTimingMediaRef.current === curMediaKey) {
          manualTimingMediaRef.current = null;
        }
        if (slot.reverted.mediaKey === curMediaKey) {
          slot.reverted.keys.delete(trackAutoSyncKey(curTrack));
          slot.reverted.keys.delete(trackAutoSyncKey(sourceTrack));
        }
      }

      slot.revertToken += 1;
      slot.activeDispose?.();
      slot.activeDispose = null;
      slot.committingScope = null;
      slot.awaitingCommit = null;
      slot.awaitingRevert = null;

      const scope: AutoSyncScope = { mediaKey: curMediaKey, trackId: curTrack.id };
      slot.statusScope = scope;
      const cancelled = { current: false };
      const runId = nextRunId();
      const prevRunId = slot.activeRunId;
      if (prevRunId && prevRunId !== runId) {
        void cancelSubtitleAutoSync(prevRunId);
      }
      slot.activeRunId = runId;

      const dispose = () => {
        cancelled.current = true;
        if (slot.activeRunId === runId) {
          slot.activeRunId = null;
          void cancelSubtitleAutoSync(runId);
        }
      };
      slot.activeDispose = dispose;

      const runTrigger: AutoSyncTrigger = manual ? "manual" : "automatic";
      if (batchRef.current.pending.size === 0) {
        batchRef.current = {
          slots: new Set([role]),
          pending: new Set([role]),
          trigger: runTrigger,
        };
      } else {
        batchRef.current.slots.add(role);
        batchRef.current.pending.add(role);
        if (manual) batchRef.current.trigger = "manual";
      }
      triggerRef.current = batchRef.current.trigger;
      setTrigger(batchRef.current.trigger);

      const selectionOrigin =
        role === "secondary"
          ? getSecondarySubSelectionOrigin()
          : (b.getSubtitleSelectionOrigin?.() ?? "automatic");
      const candidateScope = scopeOverride ?? resolveAutoSyncScope(runTrigger, selectionOrigin);
      const trackKey = trackAutoSyncKey(sourceTrack);
      const selectedSourceUrl = selectedInput.url;
      const selectedSourceNorm = normalizeUrlKey(selectedSourceUrl);
      const curPrimary = curSnap.subtitleTracks.find((t) => t.selected) ?? null;

      const candidates =
        candidateScope === "selected_only"
          ? []
          : collectSameLanguageCandidates(
              sourceTrack,
              availableSubsRef.current,
              curSnap.subtitleTracks,
              12,
              {
                season: curSrc.episode?.season,
                episode: curSrc.episode?.episode,
                ...(role === "secondary"
                  ? {
                      excludeUrls: [
                        curPrimary?.originalUrl,
                        curPrimary?.url,
                        curPrimary?.externalFilename,
                      ],
                      filterTrack: (track) => !isImageSubTrack(track),
                    }
                  : {}),
              },
            );

      const fallbackReferenceTrack =
        role === "secondary"
          ? (overrideFallbackReference ??
            buildFallbackPrimaryReferenceInput(
              curPrimary,
              {
                season: curSrc.episode?.season,
                episode: curSrc.episode?.episode,
              },
              () => b.getSelectedTrackCues?.(),
            ))
          : undefined;
      const referenceTrackKey =
        role === "secondary"
          ? overrideFallbackReference
            ? normalizeUrlKey(overrideFallbackReference.localPath ?? overrideFallbackReference.url)
            : curPrimary
              ? trackAutoSyncKey(curPrimary)
              : null
          : null;

      updateSlotSnapshot(
        role,
        {
          status: "analyzing",
          errorMessage: null,
          errorAction: "run",
          withinTolerance: false,
          noFitReason: null,
        },
        { bumpNotice: manual },
      );

      const isCurrent = () =>
        !cancelled.current &&
        isCurrentAutoSyncScope(role, scope, bypassManualTiming) &&
        slot.statusScope === scope;

      void alignSubtitlesAgainstEmbedded({
        runId,
        mediaUrl: curSrc.url,
        mediaHeaders: curSrc.headers,
        mode: curSettings.autoSyncMode,
        toleranceMs: toleranceOverrideMs ?? curSettings.autoSyncToleranceMs,
        scope: candidateScope,
        selectedTrack: selectedInput,
        candidates,
        ...(fallbackReferenceTrack ? { fallbackReferenceTrack } : {}),
        ...(skipEmbedded ? { skipEmbedded: true } : {}),
      })
        .then((res) => {
          if (slot.activeRunId === runId) {
            slot.activeRunId = null;
          }
          if (!isCurrent()) return;

          const resRefKind: AutoSyncReferenceKind | null = res.referenceKind ?? null;
          console.info("[auto-sync] alignment result", {
            role,
            outcome: res.outcome,
            referenceKind: resRefKind,
            matchedCues: res.matchedCueCount,
            totalCues: res.totalCueCount,
            medianOffsetMs: res.medianOffsetMs,
            scale: res.scale,
            candidates: candidates.length,
            trackConfidence: curTrack.matchConfidence ?? null,
          });

          switch (res.outcome) {
            case "cancelled":
              slot.snapshot = {
                ...slot.snapshot,
                status: slot.applied.changed ? "synced" : "idle",
              };
              batchRef.current.pending.delete(role);
              publishSummary(false);
              return;
            case "no_subtitle_tracks":
            case "no_usable_reference":
              updateSlotSnapshot(
                role,
                {
                  status: "no-embedded",
                  offsetMs: slot.applied.changed ? slot.applied.offsetMs : null,
                  scale: slot.applied.changed ? slot.applied.scale : null,
                  withinTolerance: false,
                  referenceKind: null,
                  noFitReason: null,
                },
                { settle: true },
              );
              return;
            case "container_unavailable":
              updateSlotSnapshot(
                role,
                {
                  status: manual ? "error" : "idle",
                  offsetMs: slot.applied.changed ? slot.applied.offsetMs : null,
                  scale: slot.applied.changed ? slot.applied.scale : null,
                  withinTolerance: false,
                  errorAction: "run",
                  errorMessage: "Could not reach video stream for subtitle alignment.",
                  referenceKind: null,
                  noFitReason: null,
                },
                { settle: true, bumpNotice: manual },
              );
              return;
            case "within_tolerance": {
              if (role === "secondary" && resRefKind === "primary" && referenceTrackKey) {
                secondaryAlignedToPrimaryRef.current = {
                  mediaKey: curMediaKey,
                  primaryTrackKey: referenceTrackKey,
                  preservedApplied:
                    preservedApplied ?? (slot.applied.changed ? slot.applied : null),
                };
              }
              if (curTrack.autoSynced === true && appliedForRun.changed) {
                // Re-aligning an already retimed track whose un-retimed original matches the
                // current reference must restore the original track instead of leaving a stale shift.
                const restoreOrigin = manual
                  ? "manual"
                  : role === "secondary"
                    ? getSecondarySubSelectionOrigin()
                    : (b.getSubtitleSelectionOrigin?.() ?? "automatic");
                beginTrackTransition(role);
                slot.committingScope = scope;
                void restoreRevertedSubtitleTrack({
                  bridge: b,
                  applied: appliedForRun,
                  currentSelected: curTrack,
                  availableTracks: liveSnapRef.current.subtitleTracks,
                  engine: engineRef.current,
                  role,
                  commitOrigin: restoreOrigin,
                  isCancelled: () => !isCurrent(),
                }).then(
                  (ok) => {
                    if (slot.committingScope === scope) {
                      slot.committingScope = null;
                    }
                    if (!isCurrent()) {
                      endTrackTransition(role);
                      return;
                    }
                    if (!ok) {
                      endTrackTransition(role);
                      updateSlotSnapshot(
                        role,
                        {
                          status: "error",
                          errorAction: "revert",
                          errorMessage: "Could not restore original subtitle track.",
                        },
                        { settle: true, bumpNotice: true },
                      );
                      return;
                    }
                    if (role === "secondary") {
                      const restoredNow = activeTrackForRole(liveSnapRef.current, "secondary");
                      if (
                        restoredNow &&
                        !isSyncedTrack(restoredNow) &&
                        restoredNow.id !== curTrack.id
                      ) {
                        adoptSecondarySubTrackId(curTrack.id, restoredNow.id);
                        setSecondaryPinnedId(restoredNow.id);
                        endTrackTransition(role);
                      } else {
                        slot.awaitingRevert = {
                          mediaKey: curMediaKey,
                          deadlineMs: Date.now() + 2000,
                          replacedTrackId: curTrack.id,
                        };
                        scheduleTrackTransitionTimeout(role);
                      }
                    } else {
                      endTrackTransition(role);
                    }
                    slot.applied = { ...EMPTY_APPLIED_STATE };
                    updateSlotSnapshot(
                      role,
                      {
                        status: "within-tolerance",
                        offsetMs: res.medianOffsetMs,
                        scale: res.scale,
                        withinTolerance: true,
                        canRevert: false,
                        referenceKind: resRefKind,
                        noFitReason: null,
                      },
                      { settle: true },
                    );
                  },
                  () => {
                    if (slot.committingScope === scope) {
                      slot.committingScope = null;
                    }
                    endTrackTransition(role);
                    if (isCurrent()) {
                      updateSlotSnapshot(
                        role,
                        {
                          status: "error",
                          errorAction: "revert",
                          errorMessage: "Could not restore original subtitle track.",
                        },
                        { settle: true, bumpNotice: true },
                      );
                    }
                  },
                );
                return;
              }
              updateSlotSnapshot(
                role,
                {
                  status: "within-tolerance",
                  offsetMs: res.medianOffsetMs,
                  scale: res.scale,
                  withinTolerance: true,
                  referenceKind: resRefKind,
                  noFitReason: null,
                },
                { settle: true },
              );
              return;
            }
            case "no_fit":
              updateSlotSnapshot(
                role,
                {
                  status: "no-fit",
                  offsetMs: slot.applied.changed ? slot.applied.offsetMs : null,
                  scale: slot.applied.changed ? slot.applied.scale : null,
                  withinTolerance: false,
                  referenceKind: null,
                  noFitReason: curTrack.matchConfidence === "incompatible" ? "incompatible" : null,
                },
                { settle: true },
              );
              return;
            case "inconclusive":
              updateSlotSnapshot(
                role,
                {
                  status: manual ? "no-fit" : "idle",
                  offsetMs: slot.applied.changed ? slot.applied.offsetMs : null,
                  scale: slot.applied.changed ? slot.applied.scale : null,
                  withinTolerance: false,
                  referenceKind: null,
                  noFitReason:
                    manual && curTrack.matchConfidence === "incompatible" ? "incompatible" : null,
                },
                { settle: true, bumpNotice: manual },
              );
              return;
            case "synced": {
              const body = res.retimedText;
              const fmt = normalizeTextSubFormat(res.format);
              if (!body) {
                updateSlotSnapshot(role, { status: "no-fit" }, { settle: true });
                return;
              }

              const chosenUrl = res.chosenUrl || selectedSourceUrl;
              const chosenNorm = normalizeUrlKey(chosenUrl);
              const matchedSelected = chosenNorm !== "" && chosenNorm === selectedSourceNorm;
              const matchedExistingTrack = matchedSelected
                ? curTrack
                : (liveSnapRef.current.subtitleTracks.find(
                    (t) =>
                      t.external &&
                      ((t.originalUrl && normalizeUrlKey(t.originalUrl) === chosenNorm) ||
                        (t.url && normalizeUrlKey(t.url) === chosenNorm) ||
                        (t.externalFilename && normalizeUrlKey(t.externalFilename) === chosenNorm)),
                  ) ?? null);
              const matchedResult =
                matchedExistingTrack == null
                  ? (availableSubsRef.current.find((r) => normalizeUrlKey(r.url) === chosenNorm) ??
                    null)
                  : null;

              const targetLang =
                matchedExistingTrack?.lang ??
                matchedResult?.lang ??
                sourceTrack.lang ??
                curTrack.lang;
              const targetTitle =
                matchedExistingTrack?.title ??
                matchedResult?.title ??
                sourceTrack.title ??
                curTrack.title ??
                `Synced (${fmt.toUpperCase()})`;
              const baseMetadata = matchedExistingTrack
                ? buildRestoreMetadata(matchedExistingTrack)
                : matchedResult
                  ? {
                      originalUrl: matchedResult.url,
                      downloadAuth: matchedResult.downloadAuth,
                      format: matchedResult.format,
                      release: matchedResult.release,
                      provider: matchedResult.upstreamProvider ?? matchedResult.source,
                      providerDerived: matchedResult.localTrusted !== true,
                      localTrusted: matchedResult.localTrusted,
                      fps: matchedResult.fps,
                      downloads: matchedResult.downloads,
                      author: matchedResult.author,
                      uploadedAt: matchedResult.uploadedAt,
                      rating: matchedResult.rating,
                      productionType: matchedResult.productionType,
                      releaseType: matchedResult.releaseType,
                      hearingImpaired: matchedResult.hearingImpaired,
                      forced: matchedResult.forced,
                      foreignOnly: matchedResult.foreignOnly,
                      machineTranslated: matchedResult.machineTranslated,
                      fromTrusted: matchedResult.fromTrusted,
                      providerMatch: matchedResult.providerMatch,
                      subId: matchedResult.id,
                    }
                  : {
                      originalUrl: chosenUrl,
                      providerDerived: true,
                      localTrusted: false,
                    };

              const replaceExisting = preservedApplied != null || matchedExistingTrack != null;
              const replaceTrackId =
                preservedApplied != null ? resyncReplaceTrackId : matchedExistingTrack?.id;
              const subDelayBefore = preservedApplied?.changed
                ? preservedApplied.subDelayBefore
                : liveSnapRef.current.subDelaySec;

              void runWithSubtitleFpsReset(
                role,
                async () => {
                  if (!isCurrent()) return;
                  const commitOrigin = manual
                    ? "manual"
                    : role === "secondary"
                      ? getSecondarySubSelectionOrigin()
                      : (b.getSubtitleSelectionOrigin?.() ?? "automatic");
                  beginTrackTransition(role);
                  slot.committingScope = scope;
                  let commitRes: {
                    ok: boolean;
                    committedTrackId: string | null;
                    committedTrackKey: string | null;
                    staleCommit?: boolean;
                  };
                  try {
                    commitRes = await commitSyncedSubtitleTrack({
                      bridge: b,
                      engine: engineRef.current,
                      role,
                      chosenUrl,
                      retimedPath: res.retimedPath,
                      retimedText: body,
                      format: fmt,
                      lang: targetLang,
                      title: targetTitle,
                      baseMetadata,
                      rawFilename:
                        (!curTrack.autoSynced
                          ? matchedExistingTrack?.externalFilename
                          : undefined) ??
                        sourceTrack.externalFilename ??
                        `synced.${fmt}`,
                      replaceExisting,
                      replaceTrackId,
                      commitOrigin,
                      getCurrentTracks: () => liveSnapRef.current.subtitleTracks,
                      isStillCurrent: isCurrent,
                    });
                    if (!commitRes.ok) {
                      endTrackTransition(role);
                      if (isCurrent()) {
                        updateSlotSnapshot(
                          role,
                          {
                            status: "error",
                            errorAction: "run",
                            errorMessage: "Could not load synced subtitle track.",
                          },
                          { settle: true, bumpNotice: true },
                        );
                      }
                      return;
                    }
                  } finally {
                    if (slot.committingScope === scope) {
                      slot.committingScope = null;
                    }
                  }

                  const curTrackAfter = activeTrackForRole(liveSnapRef.current, role);
                  const backupFmt = res.selectedOriginalFormat
                    ? normalizeTextSubFormat(res.selectedOriginalFormat)
                    : null;
                  const effectiveRefKind: AutoSyncReferenceKind = resRefKind ?? "embedded";
                  const nextApplied: AppliedAutoSyncState = {
                    originalTrack: preservedApplied?.originalTrack ?? sourceTrack,
                    replacedSelected: preservedApplied?.replacedSelected ?? matchedSelected,
                    originalTrackId: preservedApplied?.originalTrackId ?? sourceTrack.id,
                    originalTrackKey: preservedApplied?.originalTrackKey ?? trackKey,
                    committedTrackId: commitRes.committedTrackId,
                    committedTrackKey: commitRes.committedTrackKey,
                    originalBackupPath:
                      preservedApplied?.originalBackupPath ?? res.selectedOriginalPath ?? null,
                    originalBackupText:
                      preservedApplied?.originalBackupText ?? res.selectedOriginalText ?? null,
                    originalBackupFormat: preservedApplied?.originalBackupFormat ?? backupFmt,
                    subDelayBefore,
                    offsetMs: res.medianOffsetMs,
                    scale: res.scale,
                    scope,
                    changed: true,
                    referenceKind: effectiveRefKind,
                    referenceTrackKey,
                  };

                  if (commitRes.staleCommit) {
                    endTrackTransition(role);
                    const stillSameTrackOrSynced =
                      curTrackAfter != null &&
                      (isSyncedTrack(curTrackAfter) || curTrackAfter.id === scope.trackId);
                    if (
                      stillSameTrackOrSynced &&
                      slot.activeRunId == null &&
                      autoSyncMediaKey(srcRef.current) === scope.mediaKey &&
                      (bypassManualTiming || manualTimingMediaRef.current !== scope.mediaKey)
                    ) {
                      slot.applied = nextApplied;
                      if (role === "secondary") {
                        if (commitRes.committedTrackId) {
                          adoptSecondarySubTrackId(
                            replaceTrackId ?? curTrack.id,
                            commitRes.committedTrackId,
                          );
                          setSecondaryPinnedId(commitRes.committedTrackId);
                        }
                        if (effectiveRefKind === "primary" && referenceTrackKey) {
                          secondaryAlignedToPrimaryRef.current = {
                            mediaKey: curMediaKey,
                            primaryTrackKey: referenceTrackKey,
                            preservedApplied: nextApplied,
                          };
                        } else {
                          secondaryAlignedToPrimaryRef.current = null;
                        }
                      }
                      updateSlotSnapshot(role, { canRevert: true });
                    }
                    return;
                  }

                  if (
                    curTrackAfter &&
                    !isSyncedTrack(curTrackAfter) &&
                    curTrackAfter.id !== scope.trackId
                  ) {
                    endTrackTransition(role);
                    return;
                  }

                  if (role === "secondary") {
                    if (commitRes.committedTrackId) {
                      adoptSecondarySubTrackId(
                        replaceTrackId ?? curTrack.id,
                        commitRes.committedTrackId,
                      );
                      setSecondaryPinnedId(commitRes.committedTrackId);
                    }
                    if (effectiveRefKind === "primary" && referenceTrackKey) {
                      secondaryAlignedToPrimaryRef.current = {
                        mediaKey: curMediaKey,
                        primaryTrackKey: referenceTrackKey,
                        preservedApplied: nextApplied,
                      };
                    } else {
                      secondaryAlignedToPrimaryRef.current = null;
                    }
                  }

                  const commitStillPending =
                    !isSyncedTrack(curTrackAfter) ||
                    (replaceExisting &&
                      replaceTrackId != null &&
                      curTrackAfter?.id === replaceTrackId);

                  if (commitStillPending) {
                    slot.awaitingCommit = {
                      mediaKey: scope.mediaKey,
                      deadlineMs: Date.now() + 2000,
                      replacedTrackId: replaceExisting ? replaceTrackId : undefined,
                    };
                    scheduleTrackTransitionTimeout(role);
                  } else {
                    slot.awaitingCommit = null;
                    endTrackTransition(role);
                  }

                  slot.applied = nextApplied;
                  updateSlotSnapshot(
                    role,
                    {
                      status: "synced",
                      offsetMs: res.medianOffsetMs,
                      scale: res.scale,
                      withinTolerance: false,
                      canRevert: true,
                      errorAction: "run",
                      errorMessage: null,
                      referenceKind: effectiveRefKind,
                      noFitReason: null,
                    },
                    { settle: true },
                  );
                },
                cancelled,
                isCurrent,
              );
              return;
            }
          }
        })
        .catch((err) => {
          if (slot.activeRunId === runId) {
            slot.activeRunId = null;
          }
          if (!isCurrent()) return;
          dwarn("[auto-sync] alignment failed", err);
          updateSlotSnapshot(
            role,
            {
              status: "error",
              errorAction: "run",
              errorMessage: err instanceof Error ? err.message : String(err),
            },
            { settle: true, bumpNotice: true },
          );
        });

      return dispose;
    },
    [
      beginTrackTransition,
      bridgeRef,
      endTrackTransition,
      isCurrentAutoSyncScope,
      publishSummary,
      runWithSubtitleFpsReset,
      scheduleTrackTransitionTimeout,
      updateSlotSnapshot,
    ],
  );

  // Sync committed track identity & reset on track switch for PRIMARY slot.
  useEffect(() => {
    const slot = slotsRef.current.primary;
    if (selectedSynced && selected && slot.applied.changed) {
      const waitingReplacedId =
        slot.awaitingCommit?.mediaKey === mediaKey
          ? slot.awaitingCommit.replacedTrackId
          : undefined;
      if (!waitingReplacedId || selected.id !== waitingReplacedId) {
        if (slot.awaitingCommit?.mediaKey === mediaKey) {
          slot.awaitingCommit = null;
          endTrackTransition("primary");
        }
        if (!slot.applied.committedTrackId) {
          slot.applied.committedTrackId = selected.id;
          slot.applied.committedTrackKey = trackAutoSyncKey(selected);
        }
      } else if (
        slot.awaitingCommit?.mediaKey === mediaKey &&
        Date.now() <= slot.awaitingCommit.deadlineMs
      ) {
        return;
      }
    }

    const awaitingCommit =
      slot.awaitingCommit?.mediaKey === mediaKey && Date.now() <= slot.awaitingCommit.deadlineMs;
    if (!selected && awaitingCommit) return;

    if (selected && !selectedSynced && awaitingCommit) {
      if (
        selected.id === slot.statusScope?.trackId ||
        trackAutoSyncKey(selected) === slot.applied.originalTrackKey
      ) {
        return;
      }
      slot.awaitingCommit = null;
      endTrackTransition("primary");
    }

    if (
      shouldResetAutoSyncOnTrackChange({
        mediaKey,
        selected,
        selectedSynced,
        committingScope: slot.committingScope,
        statusScope: slot.statusScope,
        applied: slot.applied,
      })
    ) {
      resetSlot("primary");
      publishSummary(false);
    }
  }, [endTrackTransition, mediaKey, publishSummary, resetSlot, selected, selectedSynced]);

  // If primary track changed while secondary was aligned to the previous primary, re-align secondary.
  useEffect(() => {
    if (!selected || !selectedTrackKey) return;
    if (manualTimingMediaRef.current === mediaKey) return;
    const aligned = secondaryAlignedToPrimaryRef.current;
    if (!aligned || aligned.mediaKey !== mediaKey || aligned.primaryTrackKey === selectedTrackKey) {
      return;
    }
    const secSlot = slotsRef.current.secondary;
    if (!secondary?.external) return;
    if (secSlot.committingScope != null || secSlot.awaitingRevert != null) return;
    const hasFallback =
      buildFallbackPrimaryReferenceInput(selected, {
        season: srcRef.current.episode?.season,
        episode: srcRef.current.episode?.episode,
      }) != null;
    beginSlotRun("secondary", {
      manual: false,
      skipEmbedded: hasFallback,
      scopeOverride: "selected_only",
      toleranceOverrideMs: secondarySynced ? 0 : undefined,
      preservedAppliedOverride: secSlot.applied.changed
        ? secSlot.applied
        : aligned.preservedApplied,
    });
  }, [beginSlotRun, mediaKey, secondary?.external, secondarySynced, selected, selectedTrackKey]);

  // Sync committed track identity & reset on track switch for SECONDARY slot.
  useEffect(() => {
    const slot = slotsRef.current.secondary;
    if (slot.awaitingRevert?.mediaKey === mediaKey) {
      if (secondary && !secondarySynced && secondary.id !== slot.awaitingRevert.replacedTrackId) {
        adoptSecondarySubTrackId(slot.awaitingRevert.replacedTrackId ?? null, secondary.id);
        slot.awaitingRevert = null;
        endTrackTransition("secondary");
      } else if (Date.now() <= slot.awaitingRevert.deadlineMs) {
        return;
      } else {
        slot.awaitingRevert = null;
        endTrackTransition("secondary");
      }
    }
    if (secondarySynced && secondary && slot.applied.changed) {
      const waitingReplacedId =
        slot.awaitingCommit?.mediaKey === mediaKey
          ? slot.awaitingCommit.replacedTrackId
          : undefined;
      if (!waitingReplacedId || secondary.id !== waitingReplacedId) {
        if (slot.awaitingCommit?.mediaKey === mediaKey) {
          slot.awaitingCommit = null;
          endTrackTransition("secondary");
        }
        if (!slot.applied.committedTrackId) {
          slot.applied.committedTrackId = secondary.id;
          slot.applied.committedTrackKey = trackAutoSyncKey(secondary);
          adoptSecondarySubTrackId(slot.statusScope?.trackId ?? null, secondary.id);
          setSecondaryPinnedId(secondary.id);
        }
      } else if (
        slot.awaitingCommit?.mediaKey === mediaKey &&
        Date.now() <= slot.awaitingCommit.deadlineMs
      ) {
        return;
      }
    }

    const awaitingCommit =
      slot.awaitingCommit?.mediaKey === mediaKey && Date.now() <= slot.awaitingCommit.deadlineMs;
    if (!secondary && awaitingCommit) return;

    if (secondary && !secondarySynced && awaitingCommit) {
      if (
        secondary.id === slot.statusScope?.trackId ||
        trackAutoSyncKey(secondary) === slot.applied.originalTrackKey
      ) {
        return;
      }
      slot.awaitingCommit = null;
      endTrackTransition("secondary");
    }

    if (
      shouldResetAutoSyncOnTrackChange({
        mediaKey,
        selected: secondary,
        selectedSynced: secondarySynced,
        committingScope: slot.committingScope,
        statusScope: slot.statusScope,
        applied: slot.applied,
      })
    ) {
      resetSlot("secondary");
      secondaryAlignedToPrimaryRef.current = null;
      publishSummary(false);
    }
  }, [endTrackTransition, mediaKey, publishSummary, resetSlot, secondary, secondarySynced]);

  // Automatic trigger for PRIMARY track.
  useEffect(() => {
    if (!primaryRunKey || !selectedTrackKey) return;
    if (manualTimingMediaRef.current === mediaKey) return;
    const slot = slotsRef.current.primary;
    if (slot.reverted.mediaKey !== mediaKey) {
      slot.reverted = { mediaKey, keys: new Set() };
    }
    if (slot.reverted.keys.has(selectedTrackKey)) return;

    if (slot.attempted.mediaKey !== mediaKey) {
      slot.attempted = { mediaKey, keys: new Set() };
    }
    if (slot.attempted.keys.has(selectedTrackKey)) return;
    slot.attempted.keys.add(selectedTrackKey);

    beginSlotRun("primary", { manual: false });
  }, [primaryRunKey, mediaKey, selectedTrackKey, beginSlotRun]);

  // Automatic trigger for SECONDARY track.
  useEffect(() => {
    if (!secondaryRunKey || !secondaryTrackKey) return;
    if (manualTimingMediaRef.current === mediaKey) return;
    const slot = slotsRef.current.secondary;
    if (slot.reverted.mediaKey !== mediaKey) {
      slot.reverted = { mediaKey, keys: new Set() };
    }
    if (slot.reverted.keys.has(secondaryTrackKey)) return;

    if (slot.attempted.mediaKey !== mediaKey) {
      slot.attempted = { mediaKey, keys: new Set() };
    }
    if (slot.attempted.keys.has(secondaryTrackKey)) return;
    slot.attempted.keys.add(secondaryTrackKey);

    beginSlotRun("secondary", { manual: false });
  }, [secondaryRunKey, mediaKey, secondaryTrackKey, beginSlotRun]);

  const revertSlot = useCallback(
    (role: AutoSyncRole) => {
      const slot = slotsRef.current[role];
      slot.activeDispose?.();
      slot.activeDispose = null;
      slot.committingScope = null;
      slot.awaitingCommit = null;
      const token = ++slot.revertToken;
      const revertCancelled = { current: false };
      const b = bridgeRef.current;
      const a = slot.applied;
      const currentTrack = activeTrackForRole(liveSnapRef.current, role);
      const canRevertCurrent =
        a.changed &&
        isCurrentAutoSyncScope(role, a.scope, true) &&
        (!currentTrack ||
          !isSyncedTrack(currentTrack) ||
          matchesCommittedSyncedTrack(a, currentTrack));

      if (b && canRevertCurrent) {
        updateSlotSnapshot(role, {
          status: "reverting",
          errorMessage: null,
          errorAction: "run",
        });
        beginTrackTransition(role);
        const curMediaKey = autoSyncMediaKey(srcRef.current);
        const revertScope = a.scope;
        slot.committingScope = revertScope;
        slot.activeDispose = () => {
          revertCancelled.current = true;
          if (slot.revertToken === token) {
            slot.revertToken += 1;
          }
          if (slot.committingScope === revertScope) {
            slot.committingScope = null;
          }
        };
        if (a.originalTrackKey) {
          if (slot.reverted.mediaKey !== curMediaKey) {
            slot.reverted = { mediaKey: curMediaKey, keys: new Set() };
          }
          slot.reverted.keys.add(a.originalTrackKey);
        }
        const isRevertCancelled = () =>
          revertCancelled.current ||
          slot.revertToken !== token ||
          autoSyncMediaKey(srcRef.current) !== curMediaKey;
        const commitOrigin =
          role === "secondary"
            ? getSecondarySubSelectionOrigin()
            : (b.getSubtitleSelectionOrigin?.() ?? "automatic");

        void restoreRevertedSubtitleTrack({
          bridge: b,
          applied: a,
          currentSelected: currentTrack,
          availableTracks: liveSnapRef.current.subtitleTracks,
          engine: engineRef.current,
          role,
          commitOrigin,
          isCancelled: isRevertCancelled,
        }).then(
          (ok) => {
            if (slot.committingScope === revertScope) {
              slot.committingScope = null;
            }
            if (isRevertCancelled()) return;
            slot.activeDispose = null;
            if (!ok) {
              endTrackTransition(role);
              if (a.originalTrackKey && slot.reverted.mediaKey === curMediaKey) {
                slot.reverted.keys.delete(a.originalTrackKey);
              }
              triggerRef.current = "manual";
              setTrigger("manual");
              updateSlotSnapshot(
                role,
                {
                  status: "error",
                  canRevert: true,
                  errorAction: "revert",
                  errorMessage: "Could not restore original subtitle track.",
                },
                { bumpNotice: true },
              );
              return;
            }
            if (role === "secondary") {
              const replacedId = currentTrack?.id ?? a.committedTrackId ?? null;
              const restoredTrack = activeTrackForRole(liveSnapRef.current, "secondary");
              if (
                restoredTrack &&
                !isSyncedTrack(restoredTrack) &&
                restoredTrack.id !== replacedId
              ) {
                adoptSecondarySubTrackId(replacedId, restoredTrack.id);
                slot.awaitingRevert = null;
                endTrackTransition(role);
              } else {
                slot.awaitingRevert = {
                  mediaKey: curMediaKey,
                  deadlineMs: Date.now() + 2000,
                  replacedTrackId: replacedId ?? undefined,
                };
                scheduleTrackTransitionTimeout(role);
              }
              setSecondaryPinnedId(null);
              secondaryAlignedToPrimaryRef.current = null;
            } else {
              endTrackTransition(role);
            }
            slot.applied = { ...EMPTY_APPLIED_STATE };
            slot.statusScope = null;
            slot.snapshot = { ...EMPTY_SLOT_SNAPSHOT };
            batchRef.current.pending.delete(role);
            publishSummary(false);
          },
          () => {
            if (slot.committingScope === revertScope) {
              slot.committingScope = null;
            }
            if (isRevertCancelled()) return;
            slot.activeDispose = null;
            endTrackTransition(role);
            if (a.originalTrackKey && slot.reverted.mediaKey === curMediaKey) {
              slot.reverted.keys.delete(a.originalTrackKey);
            }
            triggerRef.current = "manual";
            setTrigger("manual");
            updateSlotSnapshot(
              role,
              {
                status: "error",
                canRevert: true,
                errorAction: "revert",
                errorMessage: "Could not restore original subtitle track.",
              },
              { bumpNotice: true },
            );
          },
        );
        return;
      }

      endTrackTransition(role);
      if (role === "secondary") {
        setSecondaryPinnedId(null);
        secondaryAlignedToPrimaryRef.current = null;
      }
      slot.applied = { ...EMPTY_APPLIED_STATE };
      slot.statusScope = null;
      slot.snapshot = { ...EMPTY_SLOT_SNAPSHOT };
      batchRef.current.pending.delete(role);
      publishSummary(false);
    },
    [
      beginTrackTransition,
      bridgeRef,
      endTrackTransition,
      isCurrentAutoSyncScope,
      publishSummary,
      updateSlotSnapshot,
    ],
  );

  const revert = useCallback(() => {
    // Revert the slot(s) synced by the active notice batch; fallback to all synced slots.
    const batchTargets = [...batchRef.current.slots].filter(
      (role) => slotsRef.current[role].applied.changed,
    );
    const targets: AutoSyncRole[] =
      batchTargets.length > 0
        ? batchTargets
        : (["primary", "secondary"] as const).filter(
            (role) => slotsRef.current[role].applied.changed,
          );
    if (targets.length === 0) {
      resetSlot("primary");
      resetSlot("secondary");
      publishSummary(false);
      return;
    }
    for (const role of targets) {
      revertSlot(role);
    }
  }, [publishSummary, resetSlot, revertSlot]);

  const run = useCallback(() => {
    const curSnap = liveSnapRef.current;
    const primaryExt = curSnap.subtitleTracks.find((t) => t.selected)?.external === true;
    const secondaryExt = curSnap.subtitleTracks.find((t) => t.secondary)?.external === true;
    batchRef.current = { slots: new Set(), pending: new Set(), trigger: "manual" };
    if (primaryExt) beginSlotRun("primary", { manual: true });
    if (secondaryExt) beginSlotRun("secondary", { manual: true });
  }, [beginSlotRun]);

  const cancel = useCallback(() => {
    if (statusRef.current === "reverting") return;
    let cancelledAny = false;
    for (const role of ["primary", "secondary"] as const) {
      const slot = slotsRef.current[role];
      if (slot.snapshot.status !== "analyzing") continue;
      cancelledAny = true;
      slot.revertToken += 1;
      slot.activeDispose?.();
      slot.activeDispose = null;
      slot.committingScope = null;
      slot.awaitingCommit = null;
      endTrackTransition(role);
      batchRef.current.pending.delete(role);
      if (slot.applied.changed) {
        slot.snapshot = {
          ...slot.snapshot,
          status: "synced",
          offsetMs: slot.applied.offsetMs,
          scale: slot.applied.scale,
          withinTolerance: false,
          errorMessage: null,
          errorAction: "run",
        };
      } else {
        slot.statusScope = null;
        slot.snapshot = { ...EMPTY_SLOT_SNAPSHOT };
      }
    }
    if (cancelledAny) publishSummary(false);
  }, [endTrackTransition, publishSummary]);

  const stop = useCallback(() => {
    if (statusRef.current === "reverting") return;
    const anyChanged =
      slotsRef.current.primary.applied.changed || slotsRef.current.secondary.applied.changed;
    cancel();
    if (anyChanged) {
      for (const role of ["primary", "secondary"] as const) {
        if (slotsRef.current[role].applied.changed) {
          revertSlot(role);
        }
      }
      return;
    }

    resetSlot("primary");
    resetSlot("secondary");
    publishSummary(false);
  }, [cancel, publishSummary, resetSlot, revertSlot]);

  const dismiss = useCallback(() => {
    const curStatus = statusRef.current;
    if (curStatus === "analyzing" || curStatus === "reverting") return;
    for (const role of ["primary", "secondary"] as const) {
      const slot = slotsRef.current[role];
      slot.snapshot = slot.applied.changed
        ? {
            ...slot.snapshot,
            status: "synced",
            offsetMs: slot.applied.offsetMs,
            scale: slot.applied.scale,
            withinTolerance: false,
            errorMessage: null,
            errorAction: "run",
          }
        : { ...EMPTY_SLOT_SNAPSHOT };
    }
    batchRef.current.slots.clear();
    batchRef.current.pending.clear();
    publishSummary(false);
  }, [publishSummary]);

  useEffect(() => {
    if (summary.status === "idle") {
      endTrackTransition("primary");
      endTrackTransition("secondary");
    }
  }, [endTrackTransition, summary.status]);

  const suspendForManualTiming = useCallback(() => {
    // Unlike Stop/Revert, taking manual control must preserve current retimed tracks & offset,
    // and preserve secondaryAlignedToPrimaryRef + backup metadata so a subsequent Live Sync save
    // can re-align secondary from its original un-retimed source.
    const curMediaKey = autoSyncMediaKey(srcRef.current);
    manualTimingMediaRef.current = curMediaKey;
    const secApplied = slotsRef.current.secondary.applied;
    if (
      secApplied.changed &&
      secApplied.referenceKind === "primary" &&
      secondaryAlignedToPrimaryRef.current?.mediaKey === curMediaKey
    ) {
      secondaryAlignedToPrimaryRef.current = {
        ...secondaryAlignedToPrimaryRef.current,
        preservedApplied: { ...secApplied },
      };
    }
    for (const role of ["primary", "secondary"] as const) {
      const slot = slotsRef.current[role];
      slot.revertToken += 1;
      slot.activeDispose?.();
      slot.activeDispose = null;
      slot.committingScope = null;
      slot.awaitingCommit = null;
      slot.awaitingRevert = null;
      slot.applied = { ...EMPTY_APPLIED_STATE };
      slot.statusScope = null;
      slot.snapshot = { ...EMPTY_SLOT_SNAPSHOT };
    }
    batchRef.current = { slots: new Set(), pending: new Set(), trigger: "automatic" };
    publishSummary(false);
  }, [publishSummary]);

  const onLiveSyncPrimarySaved = useCallback(
    (saved: LiveSyncSavedTrack) => {
      const curSrc = srcRef.current;
      const curMediaKey = autoSyncMediaKey(curSrc);
      const curSecondary = liveSnapRef.current.subtitleTracks.find((t) => t.secondary) ?? null;
      if (!curSecondary?.external) return;
      const secSlot = slotsRef.current.secondary;
      const alignedRef = secondaryAlignedToPrimaryRef.current;
      const wasPrimaryReferenced =
        secSlot.applied.referenceKind === "primary" || alignedRef?.mediaKey === curMediaKey;
      if (!wasPrimaryReferenced) return;
      const savedPath = saved.source ?? saved.url;
      if (!savedPath) return;

      const overrideFallbackReference: SubtitleCandidateInput = {
        url: savedPath,
        localPath: saved.source ?? undefined,
        format: saved.format ?? undefined,
        lang: saved.lang ?? undefined,
        title: saved.title ?? "Primary subtitle",
        season: curSrc.episode?.season,
        episode: curSrc.episode?.episode,
      };
      beginSlotRun("secondary", {
        manual: false,
        skipEmbedded: true,
        scopeOverride: "selected_only",
        toleranceOverrideMs: 0,
        overrideFallbackReference,
        preservedAppliedOverride: secSlot.applied.changed
          ? secSlot.applied
          : (alignedRef?.preservedApplied ?? null),
        bypassManualTiming: true,
      });
    },
    [beginSlotRun],
  );

  return {
    status: summary.status,
    trigger,
    offsetMs: summary.offsetMs,
    secondaryOffsetMs: summary.secondaryOffsetMs,
    scale: summary.scale,
    withinTolerance: summary.withinTolerance,
    canRevert: summary.canRevert,
    errorMessage: summary.errorMessage,
    errorAction: summary.errorAction,
    noticeSeq,
    transitioningTrack,
    syncedTarget: summary.syncedTarget,
    referenceKind: summary.referenceKind,
    secondaryFailed: summary.secondaryFailed,
    noFitReason: summary.noFitReason,
    run,
    cancel,
    stop,
    revert,
    dismiss,
    suspendForManualTiming,
    secondaryPinnedId,
    secondaryTransitioningTrack,
    onLiveSyncPrimarySaved,
  };
}
