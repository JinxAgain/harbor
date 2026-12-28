import { useEffect, useRef, type RefObject } from "react";
import type { PlayerBridge, PlayerSnapshot, TrackInfo } from "@/lib/player/bridge";
import { resetSecondarySub, useSecondarySubChoice } from "@/lib/player/secondary-sub";
import { langScore, pickBestTrack } from "@/lib/subtitles/language";
import { subtitleConfidenceRank } from "@/lib/subtitles/release-match";
import { canBeSecondarySub, isImageSubTrack } from "@/lib/player/sub-format";
import { applySecondarySubNative } from "@/lib/player/sub-style";
import type { Settings } from "@/lib/settings";

export type SecondarySubPickOptions = {
  preferEmbedded?: boolean;
  allowBitmap?: boolean;
};

function isCompatibleSecondaryTrack(track: TrackInfo): boolean {
  return (
    track.matchConfidence !== "incompatible" &&
    track.timingStatus !== "different-cut" &&
    track.timingStatus !== "invalid"
  );
}

export function pickBestSecondaryTrack(
  tracks: readonly TrackInfo[],
  lang: string,
  primaryId: string | null,
  options?: SecondarySubPickOptions,
): TrackInfo | null {
  if (!lang.trim()) return null;
  const allowBitmap = options?.allowBitmap === true;
  const preferEmbedded = options?.preferEmbedded === true;
  const candidates = tracks.filter(
    (t) =>
      t.id !== primaryId &&
      canBeSecondarySub(t, { allowBitmap }) &&
      t.forced !== true &&
      t.foreignOnly !== true &&
      langScore(t.lang ?? "", [lang]) >= 0,
  );
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    const textDelta = Number(!isImageSubTrack(b)) - Number(!isImageSubTrack(a));
    if (textDelta !== 0) return textDelta;
    const compatDelta =
      Number(isCompatibleSecondaryTrack(b)) - Number(isCompatibleSecondaryTrack(a));
    if (compatDelta !== 0) return compatDelta;
    if (preferEmbedded) {
      const embeddedDelta = Number(!b.external) - Number(!a.external);
      if (embeddedDelta !== 0) return embeddedDelta;
    }
    const timingDelta = Number(b.timingStatus === "aligned") - Number(a.timingStatus === "aligned");
    if (timingDelta !== 0) return timingDelta;
    const confidenceDelta =
      subtitleConfidenceRank(b.matchConfidence ?? (b.external ? "low" : "medium")) -
      subtitleConfidenceRank(a.matchConfidence ?? (a.external ? "low" : "medium"));
    if (confidenceDelta !== 0) return confidenceDelta;
    const scoreDelta = (b.matchScore ?? 0) - (a.matchScore ?? 0);
    if (scoreDelta !== 0) return scoreDelta;
    return Number(b.default === true) - Number(a.default === true);
  });
  return candidates[0] ?? null;
}

export function useSecondarySub({
  bridgeRef,
  snap,
  sourceUrl,
  lang,
  allowBitmap = false,
  preferEmbedded = false,
  nativeReady,
  nativeRender,
  bridgeKey,
  placement,
  marginY,
  autoSyncPinnedId,
  autoSyncTransitioning,
}: {
  bridgeRef: RefObject<PlayerBridge | null>;
  snap: PlayerSnapshot;
  sourceUrl: string;
  lang: string;
  allowBitmap?: boolean;
  preferEmbedded?: boolean;
  nativeReady: boolean;
  nativeRender: boolean;
  bridgeKey: string | number;
  placement: Settings["subSecondaryPlacement"];
  marginY: number;
  autoSyncPinnedId?: string | null;
  autoSyncTransitioning?: boolean;
}): void {
  const choice = useSecondarySubChoice();
  const appliedRef = useRef<string | null | undefined>(undefined);

  useEffect(() => {
    if (!nativeReady) return;
    void applySecondarySubNative(nativeRender, placement, marginY);
    return () => {
      void applySecondarySubNative(false, placement, marginY);
    };
  }, [nativeReady, nativeRender, bridgeKey, sourceUrl, placement, marginY]);

  useEffect(() => {
    appliedRef.current = undefined;
    resetSecondarySub();
  }, [sourceUrl]);

  useEffect(() => {
    if (autoSyncTransitioning) return;
    const bridge = bridgeRef.current;
    if (!bridge) return;
    const primaryId = snap.subtitleTracks.find((t) => t.selected)?.id ?? null;
    const currentId = snap.subtitleTracks.find((t) => t.secondary)?.id ?? null;
    let wanted: string | null;
    if (choice === "auto") {
      const pinnedTrack = autoSyncPinnedId
        ? (snap.subtitleTracks.find((t) => t.id === autoSyncPinnedId) ?? null)
        : null;
      const pinnedEligible =
        pinnedTrack != null &&
        pinnedTrack.id !== primaryId &&
        canBeSecondarySub(pinnedTrack, { allowBitmap }) &&
        Boolean(lang.trim()) &&
        pickBestTrack([pinnedTrack], [lang]) != null;
      wanted = pinnedEligible
        ? pinnedTrack.id
        : (pickBestSecondaryTrack(snap.subtitleTracks, lang, primaryId, {
            allowBitmap,
            preferEmbedded,
          })?.id ?? null);
    } else {
      wanted = choice;
    }
    const wantedTrack = snap.subtitleTracks.find((t) => t.id === wanted) ?? null;
    const target =
      wantedTrack && wantedTrack.id !== primaryId && canBeSecondarySub(wantedTrack, { allowBitmap })
        ? wantedTrack.id
        : null;
    if (target === currentId) {
      appliedRef.current = target;
      return;
    }
    if (appliedRef.current === target) return;
    appliedRef.current = target;
    bridge.setSecondarySubtitleTrack(target);
  }, [
    bridgeRef,
    choice,
    lang,
    allowBitmap,
    preferEmbedded,
    snap.subtitleTracks,
    autoSyncPinnedId,
    autoSyncTransitioning,
  ]);
}
