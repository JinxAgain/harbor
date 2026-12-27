import { invoke } from "@tauri-apps/api/core";
import type { Settings } from "@/lib/settings";
import { parseMpvExtraOptions } from "./mpv-tuning";
import type { ImageSubKind } from "./sub-format";

const IMAGE_SUB_REF_SIZE_DVD = 72;
const IMAGE_SUB_REF_SIZE_PGS = 52;
const IMAGE_SUB_MIN_SCALE = 0.2;
const IMAGE_SUB_MAX_SCALE = 4;

export function computeImageSubScale(baseFontSize: number, kind?: ImageSubKind | null): number {
  const size = Number.isFinite(baseFontSize) && baseFontSize > 0 ? baseFontSize : 32;
  const refSize = kind === "dvd" ? IMAGE_SUB_REF_SIZE_DVD : IMAGE_SUB_REF_SIZE_PGS;
  return clamp(size / refSize, IMAGE_SUB_MIN_SCALE, IMAGE_SUB_MAX_SCALE);
}

const EXTRA_SUB_KEY_RE =
  /^(?:sub-[a-z0-9-]+|secondary-sub-[a-z0-9-]+|embeddedfonts|blend-subtitles)$/i;

function clamp(n: number, lo: number, hi: number): number {
  if (!Number.isFinite(n)) return lo;
  return Math.max(lo, Math.min(hi, n));
}

function mpvColor(hex: string, opacity: number): string {
  const rgb = hex.startsWith("#") && hex.length === 7 ? hex.slice(1).toUpperCase() : "FFFFFF";
  const a = Math.round(clamp(opacity, 0, 1) * 255)
    .toString(16)
    .padStart(2, "0")
    .toUpperCase();
  return `#${a}${rgb}`;
}

function mpvFontFor(id: string, customName?: string): string {
  if (id.startsWith("custom:")) return customName || "Inter";
  switch (id) {
    case "arabic":
      return "Vazirmatn";
    case "system":
      return "Segoe UI";
    case "serif":
      return "Times New Roman";
    case "rounded":
      return "Fredoka";
    default:
      return "Inter";
  }
}

function customFontName(s: Settings): string | undefined {
  if (!s.subFontFamily?.startsWith("custom:")) return undefined;
  const id = s.subFontFamily.slice("custom:".length);
  const f = (s.customFonts ?? []).find((x) => x.id === id);
  return f?.family || f?.name;
}

let secondaryStyleRevision = 0;
let secondaryStyleQueue: Promise<void> = Promise.resolve();

/** HDR surfaces need mpv to draw the second subtitle instead of the HTML overlay. */
export function applySecondarySubNative(
  on: boolean,
  placement: Settings["subSecondaryPlacement"],
  marginY: number,
): Promise<void> {
  const revision = ++secondaryStyleRevision;
  // Serialize native writes so a delayed enable cannot overtake a later disable.
  secondaryStyleQueue = secondaryStyleQueue.then(async () => {
    if (revision !== secondaryStyleRevision) return;
    if (on) {
      const pos = placement === "top" ? 0 : clamp(100 - (Number(marginY) || 0) - 8, 0, 100);
      await invoke("mpv_set_property", { name: "secondary-sub-pos", value: pos }).catch(() => {});
      if (revision !== secondaryStyleRevision) return;
    }
    await invoke("mpv_set_property", {
      name: "secondary-sub-visibility",
      value: on,
    }).catch(() => {});
  });
  return secondaryStyleQueue;
}

export type SubRenderContext = {
  assNativeActive: boolean;
  imageNativeActive: boolean;
  imageSubKind?: ImageSubKind | null;
  assScale?: number;
  sdhFilterAllowed?: boolean;
  sessionKey?: string | number;
};

let lastSessionKey: string | number | null = null;
const lastSentProps = new Map<string, unknown>();
let subStyleRevision = 0;
let subStyleQueue: Promise<void> = Promise.resolve();

/** Reset the cached subtitle style map when an mpv session tears down. */
export function resetSubStyleCache(): void {
  subStyleRevision += 1;
  lastSessionKey = null;
  lastSentProps.clear();
}

