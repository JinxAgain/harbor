import { isDesktopTauri } from "@/lib/platform";
import type { PlayerBridge, TrackInfo } from "@/lib/player/bridge";
import type { SubtitleSelectionOrigin } from "@/lib/player/subtitle-selection";
import { subtitleTrackDownloadHeaders } from "@/lib/subtitles/provider-auth";
import {
  trackAutoSyncKey,
  type AutoSyncReferenceKind,
  type SubtitleCandidateInput,
} from "@/lib/subtitles/autosync/embedded-sync";
import { parseSubtitle, type SubCue } from "@/lib/subtitles/parser";
import { registerPreparedSubtitle, takePreparedSubtitle } from "@/lib/subtitles/prepared-registry";
import { toSrt } from "@/lib/subtitles/serialize";
import type { SubtitleLoadMetadata } from "@/lib/subtitles/types";

export type AutoSyncScope = { mediaKey: string; trackId: string };
export type AutoSyncRole = "primary" | "secondary";
export type SupportedTextSubFormat = "srt" | "vtt" | "ass" | "ssa";

export type AppliedAutoSyncState = {
  originalTrack: TrackInfo | null;
  replacedSelected: boolean;
  originalTrackId: string | null;
  originalTrackKey: string | null;
  committedTrackId: string | null;
  committedTrackKey: string | null;
  originalBackupPath: string | null;
  originalBackupText: string | null;
  originalBackupFormat: SupportedTextSubFormat | null;
  subDelayBefore: number;
  offsetMs: number | null;
  scale: number | null;
  scope: AutoSyncScope | null;
  changed: boolean;
  referenceKind?: AutoSyncReferenceKind | null;
  referenceTrackKey?: string | null;
};

export const EMPTY_APPLIED_STATE: AppliedAutoSyncState = {
  originalTrack: null,
  replacedSelected: false,
  originalTrackId: null,
  originalTrackKey: null,
  committedTrackId: null,
  committedTrackKey: null,
  originalBackupPath: null,
  originalBackupText: null,
  originalBackupFormat: null,
  subDelayBefore: 0,
  offsetMs: null,
  scale: null,
  scope: null,
  changed: false,
  referenceKind: null,
  referenceTrackKey: null,
};

export function normalizeUrlKey(url: string | null | undefined): string {
  return (url ?? "").replace(/\\/g, "/");
}

export function normalizeTextSubFormat(fmt: string | null | undefined): SupportedTextSubFormat {
  if (fmt === "ass" || fmt === "ssa" || fmt === "vtt") return fmt;
  return "srt";
}

export function matchesCommittedSyncedTrack(
  applied: Pick<AppliedAutoSyncState, "changed" | "committedTrackId" | "committedTrackKey">,
  track: Pick<TrackInfo, "id" | "url" | "originalUrl" | "externalFilename"> | null,
): boolean {
  if (!applied.changed || !track) return false;
  if (applied.committedTrackId != null && track.id === applied.committedTrackId) return true;
  if (applied.committedTrackKey != null && trackAutoSyncKey(track) === applied.committedTrackKey) {
    return true;
  }
  return false;
}

export function shouldResetAutoSyncOnTrackChange(params: {
  mediaKey: string;
  selected: TrackInfo | null;
  selectedSynced: boolean;
  committingScope: AutoSyncScope | null;
  statusScope: AutoSyncScope | null;
  applied: AppliedAutoSyncState;
}): boolean {
  const { mediaKey, selected, selectedSynced, committingScope, statusScope, applied } = params;
  // In-place track replacement emits transient `selected === null` (mpv) and `selectedSynced = true` (HTML5).
  if (committingScope != null && committingScope.mediaKey === mediaKey) {
    return false;
  }
  if (selectedSynced) {
    if (applied.changed && !matchesCommittedSyncedTrack(applied, selected)) {
      return true;
    }
    return false;
  }
  if (!selected || !selected.external) {
    return true;
  }
  if (applied.changed) {
    return true;
  }
  const currentKey = trackAutoSyncKey(selected);
  const scopeMatchesSelected =
    statusScope?.mediaKey === mediaKey && statusScope?.trackId === selected.id;
  return !scopeMatchesSelected && applied.originalTrackKey !== currentKey;
}

