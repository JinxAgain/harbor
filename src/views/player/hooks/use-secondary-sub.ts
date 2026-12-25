import { useEffect, useRef, type RefObject } from "react";
import type { PlayerBridge, PlayerSnapshot, TrackInfo } from "@/lib/player/bridge";
import { resetSecondarySub, useSecondarySubChoice } from "@/lib/player/secondary-sub";
import { pickBestTrack } from "@/lib/subtitles/language";
import { canBeSecondarySub } from "@/lib/player/sub-format";
import { applySecondarySubNative } from "@/lib/player/sub-style";
import type { Settings } from "@/lib/settings";

function autoPick(tracks: TrackInfo[], lang: string, primaryId: string | null): string | null {
  if (!lang.trim()) return null;
  const pool = tracks.filter((t) => t.id !== primaryId && canBeSecondarySub(t));
  return pickBestTrack(pool, [lang])?.id ?? null;
}

export function useSecondarySub({
  bridgeRef,
  snap,
  sourceUrl,
  lang,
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
        canBeSecondarySub(pinnedTrack) &&
        Boolean(lang.trim()) &&
        pickBestTrack([pinnedTrack], [lang]) != null;
      wanted = pinnedEligible ? pinnedTrack.id : autoPick(snap.subtitleTracks, lang, primaryId);
    } else {
      wanted = choice;
    }
    // Gate on the resolved track, not just the id, so an explicit choice from any
    // caller is held to the same text-only rule the automatic pick is.
    const wantedTrack = snap.subtitleTracks.find((t) => t.id === wanted) ?? null;
    const target =
      wantedTrack && wantedTrack.id !== primaryId && canBeSecondarySub(wantedTrack)
        ? wantedTrack.id
        : null;
    if (target === currentId) {
      appliedRef.current = target;
      return;
    }
    if (appliedRef.current === target) return;
    appliedRef.current = target;
    bridge.setSecondarySubtitleTrack(target);
  }, [bridgeRef, choice, lang, snap.subtitleTracks, autoSyncPinnedId, autoSyncTransitioning]);
}
