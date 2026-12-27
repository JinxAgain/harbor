import { useEffect, useMemo, useRef, useState } from "react";
import { usePlaybackPositionGated } from "@/lib/player/playback-clock";
import { SkipPill } from "@/components/player/skip-pill";
import { BpSkipPill } from "@/views/big-picture/player/bp-skip-pill";
import { activeSegment, type SkipSegment } from "@/lib/skip-intro";
import { useSettings } from "@/lib/settings";
import type { SpoilerMask } from "@/lib/spoilers";
import type { PlayEpisode } from "@/lib/view";

export function nextEpisodeLead(setting: number, durationSec: number): number {
  if (setting === 0) return 0;
  if (setting > 0) return setting;
  return Math.min(45, Math.max(15, Math.round(durationSec * 0.04)));
}

export function SkipPillContainer({
  engine,
  skipSegments,
  durationSec,
  hasNextEpisode,
  hasNextEpDisplay,
  nextEp,
  nextEpMask,
  visible,
  allowAutoSkip = true,
  showUi = true,
  tenFoot = false,
  onSkip,
  onNextEpisode,
  onCancelAutoNext,
}: {
  engine: "html5" | "mpv";
  skipSegments: SkipSegment[];
  durationSec: number;
  hasNextEpisode: boolean;
  hasNextEpDisplay: boolean;
  nextEp: PlayEpisode | null;
  nextEpMask?: SpoilerMask;
  visible: boolean;
  allowAutoSkip?: boolean;
  /** Render the visual skip / up-next pill. Set false in PiP to keep background auto-skip active without overlays. */
  showUi?: boolean;
  /** Swap the mouse pill for the D-pad one. All the timing logic is shared. */
  tenFoot?: boolean;
  onSkip: (sec: number) => void;
  onNextEpisode: () => void;
  onCancelAutoNext: () => void;
}) {
  const { settings } = useSettings();
  const leadSec = nextEpisodeLead(settings.nextEpisodeLeadSec, durationSec);
  const anyAutoSkip =
    Boolean(settings.autoSkipIntro) ||
    Boolean(settings.autoSkipRecap) ||
    Boolean(settings.autoSkipOutro) ||
    Boolean(settings.adSkipEnabled && settings.autoSkipAd);
  const needsClock = showUi
    ? skipSegments.length > 0 ||
      ((hasNextEpisode || hasNextEpDisplay) && durationSec > 0 && leadSec > 0)
    : allowAutoSkip && anyAutoSkip && skipSegments.length > 0;
  const positionSec = usePlaybackPositionGated(needsClock);
  const realActiveSkip = activeSegment(skipSegments, positionSec);
  const syntheticOutro = useMemo(() => {
    if (realActiveSkip) return null;
    if (!hasNextEpisode && !hasNextEpDisplay) return null;
    if (durationSec <= 0) return null;
    if (leadSec <= 0) return null;
    const remaining = durationSec - positionSec;
    if (remaining > leadSec || remaining < 0.5) return null;
    const hasRealOutro = skipSegments.some((s) => s.kind === "outro");
    if (hasRealOutro) return null;
    return {
      kind: "outro" as const,
      startSec: Math.max(0, durationSec - leadSec),
      endSec: durationSec,
      source: "chapters" as const,
    };
  }, [
    realActiveSkip,
    hasNextEpisode,
    hasNextEpDisplay,
    durationSec,
    positionSec,
    skipSegments,
    leadSec,
  ]);
  const remainingSec = Math.max(0, durationSec - positionSec);

  const autoSkippedRef = useRef<SkipSegment | null>(null);
  useEffect(() => {
    autoSkippedRef.current = null;
  }, [skipSegments]);
  useEffect(() => {
    if (!allowAutoSkip || positionSec <= 0 || !realActiveSkip) return;
    const wantSkip =
      (realActiveSkip.kind === "intro" && settings.autoSkipIntro) ||
      (realActiveSkip.kind === "recap" && settings.autoSkipRecap) ||
      (realActiveSkip.kind === "outro" && settings.autoSkipOutro) ||
      (realActiveSkip.kind === "ad" && settings.adSkipEnabled && settings.autoSkipAd);
    if (!wantSkip) return;
    if (autoSkippedRef.current === realActiveSkip) return;
    autoSkippedRef.current = realActiveSkip;
    onSkip(realActiveSkip.endSec);
  }, [
    settings.autoSkipIntro,
    settings.autoSkipRecap,
    settings.autoSkipOutro,
    settings.adSkipEnabled,
    settings.autoSkipAd,
    allowAutoSkip,
    positionSec,
    realActiveSkip,
    onSkip,
  ]);

  const [autoHiddenKey, setAutoHiddenKey] = useState<string | null>(null);
  const [dismissedKeys, setDismissedKeys] = useState<Set<string>>(() => new Set());
  const prevSkipKeyRef = useRef<string | null>(null);
  useEffect(() => {
    setAutoHiddenKey(null);
    setDismissedKeys(new Set());
    prevSkipKeyRef.current = null;
  }, [skipSegments]);
  const buttonKey =
    showUi && realActiveSkip && settings.showSkipButton
      ? `${realActiveSkip.kind}:${Math.round(realActiveSkip.startSec)}:${Math.round(realActiveSkip.endSec)}`
      : null;
  useEffect(() => {
    if (!buttonKey || settings.skipButtonHideSec <= 0) return;
    const id = window.setTimeout(
      () => setAutoHiddenKey(buttonKey),
      settings.skipButtonHideSec * 1000,
    );
    return () => window.clearTimeout(id);
  }, [buttonKey, settings.skipButtonHideSec]);
  useEffect(() => {
    if (prevSkipKeyRef.current && prevSkipKeyRef.current !== buttonKey) {
      const previousKey = prevSkipKeyRef.current;
      setAutoHiddenKey((prev) => (prev === previousKey ? null : prev));
      setDismissedKeys((prev) => {
        if (!prev.has(previousKey)) return prev;
        const next = new Set(prev);
        next.delete(previousKey);
        return next;
      });
    }
    prevSkipKeyRef.current = buttonKey;
  }, [buttonKey]);
  const skipHidden =
    buttonKey != null && (buttonKey === autoHiddenKey || dismissedKeys.has(buttonKey));
  const displaySkip = settings.showSkipButton && !skipHidden ? realActiveSkip : null;
  const activeSkip = displaySkip ?? syntheticOutro;

  if (!showUi) return null;

  const shared = {
    segment: activeSkip,
    hasNextEp: hasNextEpDisplay && leadSec > 0,
    canPlayNext: hasNextEpisode,
    nextEp,
    nextEpMask,
    remainingSec,
    leadSec,
    visible,
    onSkip: () => {
      if (activeSkip) onSkip(activeSkip.endSec);
    },
    onNextEpisode,
    onCancelAutoNext,
    onDismiss:
      displaySkip && buttonKey
        ? () => setDismissedKeys((prev) => new Set(prev).add(buttonKey))
        : undefined,
  };

  if (tenFoot) return <BpSkipPill {...shared} />;
  return <SkipPill engine={engine} {...shared} />;
}