function createTextBlobUrl(text: string): { url: string; cleanup: () => void } {
  const blobUrl = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
  return {
    url: blobUrl,
    cleanup: () => URL.revokeObjectURL(blobUrl),
  };
}

export async function commitSyncedSubtitleTrack(params: {
  bridge: Pick<PlayerBridge, "addSubtitle" | "setSubDelay">;
  engine: "html5" | "mpv";
  role?: AutoSyncRole;
  chosenUrl: string;
  retimedPath: string | null;
  retimedText: string;
  format: SupportedTextSubFormat;
  lang?: string;
  title?: string;
  baseMetadata: SubtitleLoadMetadata;
  rawFilename?: string;
  replaceExisting: boolean;
  replaceTrackId?: string;
  commitOrigin: SubtitleSelectionOrigin;
  getCurrentTracks: () => readonly TrackInfo[];
  isStillCurrent: () => boolean;
}): Promise<{
  ok: boolean;
  committedTrackId: string | null;
  committedTrackKey: string | null;
  staleCommit?: boolean;
}> {
  const {
    bridge,
    engine,
    role = "primary",
    chosenUrl,
    retimedPath,
    retimedText,
    format,
    lang,
    title,
    baseMetadata,
    rawFilename,
    replaceExisting,
    replaceTrackId,
    commitOrigin,
    getCurrentTracks,
    isStillCurrent,
  } = params;
  const isSecondary = role === "secondary";

  let playableUrl: string;
  let cleanup = () => {};
  if (engine === "mpv") {
    if (!retimedPath) {
      return { ok: false, committedTrackId: null, committedTrackKey: null };
    }
    playableUrl = retimedPath;
  } else {
    const blob = createTextBlobUrl(retimedText);
    playableUrl = blob.url;
    cleanup = blob.cleanup;
  }

  const cues = parseSubtitle(retimedText, format);
  registerPreparedSubtitle({
    originalUrl: chosenUrl || playableUrl,
    playableUrl,
    format,
    cues,
    text: retimedText,
    encoding: "utf-8",
    encodingHealth: 1,
    encodingDiagnostics: [],
    release: baseMetadata.release,
    rawFilename: rawFilename ?? `synced.${format}`,
    archive: false,
    cleanup,
  });

  const ok = await bridge.addSubtitle(
    playableUrl,
    lang,
    title,
    !isSecondary,
    {
      ...baseMetadata,
      originalUrl: chosenUrl || playableUrl,
      format,
      prepared: true,
      autoSynced: true,
      ...(isSecondary ? { selectSecondary: true } : {}),
      replaceExisting,
      replaceTrackId,
    },
    commitOrigin,
  );

  if (!ok) {
    takePreparedSubtitle(playableUrl)?.cleanup();
    return { ok: false, committedTrackId: null, committedTrackKey: null };
  }

  const tracks = getCurrentTracks();
  const committedTrack =
    tracks.find(
      (t) =>
        (isSecondary ? t.secondary === true : t.selected) &&
        t.autoSynced === true &&
        (!replaceTrackId || t.id !== replaceTrackId),
    ) ?? null;
  // Pre-seed the deterministic source key because HTML5 emits snapshot updates asynchronously
  // after addSubtitle resolves and liveSnapRef may still hold pre-commit tracks here.
  const deterministicKey = normalizeUrlKey(chosenUrl || playableUrl);

  if (!isStillCurrent()) {
    return {
      ok: true,
      staleCommit: true,
      committedTrackId: committedTrack?.id ?? null,
      committedTrackKey: committedTrack ? trackAutoSyncKey(committedTrack) : deterministicKey,
    };
  }

  if (!isSecondary) {
    bridge.setSubDelay(0);
  }
  return {
    ok: true,
    staleCommit: false,
    committedTrackId: committedTrack?.id ?? null,
    committedTrackKey: committedTrack ? trackAutoSyncKey(committedTrack) : deterministicKey,
  };
}

