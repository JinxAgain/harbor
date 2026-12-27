import { useEffect, useRef } from "react";
import { isLinuxDesktop, isMacDesktop, isWindowsDesktop } from "@/lib/platform";
import {
  applyMotionInterp,
  getExtraMpvOptionValue,
  isEmbeddedWindowsD3d11,
  motionInterpPreInitLine,
} from "@/lib/player/motion-interp";
import { applyRtxVideo, resetRtxVideoState } from "@/lib/player/rtx-video";
import { applySubStyle, resetSubStyleCache } from "@/lib/player/sub-style";
import type { ImageSubKind } from "@/lib/player/sub-format";
import type { useSettings } from "@/lib/settings";

export function useSubStyleApply(params: {
  engine: "html5" | "mpv";
  settings: ReturnType<typeof useSettings>["settings"];
  assNativeActive: boolean;
  imageNativeActive: boolean;
  imageSubKind?: ImageSubKind | null;
  bridgeReady: boolean;
  mediaReady: boolean;
  sourceGamma: string;
  bridgeKey: string | number;
  svpActive: boolean;
  assScale?: number;
  subTrackId?: string;
  sdhFilterAllowed: boolean;
}) {
  const {
    engine,
    settings,
    assNativeActive,
    imageNativeActive,
    imageSubKind,
    bridgeReady,
    mediaReady,
    sourceGamma,
    bridgeKey,
    svpActive,
    assScale,
    subTrackId,
    sdhFilterAllowed,
  } = params;

  useEffect(() => {
    if (engine !== "mpv") return;
    if (!bridgeReady) return;
    if (!mediaReady) return;
    void applySubStyle(settings, {
      assNativeActive,
      imageNativeActive,
      imageSubKind,
      assScale,
      sdhFilterAllowed,
      sessionKey: bridgeKey,
    });
  }, [
    engine,
    bridgeReady,
    mediaReady,
    bridgeKey,
    assNativeActive,
    imageNativeActive,
    imageSubKind,
    assScale,
    subTrackId,
    sdhFilterAllowed,
    settings.subHideSdh,
    settings.subAssNormalizeSize,
    settings.subFontSize,
    settings.subFontColor,
    settings.subBorderColor,
    settings.subBorderSize,
    settings.subMarginY,
    settings.subAlignX,
    settings.subAssOverride,
    settings.subStyle,
    settings.subFontFamily,
    settings.subLineSpacing,
    settings.subOpacity,
    settings.subBoxOpacity,
    settings.subBoxColor,
    settings.subBold,
    settings.mpvExtraOptions,
  ]);

  const managedDepthRef = useRef<"1" | "2" | null>(null);
  useEffect(() => {
    managedDepthRef.current = motionInterpPreInitLine({
      isWindows: isWindowsDesktop(),
      embed: settings.playerMpvEmbed,
      hdrOpaqueWindow: settings.playerHdrOpaqueWindow,
      motionInterp: settings.playerMotionInterp,
      svpActive,
      extraOptions: settings.mpvExtraOptions,
      tweaks: settings.mpvTweaks,
    })
      ? "1"
      : null;
    resetSubStyleCache();
    return () => resetSubStyleCache();
  }, [bridgeKey]);
  useEffect(() => () => resetRtxVideoState(), [bridgeKey]);

  useEffect(() => {
    if (engine !== "mpv") return;
    if ((isMacDesktop() || isLinuxDesktop()) && settings.playerMpvEmbed) return;
    if (!bridgeReady) return;
    if (!mediaReady || !sourceGamma) {
      void applyRtxVideo(
        { hdr: false, vsr: false, svpActive, hdrToSdr: settings.playerHdrToSdr },
        bridgeKey,
      );
      return;
    }
    const embedWindowsD3d11 = isEmbeddedWindowsD3d11({
      isWindows: isWindowsDesktop(),
      embed: settings.playerMpvEmbed,
      hdrOpaqueWindow: settings.playerHdrOpaqueWindow,
      extraOptions: settings.mpvExtraOptions,
      tweaks: settings.mpvTweaks,
    });
    const userSwapchainDepth =
      getExtraMpvOptionValue(settings.mpvExtraOptions, settings.mpvTweaks, "swapchain-depth") !==
      undefined;
    const wantMotion = settings.playerMotionInterp && !svpActive;
    const wantDepth: "1" | "2" | null =
      embedWindowsD3d11 && !userSwapchainDepth
        ? wantMotion
          ? "1"
          : managedDepthRef.current === "1"
            ? "2"
            : null
        : null;
    const skipSwapchainDepth = wantDepth === null || wantDepth === managedDepthRef.current;
    void applyMotionInterp(wantMotion, {
      embedWindowsD3d11,
      userSwapchainDepth,
      skipSwapchainDepth,
      restoreSwapchainDepth: managedDepthRef.current === "1",
    });
    if (wantDepth !== null && wantDepth !== managedDepthRef.current) {
      managedDepthRef.current = wantDepth;
    }
    void applyRtxVideo(
      {
        hdr: settings.playerRtxHdr,
        vsr: settings.playerRtxVsr,
        svpActive,
        hdrToSdr: settings.playerHdrToSdr,
      },
      bridgeKey,
    );
  }, [
    engine,
    bridgeReady,
    mediaReady,
    sourceGamma,
    bridgeKey,
    svpActive,
    settings.playerMpvEmbed,
    settings.playerHdrOpaqueWindow,
    settings.mpvExtraOptions,
    settings.mpvTweaks,
    settings.playerMotionInterp,
    settings.playerHdrToSdr,
    settings.playerRtxHdr,
    settings.playerRtxVsr,
  ]);
}
