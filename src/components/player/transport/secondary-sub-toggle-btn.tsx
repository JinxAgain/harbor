import { useT } from "@/lib/i18n";
import { getCustomIcon, type CustomIconMap } from "@/lib/player-chrome";
import { useSecondarySubToggleBridge } from "@/lib/player/secondary-sub";
import { BigButton } from "./big-button";
import { CustomIcon } from "./custom-icon-renderer";
import { StremioBtn } from "./stremio-btn";
import { Tooltip } from "./tooltip";

function SecondarySubIcon({ size }: { size: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="2.5" y="4.5" width="19" height="15" rx="2.5" />
      <line x1="6.5" y1="10.5" x2="13.5" y2="10.5" />
      <line x1="6.5" y1="14.5" x2="11.5" y2="14.5" />
      <text
        x="17.25"
        y="16.2"
        textAnchor="middle"
        fill="currentColor"
        stroke="none"
        fontSize="8.5"
        fontWeight="700"
        fontFamily="system-ui, sans-serif"
      >
        2
      </text>
    </svg>
  );
}

function useSecondarySubToggle(previewState?: string) {
  const bridge = useSecondarySubToggleBridge();
  const active = previewState ? previewState === "active" : (bridge?.active ?? false);
  const label = previewState ? null : (bridge?.label ?? null);
  const toggle = () => {
    if (previewState) return;
    bridge?.toggle();
  };
  return { active, label, toggle };
}

export function SecondarySubToggleBigBtn({
  customIcons,
  previewState,
}: {
  customIcons?: CustomIconMap;
  previewState?: string;
}) {
  const t = useT();
  const { active, label, toggle } = useSecondarySubToggle(previewState);
  const iconUrl = getCustomIcon(
    customIcons,
    "secondary-sub-toggle",
    active ? "active" : "inactive",
  );
  const tooltip = active
    ? label
      ? t("Secondary subtitles: {lang}", { lang: label })
      : t("Secondary subtitles: On")
    : t("Secondary subtitles: Off");
  return (
    <BigButton
      onClick={toggle}
      ariaLabel={t("Toggle secondary subtitles")}
      ariaPressed={active}
      tooltip={tooltip}
      active={active}
    >
      {iconUrl ? <CustomIcon url={iconUrl} size={22} /> : <SecondarySubIcon size={22} />}
    </BigButton>
  );
}

export function SecondarySubToggleStremioBtn({
  customIcons,
  previewState,
}: {
  customIcons?: CustomIconMap;
  previewState?: string;
}) {
  const t = useT();
  const { active, label, toggle } = useSecondarySubToggle(previewState);
  const iconUrl = getCustomIcon(
    customIcons,
    "secondary-sub-toggle",
    active ? "active" : "inactive",
  );
  const tooltip = active
    ? label
      ? t("Secondary subtitles: {lang}", { lang: label })
      : t("Secondary subtitles: On")
    : t("Secondary subtitles: Off");
  return (
    <Tooltip label={tooltip}>
      <StremioBtn
        onClick={toggle}
        ariaLabel={t("Toggle secondary subtitles")}
        ariaPressed={active}
        active={active}
      >
        {iconUrl ? <CustomIcon url={iconUrl} size={26} /> : <SecondarySubIcon size={26} />}
      </StremioBtn>
    </Tooltip>
  );
}
