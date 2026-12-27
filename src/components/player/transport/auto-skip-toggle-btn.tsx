import { FastForward } from "lucide-react";
import { useT } from "@/lib/i18n";
import { getCustomIcon, type CustomIconMap } from "@/lib/player-chrome";
import { useSettings } from "@/lib/settings";
import {
  computeToggleAutoSkipPatch,
  isAutoSkipEnabled,
  useHdrAutoSkipBridge,
} from "@/lib/skip-intro/auto-skip-toggle";
import { BigButton } from "./big-button";
import { CustomIcon } from "./custom-icon-renderer";
import { StremioBtn } from "./stremio-btn";
import { Tooltip } from "./tooltip";

function useAutoSkipToggle(previewState?: string) {
  const { settings, update } = useSettings();
  const hdrBridge = useHdrAutoSkipBridge();
  const active = previewState
    ? previewState === "active"
    : hdrBridge
      ? hdrBridge.active
      : isAutoSkipEnabled(settings);
  const toggle = () => {
    if (previewState) return;
    if (hdrBridge) {
      hdrBridge.toggle();
      return;
    }
    update(computeToggleAutoSkipPatch(settings));
  };
  return { active, toggle };
}

export function AutoSkipToggleBigBtn({
  customIcons,
  previewState,
}: {
  customIcons?: CustomIconMap;
  previewState?: string;
}) {
  const t = useT();
  const { active, toggle } = useAutoSkipToggle(previewState);
  const iconUrl = getCustomIcon(customIcons, "auto-skip-toggle", active ? "active" : "inactive");
  return (
    <BigButton
      onClick={toggle}
      ariaLabel={t("Toggle auto-skip")}
      ariaPressed={active}
      tooltip={active ? t("Auto-skip: On") : t("Auto-skip: Off")}
      active={active}
    >
      {iconUrl ? <CustomIcon url={iconUrl} size={22} /> : <FastForward size={22} strokeWidth={2} />}
    </BigButton>
  );
}

export function AutoSkipToggleStremioBtn({
  customIcons,
  previewState,
}: {
  customIcons?: CustomIconMap;
  previewState?: string;
}) {
  const t = useT();
  const { active, toggle } = useAutoSkipToggle(previewState);
  const iconUrl = getCustomIcon(customIcons, "auto-skip-toggle", active ? "active" : "inactive");
  return (
    <Tooltip label={active ? t("Auto-skip: On") : t("Auto-skip: Off")}>
      <StremioBtn
        onClick={toggle}
        ariaLabel={t("Toggle auto-skip")}
        ariaPressed={active}
        active={active}
      >
        {iconUrl ? (
          <CustomIcon url={iconUrl} size={26} />
        ) : (
          <FastForward size={26} strokeWidth={2} />
        )}
      </StremioBtn>
    </Tooltip>
  );
}
