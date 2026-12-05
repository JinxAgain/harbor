export interface MotionInterpOptions {
  /** Windows embedded mpv child window using the D3D11 flip-model swapchain. */
  embedWindowsD3d11?: boolean;
  /** The user pinned swapchain-depth themselves; never override it. */
  userSwapchainDepth?: boolean;
  /** Skip writing swapchain-depth when already at the desired value (e.g. set pre-init). */
  skipSwapchainDepth?: boolean;
  /** Only restore swapchain-depth=2 when turning off if Harbor previously lowered it. */
  restoreSwapchainDepth?: boolean;
}

export interface EmbeddedWindowsD3d11Params {
  isWindows: boolean;
  embed: boolean;
  hdrOpaqueWindow?: boolean;
  extraOptions?: string;
  tweaks?: Record<string, string>;
}

export function isEmbeddedWindowsD3d11(params: EmbeddedWindowsD3d11Params): boolean {
  if (!params.isWindows || !params.embed || params.hdrOpaqueWindow) return false;
  const userGpuApi = getExtraMpvOptionValue(
    params.extraOptions,
    params.tweaks,
    "gpu-api",
  )?.toLowerCase();
  if (userGpuApi !== undefined && userGpuApi !== "d3d11" && userGpuApi !== "auto") {
    return false;
  }
  const userGpuContext = getExtraMpvOptionValue(
    params.extraOptions,
    params.tweaks,
    "gpu-context",
  )?.toLowerCase();
  if (userGpuContext !== undefined && userGpuContext !== "d3d11" && userGpuContext !== "auto") {
    return false;
  }
  return true;
}

export function motionInterpPreInitLine(
  params: EmbeddedWindowsD3d11Params & { motionInterp: boolean; svpActive: boolean },
): string | undefined {
  if (!params.motionInterp || params.svpActive) return undefined;
  if (!isEmbeddedWindowsD3d11(params)) return undefined;
  if (getExtraMpvOptionValue(params.extraOptions, params.tweaks, "swapchain-depth") !== undefined) {
    return undefined;
  }
  return "swapchain-depth=1";
}

export function buildMotionInterpProps(
  on: boolean,
  opts?: MotionInterpOptions,
): Array<[string, unknown]> {
  const props: Array<[string, unknown]> = on
    ? [
        ["video-sync", "display-resample"],
        ["interpolation", "yes"],
        ["tscale", "oversample"],
      ]
    : [
        ["interpolation", "no"],
        ["video-sync", "audio"],
      ];
  if (
    opts?.embedWindowsD3d11 &&
    !opts.userSwapchainDepth &&
    !opts.skipSwapchainDepth &&
    (on || opts.restoreSwapchainDepth !== false)
  ) {
    // A deep DXGI flip queue on the embedded child HWND is drained in bursts by
    // DWM, which breaks display-resample pacing. Depth 1 avoids it; 2 is mpv's default.
    props.push(["swapchain-depth", on ? "1" : "2"]);
  }
  return props;
}

/** Returns the last non-empty value of an mpv option from tweaks and raw extra-option lines. */
export function getExtraMpvOptionValue(
  raw: string | undefined,
  tweaks: Record<string, string> | undefined,
  targetKey: string,
): string | undefined {
  const target = targetKey.toLowerCase();
  let found: string | undefined;
  for (const [k, v] of Object.entries(tweaks ?? {})) {
    if (k.toLowerCase() === target && typeof v === "string" && v.trim() !== "") {
      found = v.trim();
    }
  }
  for (const rawLine of (raw ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("//")) continue;
    const m = /^(?:--)?([^=\s]+)\s*(?:=|\s)\s*(.*)$/.exec(line);
    if (!m) continue;
    if (m[1].toLowerCase() === target && m[2].trim() !== "") {
      found = m[2].trim();
    }
  }
  return found;
}

export async function applyMotionInterp(on: boolean, opts?: MotionInterpOptions): Promise<void> {
  const { invoke } = await import("@tauri-apps/api/core");
  await Promise.all(
    buildMotionInterpProps(on, opts).map(([name, value]) =>
      invoke("mpv_set_property", { name, value }).catch(() => {}),
    ),
  );
}