export async function restoreRevertedSubtitleTrack(params: {
  bridge: Pick<PlayerBridge, "addSubtitle" | "setSubtitleTrack" | "setSubDelay"> &
    Partial<Pick<PlayerBridge, "setSecondarySubtitleTrack">>;
  applied: AppliedAutoSyncState;
  currentSelected: TrackInfo | null;
  availableTracks?: readonly TrackInfo[];
  engine: "html5" | "mpv";
  role?: AutoSyncRole;
  commitOrigin: SubtitleSelectionOrigin;
  isCancelled?: () => boolean;
}): Promise<boolean> {
  const {
    bridge,
    applied,
    currentSelected,
    availableTracks,
    engine,
    role = "primary",
    commitOrigin,
    isCancelled,
  } = params;
  const isSecondary = role === "secondary";
  if (!applied.changed) return false;
  if (
    currentSelected &&
    currentSelected.autoSynced === true &&
    !matchesCommittedSyncedTrack(applied, currentSelected)
  ) {
    return false;
  }

  if (applied.replacedSelected && applied.originalTrack) {
    const orig = applied.originalTrack;
    const origUrl = orig.originalUrl || orig.url || orig.externalFilename || "";
    const backupFmt = applied.originalBackupFormat ?? normalizeTextSubFormat(orig.format);

    let playableUrl: string | null = null;
    let cleanup = () => {};
    let usedPrepared = false;

    if (engine === "mpv" && applied.originalBackupPath) {
      playableUrl = applied.originalBackupPath;
      usedPrepared = true;
    } else if (applied.originalBackupText != null && engine !== "mpv") {
      const blob = createTextBlobUrl(applied.originalBackupText);
      playableUrl = blob.url;
      cleanup = blob.cleanup;
      usedPrepared = true;
    } else if (origUrl) {
      playableUrl = origUrl;
    }

    if (playableUrl) {
      if (usedPrepared) {
        const text = applied.originalBackupText ?? "";
        registerPreparedSubtitle({
          originalUrl: origUrl || playableUrl,
          playableUrl,
          format: backupFmt,
          cues: text ? parseSubtitle(text, backupFmt) : [],
          text,
          encoding: "utf-8",
          encodingHealth: 1,
          encodingDiagnostics: [],
          release: orig.release,
          rawFilename: orig.externalFilename ?? `restored.${backupFmt}`,
          archive: false,
          cleanup,
        });
      }
      let ok = false;
      try {
        ok = await bridge.addSubtitle(
          playableUrl,
          orig.lang,
          orig.title,
          !isSecondary,
          {
            ...buildRestoreMetadata(orig),
            originalUrl: origUrl || playableUrl,
            format: backupFmt,
            ...(usedPrepared
              ? {
                  rawFilename: orig.externalFilename ?? `restored.${backupFmt}`,
                  prepared: true,
                }
              : {}),
            autoSynced: false,
            ...(isSecondary ? { selectSecondary: true } : {}),
            replaceExisting: true,
            replaceTrackId: currentSelected?.id,
          },
          commitOrigin,
        );
      } catch (err) {
        if (usedPrepared) {
          takePreparedSubtitle(playableUrl)?.cleanup();
        }
        throw err;
      }
      if (!ok && usedPrepared) {
        takePreparedSubtitle(playableUrl)?.cleanup();
      }
      if (ok && !isSecondary && !isCancelled?.()) {
        bridge.setSubDelay(applied.subDelayBefore);
      }
      return ok;
    }
  }

  if (applied.originalTrackId) {
    if (availableTracks && !availableTracks.some((track) => track.id === applied.originalTrackId)) {
      return false;
    }
    if (isSecondary) {
      bridge.setSecondarySubtitleTrack?.(applied.originalTrackId);
    } else {
      bridge.setSubtitleTrack(applied.originalTrackId, commitOrigin);
      bridge.setSubDelay(applied.subDelayBefore);
    }
    return true;
  }
  return false;
}

