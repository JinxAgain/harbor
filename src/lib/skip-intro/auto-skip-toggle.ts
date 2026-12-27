import { useSyncExternalStore } from "react";
import type { Settings } from "../settings/types";

export type AutoSkipSettingsSlice = Pick<
  Settings,
  "autoSkipIntro" | "autoSkipRecap" | "autoSkipOutro" | "autoSkipAd" | "adSkipEnabled"
>;

export type AutoSkipSettingsPatch = Partial<
  Pick<Settings, "autoSkipIntro" | "autoSkipRecap" | "autoSkipOutro" | "autoSkipAd">
>;

export type AutoSkipMask = Pick<
  Settings,
  "autoSkipIntro" | "autoSkipRecap" | "autoSkipOutro" | "autoSkipAd"
>;

const REMEMBERED_AUTO_SKIP_MASK_KEY = "harbor.autoSkip.savedMask.v1";

export function isAutoSkipEnabled(settings: AutoSkipSettingsSlice): boolean {
  return (
    settings.autoSkipIntro ||
    settings.autoSkipRecap ||
    settings.autoSkipOutro ||
    (settings.adSkipEnabled && settings.autoSkipAd)
  );
}

export function captureAutoSkipMask(settings: AutoSkipSettingsSlice): AutoSkipMask {
  return {
    autoSkipIntro: settings.autoSkipIntro,
    autoSkipRecap: settings.autoSkipRecap,
    autoSkipOutro: settings.autoSkipOutro,
    autoSkipAd: settings.adSkipEnabled && settings.autoSkipAd,
  };
}

export function nextAutoSkipPatch(
  settings: AutoSkipSettingsSlice,
  remembered?: AutoSkipMask | null,
): AutoSkipSettingsPatch {
  const next = !isAutoSkipEnabled(settings);
  if (!next) {
    return {
      autoSkipIntro: false,
      autoSkipRecap: false,
      autoSkipOutro: false,
      ...(settings.adSkipEnabled || settings.autoSkipAd ? { autoSkipAd: false } : {}),
    };
  }
  const usable =
    remembered != null &&
    isAutoSkipEnabled({ ...remembered, adSkipEnabled: settings.adSkipEnabled });
  if (usable) {
    return {
      autoSkipIntro: remembered.autoSkipIntro,
      autoSkipRecap: remembered.autoSkipRecap,
      autoSkipOutro: remembered.autoSkipOutro,
      ...(settings.adSkipEnabled ? { autoSkipAd: remembered.autoSkipAd } : {}),
    };
  }
  return {
    autoSkipIntro: true,
    autoSkipRecap: true,
    autoSkipOutro: true,
    ...(settings.adSkipEnabled ? { autoSkipAd: true } : {}),
  };
}

export function readRememberedAutoSkipMask(): AutoSkipMask | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(REMEMBERED_AUTO_SKIP_MASK_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<AutoSkipMask>;
    if (
      typeof parsed.autoSkipIntro !== "boolean" ||
      typeof parsed.autoSkipRecap !== "boolean" ||
      typeof parsed.autoSkipOutro !== "boolean" ||
      typeof parsed.autoSkipAd !== "boolean"
    ) {
      return null;
    }
    return {
      autoSkipIntro: parsed.autoSkipIntro,
      autoSkipRecap: parsed.autoSkipRecap,
      autoSkipOutro: parsed.autoSkipOutro,
      autoSkipAd: parsed.autoSkipAd,
    };
  } catch {
    return null;
  }
}

export function writeRememberedAutoSkipMask(mask: AutoSkipMask): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(REMEMBERED_AUTO_SKIP_MASK_KEY, JSON.stringify(mask));
  } catch {
    // Ignore storage quota/access errors.
  }
}

export function computeToggleAutoSkipPatch(settings: AutoSkipSettingsSlice): AutoSkipSettingsPatch {
  if (isAutoSkipEnabled(settings)) {
    writeRememberedAutoSkipMask(captureAutoSkipMask(settings));
    return nextAutoSkipPatch(settings);
  }
  return nextAutoSkipPatch(settings, readRememberedAutoSkipMask());
}

export type HdrAutoSkipBridge = {
  active: boolean;
  toggle: () => void;
};

let hdrAutoSkipBridge: HdrAutoSkipBridge | null = null;
const hdrAutoSkipSubs = new Set<() => void>();

export function publishHdrAutoSkipBridge(bridge: HdrAutoSkipBridge | null): void {
  hdrAutoSkipBridge = bridge;
  for (const fn of hdrAutoSkipSubs) fn();
}

export function getHdrAutoSkipBridge(): HdrAutoSkipBridge | null {
  return hdrAutoSkipBridge;
}

export function useHdrAutoSkipBridge(): HdrAutoSkipBridge | null {
  return useSyncExternalStore(
    (fn) => {
      hdrAutoSkipSubs.add(fn);
      return () => {
        hdrAutoSkipSubs.delete(fn);
      };
    },
    getHdrAutoSkipBridge,
    getHdrAutoSkipBridge,
  );
}