export async function applySubStyle(
  s: Settings,
  context: SubRenderContext = { assNativeActive: false, imageNativeActive: false },
): Promise<void> {
  const extraMap = parseMpvExtraOptions(s.mpvExtraOptions);
  const override = s.subAssOverride;
  const forceAssLayout = override === "force" || override === "strip";
  const normScale =
    typeof context.assScale === "number" && Number.isFinite(context.assScale)
      ? context.assScale
      : null;
  const chosenFont = mpvFontFor(s.subFontFamily, customFontName(s));
  const baseFontSize = clamp(Number(s.subFontSize) || 32, 16, 120);

  let effOverride: string = !forceAssLayout ? "scale" : override;
  if (extraMap.has("sub-ass-override")) {
    const userOverride = extraMap.get("sub-ass-override")!;
    effOverride =
      userOverride === "yes" && (normScale != null || override === "scale" || baseFontSize !== 32)
        ? "scale"
        : userOverride === "no"
          ? "scale"
          : userOverride;
  }

  const styleOverrides =
    extraMap.get("sub-ass-style-overrides") ?? (override === "yes" ? `FontName=${chosenFont}` : "");
  const assMargins = context.assNativeActive && forceAssLayout ? "yes" : "no";
  const marginY = clamp(Number(s.subMarginY) || 0, 0, 100);
  const opacity = clamp(Number(s.subOpacity ?? 1), 0.1, 1);
  const boxOpacity = clamp(Number(s.subBoxOpacity ?? 0.6), 0, 1);
  const isBox = s.subStyle === "box";
  const isShadow = s.subStyle === "shadow";
  const hideSdh = s.subHideSdh === true && context.sdhFilterAllowed !== false;
  const computedScale = context.imageNativeActive
    ? computeImageSubScale(baseFontSize, context.imageSubKind)
    : normScale != null
      ? clamp(normScale, 0.2, 6)
      : Math.min(4, Math.max(0.4, baseFontSize / 32));
  // mpv applies sub-scale globally to both primary bitmap tracks and native
  // secondary text tracks (e.g. HDR), while sub-font-size only affects text.
  // Compensate sub-font-size so secondary plain-text tracks stay at baseFontSize.
  const subFontSizeProp =
    context.imageNativeActive && !extraMap.has("sub-scale")
      ? clamp(Math.round(baseFontSize / computedScale), 16, 160)
      : 32;

  // mpv treats sub-shadow-color as an alias for sub-back-color, so emit a single
  // deterministic value instead of racing both concurrently.
  const backColor = isBox
    ? mpvColor(s.subBoxColor, boxOpacity * opacity)
    : isShadow
      ? mpvColor("#000000", opacity)
      : "#00000000";

  const props: Array<[string, unknown]> = [
    ["sub-filter-sdh", hideSdh],
    ["sub-filter-sdh-harder", false],
    ["sub-font-size", subFontSizeProp],
    ["sub-font", chosenFont],
    ["sub-scale", computedScale],
    ["sub-color", mpvColor(s.subFontColor, opacity)],
    ["sub-border-color", mpvColor(s.subBorderColor, opacity)],
    ["sub-border-size", s.subBorderSize],
    ["sub-back-color", backColor],
    ["sub-shadow-offset", isShadow ? 1.4 : 0],
    ["sub-margin-y", marginY],
    ["sub-align-x", s.subAlignX],
    ["sub-ass-override", effOverride],
    ["sub-ass-style-overrides", styleOverrides],
    ["sub-ass-force-margins", assMargins],
    ["sub-use-margins", assMargins],
    ["sub-spacing", s.subLineSpacing],
    ["sub-bold", s.subBold ? "yes" : "no"],
    ["sub-pos", clamp(100 - marginY, 0, 100)],
  ];

  const propMap = new Map<string, unknown>(props);
  for (const [key, val] of extraMap) {
    if (EXTRA_SUB_KEY_RE.test(key)) {
      if (key === "sub-ass-override" || key === "sub-ass-style-overrides") {
        continue;
      }
      propMap.set(key, val);
    }
  }

  const revision = ++subStyleRevision;
  const sessionKey = context.sessionKey;

  // Serialize property writes so a transient scale bounce (normalized -> default -> normalized)
  // never leaves the stale default applied in mpv or drops the final normalized update.
  const task = subStyleQueue.then(async () => {
    if (revision !== subStyleRevision) return;

    let entries = Array.from(propMap.entries());
    if (sessionKey != null) {
      if (lastSessionKey !== sessionKey) {
        lastSessionKey = sessionKey;
        lastSentProps.clear();
      } else {
        entries = entries.filter(([name, value]) => !Object.is(lastSentProps.get(name), value));
      }
    }
    if (entries.length === 0) return;

    await Promise.all(
      entries.map(async ([name, value]) => {
        try {
          await invoke("mpv_set_property", { name, value });
          if (sessionKey != null && lastSessionKey === sessionKey) {
            lastSentProps.set(name, value);
          }
        } catch {
          // Ignore individual property failures when mpv is transitioning state.
        }
      }),
    );
  });

  subStyleQueue = task.catch(() => {});
  return task;
}