export function isAutoSyncEligibleMedia(
  url: string | null | undefined,
  durationSec: number,
  isLive?: boolean,
): boolean {
  if (!url || isLive) return false;
  if (/^(blob|data):/i.test(url)) return false;
  return durationSec >= 60;
}

export function canPrefetchEmbeddedMedia(
  url: string | null | undefined,
  isLive?: boolean,
): boolean {
  if (!url || isLive) return false;
  if (/^(blob|data):/i.test(url)) return false;
  return true;
}

export type AutoSyncRunTarget = {
  sourceTrack: TrackInfo;
  selectedInput: SubtitleCandidateInput;
  replaceTrackId: string;
  preservedApplied: AppliedAutoSyncState | null;
};

function isRetimedAutosyncPath(value: string | null | undefined): boolean {
  return typeof value === "string" && /(?:^|[\\/])autosync_(?!orig_)/i.test(value);
}

/**
 * Resolves the original pre-sync source when re-running auto-sync on an already synced track
 * so repeated clicks of "Re-sync" align the un-retimed source and preserve backup/delay state.
 */
export function resolveAutoSyncRunTarget(params: {
  currentSelected: TrackInfo;
  applied: AppliedAutoSyncState;
  currentMediaKey: string;
  season?: number;
  episode?: number;
  getInlineCues?: () => readonly SubCue[] | null | undefined;
}): AutoSyncRunTarget | null {
  const { currentSelected, applied, currentMediaKey, season, episode, getInlineCues } = params;
  const hasUsableSource = (input: SubtitleCandidateInput): boolean =>
    Boolean(input.localPath) ||
    input.inlineText != null ||
    !/^(blob|data|memory):/i.test(input.url);

  if (!currentSelected.autoSynced) {
    const selectedInput = buildSelectedCandidateInput(currentSelected, { season, episode });
    if (
      selectedInput &&
      !selectedInput.localPath &&
      !selectedInput.inlineText &&
      !/^https?:/i.test(selectedInput.url)
    ) {
      const inlineCues = getInlineCues?.();
      if (inlineCues && inlineCues.length > 0) {
        selectedInput.inlineText = toSrt([...inlineCues]);
        selectedInput.format = "srt";
      }
    }
    if (!selectedInput || !hasUsableSource(selectedInput)) return null;
    return {
      sourceTrack: currentSelected,
      selectedInput,
      replaceTrackId: currentSelected.id,
      preservedApplied: null,
    };
  }

  const sameApplied =
    applied.changed &&
    applied.scope?.mediaKey === currentMediaKey &&
    matchesCommittedSyncedTrack(applied, currentSelected);

  if (sameApplied && applied.replacedSelected && applied.originalTrack) {
    const orig = applied.originalTrack;
    const origSanitized: TrackInfo = isRetimedAutosyncPath(orig.externalFilename)
      ? { ...orig, externalFilename: undefined, prepared: false }
      : orig;
    const selectedInput = buildSelectedCandidateInput(origSanitized, { season, episode });
    if (!selectedInput) return null;
    if (applied.originalBackupPath && !isRetimedAutosyncPath(applied.originalBackupPath)) {
      selectedInput.localPath = applied.originalBackupPath;
    }
    if (applied.originalBackupText != null) {
      selectedInput.inlineText = applied.originalBackupText;
      selectedInput.format = applied.originalBackupFormat ?? selectedInput.format;
    }
    if (!hasUsableSource(selectedInput)) return null;
    return {
      sourceTrack: orig,
      selectedInput,
      replaceTrackId: currentSelected.id,
      preservedApplied: applied,
    };
  }

  // Fallback for an auto-synced alternative track or restored UI state: use its original URL
  // while stripping the temporary `autosync_*` retimed filename so we never feed retimed text back.
  const externalTemp = isRetimedAutosyncPath(currentSelected.externalFilename);
  const sourceUrl =
    currentSelected.originalUrl || (!externalTemp ? currentSelected.url : undefined);
  if (!sourceUrl || /^(blob|data|memory):/i.test(sourceUrl) || isRetimedAutosyncPath(sourceUrl)) {
    return null;
  }
  const sanitized: TrackInfo = {
    ...currentSelected,
    url: sourceUrl,
    originalUrl: sourceUrl,
    externalFilename: externalTemp ? undefined : currentSelected.externalFilename,
    prepared: externalTemp ? false : currentSelected.prepared,
  };
  const selectedInput = buildSelectedCandidateInput(sanitized, { season, episode });
  if (!selectedInput || !hasUsableSource(selectedInput)) return null;
  return {
    sourceTrack: sanitized,
    selectedInput,
    replaceTrackId: currentSelected.id,
    preservedApplied: sameApplied ? applied : null,
  };
}

