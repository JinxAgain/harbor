import { useEffect, useRef, type RefObject } from "react";
import type { PlayerBridge, PlayerSnapshot } from "@/lib/player/bridge";
import {
  pickBestSecondaryTrack,
  resetSecondarySub,
  useSecondarySubChoice,
  type SecondarySubPickOptions,
} from "@/lib/player/secondary-sub";
import { pickBestTrack } from "@/lib/subtitles/language";
import { canBeSecondarySub } from "@/lib/player/sub-format";
import { applySecondarySubNative } from "@/lib/player/sub-style";
import type { Settings } from "@/lib/settings";

export { pickBestSecondaryTrack, type SecondarySubPickOptions };

export function useSecondarySub({
  bridgeRef,
  snap,
  sourceUrl,
  lang,
  enabled = true,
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
  enabled?: boolean;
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
      if (!enabled) {
        wanted = null;
      } else {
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
      }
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
    enabled,
    lang,
    allowBitmap,
    preferEmbedded,
    snap.subtitleTracks,
    autoSyncPinnedId,
    autoSyncTransitioning,
  ]);
}
