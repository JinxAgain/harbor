import { useSyncExternalStore } from "react";
import type { TrackInfo } from "./bridge";
import { canBeSecondarySub, isImageSubTrack } from "./sub-format";
import { langScore } from "../subtitles/language";
import { subtitleConfidenceRank } from "../subtitles/release-match";

export type SecondarySubChoice = string | null | "auto";

export type SecondarySubPickOptions = {
  preferEmbedded?: boolean;
  allowBitmap?: boolean;
};

export type SecondarySubToggleResolution =
  | { kind: "turn-off"; previousTrackId: string }
  | { kind: "turn-on-remembered"; track: TrackInfo }
  | { kind: "turn-on-auto"; track: TrackInfo }
  | { kind: "missing-language" }
  | { kind: "no-matching-track"; lang: string };

let choice: SecondarySubChoice = "auto";
let rememberedTrackId: string | null = null;
const listeners = new Set<() => void>();

function publish(next: SecondarySubChoice): void {
  if (choice === next) return;
  choice = next;
  listeners.forEach((l) => l());
}

export function setSecondarySub(id: string | null): void {
  publish(id);
}

export function setSecondarySubAuto(): void {
  publish("auto");
}

export function rememberSecondarySub(id: string | null): void {
  rememberedTrackId = id;
}

export function getRememberedSecondarySub(): string | null {
  return rememberedTrackId;
}

export function resetSecondarySub(): void {
  rememberedTrackId = null;
  publish("auto");
}

export function getSecondarySubSelectionOrigin(): "automatic" | "manual" {
  return choice === "auto" ? "automatic" : "manual";
}

export function adoptSecondarySubTrackId(previousId: string | null, nextId: string | null): void {
  if (previousId != null && rememberedTrackId === previousId && nextId != null) {
    rememberedTrackId = nextId;
  }
  if (choice === "auto" || choice === null) return;
  if (previousId != null && choice === previousId && nextId != null) {
    publish(nextId);
  }
}

export function useSecondarySubChoice(): SecondarySubChoice {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => choice,
    (): SecondarySubChoice => "auto",
  );
}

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

export function resolveSecondarySubToggle(params: {
  tracks: readonly TrackInfo[];
  secondarySubLang: string;
  rememberedTrackId: string | null;
  allowBitmap: boolean;
  preferEmbedded: boolean;
}): SecondarySubToggleResolution {
  const { tracks, secondarySubLang, rememberedTrackId: remembered, allowBitmap, preferEmbedded } =
    params;
  const currentSecondary = tracks.find((t) => t.secondary) ?? null;
  if (currentSecondary) {
    return { kind: "turn-off", previousTrackId: currentSecondary.id };
  }
  const primaryId = tracks.find((t) => t.selected)?.id ?? null;
  if (remembered) {
    const rememberedTrack = tracks.find((t) => t.id === remembered) ?? null;
    if (
      rememberedTrack &&
      rememberedTrack.id !== primaryId &&
      canBeSecondarySub(rememberedTrack, { allowBitmap })
    ) {
      return { kind: "turn-on-remembered", track: rememberedTrack };
    }
  }
  const trimmedLang = secondarySubLang.trim();
  if (!trimmedLang) {
    return { kind: "missing-language" };
  }
  const autoTrack = pickBestSecondaryTrack(tracks, trimmedLang, primaryId, {
    allowBitmap,
    preferEmbedded,
  });
  if (autoTrack) {
    return { kind: "turn-on-auto", track: autoTrack };
  }
  return { kind: "no-matching-track", lang: trimmedLang };
}

export type SecondarySubToggleBridge = {
  active: boolean;
  label: string | null;
  toggle: () => void;
};

let secondarySubToggleBridge: SecondarySubToggleBridge | null = null;
const secondarySubToggleSubs = new Set<() => void>();

export function publishSecondarySubToggleBridge(bridge: SecondarySubToggleBridge | null): void {
  secondarySubToggleBridge = bridge;
  for (const fn of secondarySubToggleSubs) fn();
}

export function getSecondarySubToggleBridge(): SecondarySubToggleBridge | null {
  return secondarySubToggleBridge;
}

export function useSecondarySubToggleBridge(): SecondarySubToggleBridge | null {
  return useSyncExternalStore(
    (fn) => {
      secondarySubToggleSubs.add(fn);
      return () => {
        secondarySubToggleSubs.delete(fn);
      };
    },
    getSecondarySubToggleBridge,
    getSecondarySubToggleBridge,
  );
}