export function buildSelectedCandidateInput(
  track: TrackInfo,
  context?: { season?: number; episode?: number },
): SubtitleCandidateInput | null {
  const sourceUrl = track.originalUrl || track.url || track.externalFilename;
  if (!sourceUrl) return null;
  const localPath =
    track.prepared &&
    track.externalFilename &&
    !/^(blob|data|memory):/i.test(track.externalFilename)
      ? track.externalFilename
      : !/^(https?|blob|data|memory):/i.test(sourceUrl)
        ? sourceUrl
        : undefined;
  const providerDerived = track.providerDerived ?? Boolean(track.provider);
  const headers =
    !isDesktopTauri() && /^https?:/i.test(sourceUrl)
      ? subtitleTrackDownloadHeaders(track.downloadAuth, sourceUrl, providerDerived)
      : undefined;
  return {
    url: sourceUrl,
    localPath,
    format: track.format,
    lang: track.lang,
    title: track.title,
    release: track.release,
    filename: track.externalFilename,
    season: context?.season,
    episode: context?.episode,
    headers,
    localTrusted: track.localTrusted === true,
    downloadAuth: track.downloadAuth,
    subId: track.subId,
  };
}

export function buildRestoreMetadata(track: TrackInfo): SubtitleLoadMetadata {
  return {
    originalUrl: track.originalUrl ?? track.url,
    downloadAuth: track.downloadAuth,
    format: track.format,
    release: track.release,
    provider: track.provider,
    providerDerived: track.providerDerived,
    localTrusted: track.localTrusted,
    fps: track.fps,
    downloads: track.downloads,
    author: track.author,
    uploadedAt: track.uploadedAt,
    rating: track.rating,
    productionType: track.productionType,
    releaseType: track.releaseType,
    hearingImpaired: track.hearingImpaired,
    forced: track.forced,
    foreignOnly: track.foreignOnly,
    machineTranslated: track.machineTranslated,
    fromTrusted: track.fromTrusted,
    providerMatch: track.providerMatch,
    timingStatus: track.timingStatus,
    timingMeasurementStatus: track.timingMeasurementStatus,
    matchExplanation: track.matchExplanation,
    autoSelectionEligible: track.autoSelectionEligible,
    matchScore: track.matchScore,
    matchConfidence: track.matchConfidence,
    matchReasons: track.matchReasons,
    subId: track.subId,
  };
}

/**
 * Builds a reference subtitle input from the currently active primary track so secondary
 * subtitles can align against it when the video container has no usable embedded subtitles.
 * Unlike `resolveAutoSyncRunTarget`, this intentionally preserves retimed local paths so
 * the secondary subtitle aligns to the primary track's live (already-synced) timeline.
 */
