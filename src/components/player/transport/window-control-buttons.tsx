import { Copy, Minus, Square, X } from "lucide-react";
import { exitWindowFullscreen } from "@/lib/fullscreen-state";
import { useSettings } from "@/lib/settings";
import { useWindowFullscreen } from "@/lib/use-window-fullscreen";
import { close, minimize, toggleMaximize, useMaximized } from "@/lib/window";

const IS_TAURI = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export function WindowControlButtons({
  t,
  fullscreen: fullscreenProp,
  maximized: maximizedProp,
  onMinimize,
  onMaximize,
  onExitFullscreen,
  onClose,
}: {
  t: (key: string) => string;
  fullscreen?: boolean;
  maximized?: boolean;
  onMinimize?: () => void;
  onMaximize?: () => void;
  onExitFullscreen?: () => void;
  onClose?: () => void;
}) {
  const { settings } = useSettings();
  const localFullscreen = useWindowFullscreen();
  const localMaximized = useMaximized();
  const fullscreen = fullscreenProp ?? localFullscreen;
  const maximized = maximizedProp ?? localMaximized;
  const expanded = maximized || fullscreen;
  if (!IS_TAURI || settings.useNativeTitleBar) return null;
  const handleMinimize = onMinimize ?? minimize;
  const handleExpandToggle = () => {
    if (fullscreen) {
      if (onExitFullscreen) onExitFullscreen();
      else void exitWindowFullscreen();
      return;
    }
    if (onMaximize) onMaximize();
    else void toggleMaximize();
  };
  const handleClose = onClose ?? close;
  return (
    <div className="pointer-events-auto flex items-center gap-1">
      <button
        onClick={handleMinimize}
        aria-label={t("chrome.minimize")}
        className="flex h-9 w-9 items-center justify-center rounded-full text-white/85 transition-colors hover:bg-white/10 hover:text-white"
      >
        <Minus size={16} strokeWidth={2.2} />
      </button>
      <button
        onClick={handleExpandToggle}
        aria-label={
          fullscreen ? t("Exit fullscreen") : maximized ? t("chrome.restore") : t("chrome.maximize")
        }
        className="flex h-9 w-9 items-center justify-center rounded-full text-white/85 transition-colors hover:bg-white/10 hover:text-white"
      >
        {expanded ? <Copy size={13} strokeWidth={2.2} /> : <Square size={13} strokeWidth={2.2} />}
      </button>
      <button
        onClick={handleClose}
        data-harbor-window-close
        aria-label={t("common.close")}
        className="flex h-9 w-9 items-center justify-center rounded-full text-white/85 transition-colors hover:bg-danger hover:text-white"
      >
        <X size={16} strokeWidth={2.2} />
      </button>
    </div>
  );
}
