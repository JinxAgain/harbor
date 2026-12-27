import { useCallback, useEffect, useRef, type RefObject } from "react";
import type { PlayerBridge } from "@/lib/player/bridge";
import {
  enterDetachedPip,
  enterResizePip,
  exitAnyPip,
  isDetachedPipActive,
  isPipActive,
  isPipTransitioning,
  syncPipStateFromNative,
  usePipState,
} from "@/lib/player/pip-state";
import { useSettings } from "@/lib/settings";

export function usePipMode(params: {
  bridgeRef: RefObject<PlayerBridge | null>;
  setChromeHidden: (hidden: boolean) => void;
  /** Detached PiP hands the window back to the app, so the player stops owning it. */
  onDetach?: () => void;
  /** Leaving detached PiP makes the player the page again. */
  onReattach?: () => void;
}) {
  const { bridgeRef, setChromeHidden, onDetach, onReattach } = params;
  const { settings } = useSettings();
  const onDetachRef = useRef(onDetach);
  onDetachRef.current = onDetach;
  const onReattachRef = useRef(onReattach);
  onReattachRef.current = onReattach;
  const setChromeHiddenRef = useRef(setChromeHidden);
  setChromeHiddenRef.current = setChromeHidden;

  // Detached moves the live surface into its own window; resize shrinks Harbor itself.
  const detached = settings.pipBehavior === "native";
  const activePipMode = usePipState();
  const pipMode = activePipMode !== "none";
  const prevModeRef = useRef(activePipMode);

  const kickLayout = useCallback(() => {
    const fire = () => {
      try {
        window.dispatchEvent(new Event("resize"));
        window.dispatchEvent(new Event("harbor:mpv-refresh-geom"));
        void import("@tauri-apps/api/core").then(({ invoke }) =>
          invoke("hdr_overlay_sync").catch(() => {}),
        );
      } catch {}
    };
    requestAnimationFrame(fire);
    window.setTimeout(fire, 60);
    window.setTimeout(fire, 200);
    window.setTimeout(fire, 500);
    window.setTimeout(fire, 900);
  }, []);

  useEffect(() => {
    const isTauri = "__TAURI__" in window || "__TAURI_INTERNALS__" in window;
    if (!isTauri) return;
    void syncPipStateFromNative();
    if (activePipMode === "resize") {
      setChromeHiddenRef.current(true);
      kickLayout();
    } else if (activePipMode === "detached") {
      onDetachRef.current?.();
      void import("@tauri-apps/api/core")
        .then(({ invoke }) => invoke("pip_window_fit"))
        .catch(() => {});
    }
    return () => {
      // Preserve detached PiP across episode/retry transitions where PlayerView remounts.
      if (isDetachedPipActive() && !isPipTransitioning()) {
        void exitAnyPip().catch(() => {});
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const prev = prevModeRef.current;
    prevModeRef.current = activePipMode;
    if (prev === activePipMode) return;
    if (activePipMode === "resize") {
      setChromeHiddenRef.current(true);
      kickLayout();
    } else if (activePipMode === "detached") {
      onDetachRef.current?.();
    } else if (prev === "resize") {
      setChromeHiddenRef.current(false);
      kickLayout();
    } else if (prev === "detached") {
      onReattachRef.current?.();
      kickLayout();
    }
  }, [activePipMode, kickLayout]);

  const togglePipMode = useCallback(async () => {
    const isTauri = "__TAURI__" in window || "__TAURI_INTERNALS__" in window;
    if (!isTauri) {
      bridgeRef.current?.requestPiP();
      return;
    }
    try {
      if (isPipActive()) {
        setChromeHidden(false);
        await exitAnyPip();
      } else if (detached) {
        await enterDetachedPip();
      } else {
        await enterResizePip();
      }
    } catch (e) {
      console.warn("[player] pip toggle failed, reverting", e);
      setChromeHidden(false);
      bridgeRef.current?.requestPiP();
    }
  }, [setChromeHidden, detached, bridgeRef]);

  const exitPip = useCallback(async () => {
    if (!isPipActive()) return;
    setChromeHidden(false);
    try {
      await exitAnyPip();
    } catch {}
  }, [setChromeHidden]);

  return { pipMode, togglePipMode, exitPip };
}
