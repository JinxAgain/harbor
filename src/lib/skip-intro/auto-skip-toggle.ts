import type { Settings } from "../settings/types";

export type AutoSkipSettingsSlice = Pick<
  Settings,
  "autoSkipIntro" | "autoSkipRecap" | "autoSkipOutro" | "autoSkipAd" | "adSkipEnabled"
>;

export type AutoSkipSettingsPatch = Partial<
  Pick<Settings, "autoSkipIntro" | "autoSkipRecap" | "autoSkipOutro" | "autoSkipAd">
>;

export function isAutoSkipEnabled(settings: AutoSkipSettingsSlice): boolean {
  return (
    settings.autoSkipIntro ||
    settings.autoSkipRecap ||
    settings.autoSkipOutro ||
    (settings.adSkipEnabled && settings.autoSkipAd)
  );
}

export function nextAutoSkipPatch(settings: AutoSkipSettingsSlice): AutoSkipSettingsPatch {
  const next = !isAutoSkipEnabled(settings);
  return {
    autoSkipIntro: next,
    autoSkipRecap: next,
    autoSkipOutro: next,
    ...(settings.adSkipEnabled || (!next && settings.autoSkipAd) ? { autoSkipAd: next } : {}),
  };
}