export function buildFallbackPrimaryReferenceInput(
  primaryTrack: TrackInfo | null | undefined,
  context?: { season?: number; episode?: number },
  getInlineCues?: () => readonly SubCue[] | null | undefined,
): SubtitleCandidateInput | null {
  if (!primaryTrack) return null;
  const externalPath =
    primaryTrack.externalFilename &&
    !/^(blob|data|memory|https?):/i.test(primaryTrack.externalFilename)
      ? primaryTrack.externalFilename
      : undefined;
  const sourceUrl =
    primaryTrack.originalUrl || primaryTrack.url || externalPath || `id:${primaryTrack.id}`;
  const input = buildSelectedCandidateInput(primaryTrack, context) ?? {
    url: sourceUrl,
    format: primaryTrack.format,
    lang: primaryTrack.lang,
    title: primaryTrack.title,
    release: primaryTrack.release,
    filename: primaryTrack.externalFilename,
    season: context?.season,
    episode: context?.episode,
  };
  if (externalPath && !input.localPath) {
    input.localPath = externalPath;
  }
  if (!input.localPath && !input.inlineText && !/^https?:/i.test(input.url)) {
    const inlineCues = getInlineCues?.();
    if (inlineCues && inlineCues.length > 0) {
      input.inlineText = toSrt([...inlineCues]);
      input.format = "srt";
    }
  }
  const usable =
    Boolean(input.localPath) || input.inlineText != null || /^https?:/i.test(input.url);
  return usable ? input : null;
}

export type SlotAutoSyncStatus =
  | "idle"
  | "analyzing"
  | "reverting"
  | "synced"
  | "within-tolerance"
  | "no-fit"
  | "no-embedded"
  | "error";

export type SlotAutoSyncSnapshot = {
  status: SlotAutoSyncStatus;
  offsetMs: number | null;
  scale: number | null;
  withinTolerance: boolean;
  canRevert: boolean;
  errorMessage: string | null;
  errorAction: "run" | "revert";
  referenceKind: AutoSyncReferenceKind | null;
  noFitReason?: "incompatible" | null;
};

export type DualAutoSyncSummary = {
  status: SlotAutoSyncStatus;
  offsetMs: number | null;
  secondaryOffsetMs: number | null;
  scale: number | null;
  withinTolerance: boolean;
  canRevert: boolean;
  errorMessage: string | null;
  errorAction: "run" | "revert";
  syncedTarget: "primary" | "secondary" | "both" | null;
  referenceKind: AutoSyncReferenceKind | null;
  secondaryFailed: boolean;
  noFitReason: "incompatible" | null;
};

export function summarizeDualAutoSyncNotice(params: {
  primary: SlotAutoSyncSnapshot;
  secondary: SlotAutoSyncSnapshot;
  batchSlots: ReadonlySet<AutoSyncRole>;
}): DualAutoSyncSummary {
  const { primary, secondary, batchSlots } = params;
  const anyCanRevert = primary.canRevert || secondary.canRevert;

  if (primary.status === "reverting" || secondary.status === "reverting") {
    return {
      status: "reverting",
      offsetMs: primary.offsetMs,
      secondaryOffsetMs: secondary.offsetMs,
      scale: primary.scale ?? secondary.scale,
      withinTolerance: false,
      canRevert: anyCanRevert,
      errorMessage: null,
      errorAction: "run",
      syncedTarget: null,
      referenceKind: null,
      secondaryFailed: false,
      noFitReason: null,
    };
  }

  if (primary.status === "analyzing" || secondary.status === "analyzing") {
    return {
      status: "analyzing",
      offsetMs: primary.offsetMs,
      secondaryOffsetMs: secondary.offsetMs,
      scale: primary.scale ?? secondary.scale,
      withinTolerance: false,
      canRevert: anyCanRevert,
      errorMessage: null,
      errorAction: "run",
      syncedTarget: null,
      referenceKind: null,
      secondaryFailed: false,
      noFitReason: null,
    };
  }

  const hasPrimary = batchSlots.has("primary");
  const hasSecondary = batchSlots.has("secondary");

  if (hasPrimary && hasSecondary) {
    if (primary.status === "synced" && secondary.status === "synced") {
      return {
        status: "synced",
        offsetMs: primary.offsetMs,
        secondaryOffsetMs: secondary.offsetMs,
        scale: primary.scale,
        withinTolerance: false,
        canRevert: anyCanRevert,
        errorMessage: null,
        errorAction: "run",
        syncedTarget: "both",
        referenceKind: secondary.referenceKind ?? primary.referenceKind ?? "embedded",
        secondaryFailed: false,
        noFitReason: null,
      };
    }
    if (primary.status === "synced") {
      const secFailed =
        secondary.status === "no-fit" ||
        secondary.status === "error" ||
        secondary.status === "no-embedded";
      return {
        status: "synced",
        offsetMs: primary.offsetMs,
        secondaryOffsetMs: secondary.offsetMs,
        scale: primary.scale,
        withinTolerance: false,
        canRevert: anyCanRevert,
        errorMessage: null,
        errorAction: "run",
        syncedTarget: "primary",
        referenceKind: primary.referenceKind ?? "embedded",
        secondaryFailed: secFailed,
        noFitReason: secFailed ? (secondary.noFitReason ?? null) : null,
      };
    }
    if (secondary.status === "synced") {
      return {
        status: "synced",
        offsetMs: secondary.offsetMs,
        secondaryOffsetMs: secondary.offsetMs,
        scale: secondary.scale,
        withinTolerance: false,
        canRevert: anyCanRevert,
        errorMessage: null,
        errorAction: "run",
        syncedTarget: "secondary",
        referenceKind: secondary.referenceKind ?? "embedded",
        secondaryFailed: false,
        noFitReason: null,
      };
    }
    if (
      (primary.status === "within-tolerance" && secondary.status === "within-tolerance") ||
      (primary.status === "no-embedded" &&
        secondary.status === "within-tolerance" &&
        secondary.referenceKind === "primary") ||
      (primary.status === "within-tolerance" && secondary.status === "idle") ||
      (secondary.status === "within-tolerance" && primary.status === "idle")
    ) {
      return {
        status: "within-tolerance",
        offsetMs: primary.status === "within-tolerance" ? primary.offsetMs : secondary.offsetMs,
        secondaryOffsetMs: secondary.offsetMs,
        scale: primary.scale ?? secondary.scale,
        withinTolerance: true,
        canRevert: anyCanRevert,
        errorMessage: null,
        errorAction: "run",
        syncedTarget: null,
        referenceKind: secondary.referenceKind ?? primary.referenceKind ?? null,
        secondaryFailed: false,
        noFitReason: null,
      };
    }
    if (primary.status === "error" || secondary.status === "error") {
      const errSlot = primary.status === "error" ? primary : secondary;
      return {
        status: "error",
        offsetMs: primary.offsetMs,
        secondaryOffsetMs: secondary.offsetMs,
        scale: primary.scale ?? secondary.scale,
        withinTolerance: false,
        canRevert: anyCanRevert,
        errorMessage: errSlot.errorMessage,
        errorAction: errSlot.errorAction,
        syncedTarget: null,
        referenceKind: null,
        secondaryFailed: secondary.status === "error",
        noFitReason: null,
      };
    }
    if (primary.status === "no-fit" || secondary.status === "no-fit") {
      return {
        status: "no-fit",
        offsetMs: primary.offsetMs,
        secondaryOffsetMs: secondary.offsetMs,
        scale: primary.scale ?? secondary.scale,
        withinTolerance: false,
        canRevert: anyCanRevert,
        errorMessage: null,
        errorAction: "run",
        syncedTarget: null,
        referenceKind: null,
        secondaryFailed: secondary.status === "no-fit",
        noFitReason: primary.noFitReason ?? secondary.noFitReason ?? null,
      };
    }
    if (primary.status === "no-embedded" || secondary.status === "no-embedded") {
      return {
        status: "no-embedded",
        offsetMs: null,
        secondaryOffsetMs: null,
        scale: null,
        withinTolerance: false,
        canRevert: anyCanRevert,
        errorMessage: null,
        errorAction: "run",
        syncedTarget: null,
        referenceKind: null,
        secondaryFailed: false,
        noFitReason: null,
      };
    }
  }

  if (hasSecondary && !hasPrimary) {
    return {
      status: secondary.status,
      offsetMs: secondary.offsetMs,
      secondaryOffsetMs: secondary.offsetMs,
      scale: secondary.scale,
      withinTolerance: secondary.withinTolerance,
      canRevert: anyCanRevert,
      errorMessage: secondary.errorMessage,
      errorAction: secondary.errorAction,
      syncedTarget: secondary.status === "synced" ? "secondary" : null,
      referenceKind: secondary.referenceKind,
      secondaryFailed: secondary.status === "no-fit" || secondary.status === "error",
      noFitReason: secondary.noFitReason ?? null,
    };
  }

  if (hasPrimary && !hasSecondary) {
    return {
      status: primary.status,
      offsetMs: primary.offsetMs,
      secondaryOffsetMs: secondary.offsetMs,
      scale: primary.scale,
      withinTolerance: primary.withinTolerance,
      canRevert: anyCanRevert,
      errorMessage: primary.errorMessage,
      errorAction: primary.errorAction,
      syncedTarget: primary.status === "synced" ? "primary" : null,
      referenceKind: primary.referenceKind,
      secondaryFailed: false,
      noFitReason: primary.noFitReason ?? null,
    };
  }

  // Fallback when no active batch (e.g. steady-state after dismissal or track reset).
  if (primary.status === "synced" && secondary.status === "synced") {
    return {
      status: "synced",
      offsetMs: primary.offsetMs,
      secondaryOffsetMs: secondary.offsetMs,
      scale: primary.scale,
      withinTolerance: false,
      canRevert: anyCanRevert,
      errorMessage: null,
      errorAction: "run",
      syncedTarget: "both",
      referenceKind: secondary.referenceKind ?? primary.referenceKind ?? "embedded",
      secondaryFailed: false,
      noFitReason: null,
    };
  }
  if (primary.status === "synced") {
    return {
      status: "synced",
      offsetMs: primary.offsetMs,
      secondaryOffsetMs: secondary.offsetMs,
      scale: primary.scale,
      withinTolerance: false,
      canRevert: anyCanRevert,
      errorMessage: null,
      errorAction: "run",
      syncedTarget: "primary",
      referenceKind: primary.referenceKind ?? "embedded",
      secondaryFailed: false,
      noFitReason: null,
    };
  }
  if (secondary.status === "synced") {
    return {
      status: "synced",
      offsetMs: secondary.offsetMs,
      secondaryOffsetMs: secondary.offsetMs,
      scale: secondary.scale,
      withinTolerance: false,
      canRevert: anyCanRevert,
      errorMessage: null,
      errorAction: "run",
      syncedTarget: "secondary",
      referenceKind: secondary.referenceKind ?? "embedded",
      secondaryFailed: false,
      noFitReason: null,
    };
  }

  return {
    status: "idle",
    offsetMs: null,
    secondaryOffsetMs: null,
    scale: null,
    withinTolerance: false,
    canRevert: anyCanRevert,
    errorMessage: null,
    errorAction: "run",
    syncedTarget: null,
    referenceKind: null,
    secondaryFailed: false,
    noFitReason: null,
  };
}
