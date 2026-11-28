// @ts-expect-error Node test types are intentionally outside the browser-only tsconfig.
import assert from "node:assert/strict";
// @ts-expect-error Node test types are intentionally outside the browser-only tsconfig.
import { readFileSync } from "node:fs";
// @ts-expect-error Node test types are intentionally outside the browser-only tsconfig.
import test from "node:test";
import { formatPlaybackRate } from "../src/components/player/speed-indicator.tsx";
import uiFallback from "../src/lib/i18n/locales/ui-fallback.ts";
import zhPlayback from "../src/lib/i18n/locales/zh/playback.ts";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("formatPlaybackRate formats manual and Watch Together sync speeds cleanly", () => {
  assert.equal(formatPlaybackRate(1), "1x");
  assert.equal(formatPlaybackRate(1.25), "1.25x");
  assert.equal(formatPlaybackRate(0.75), "0.75x");
  assert.equal(formatPlaybackRate(0.9500000000000001), "0.95x");
});

test("speed up/down shortcuts and Watch Together sync slowdown trigger speed feedback popups", () => {
  const keyboard = read("src/views/player/hooks/use-keyboard-shortcuts.ts");
  const roomSync = read("src/views/player/hooks/use-room-sync.ts");
  const stageOverlays = read("src/views/player/stage-overlays.tsx");
  const shellLayer = read("src/views/player/shell-layer.tsx");

  const down = keyboard.match(/match\("playerSpeedDown"\)[\s\S]*?return;/)?.[0] ?? "";
  const up = keyboard.match(/match\("playerSpeedUp"\)[\s\S]*?return;/)?.[0] ?? "";
  assert.match(down, /onSpeedFeedback\?\.\(r, "manual"\)/);
  assert.match(up, /onSpeedFeedback\?\.\(r, "manual"\)/);
  assert.match(shellLayer, /onSpeedFeedback\?\.\(r, "manual"\)/);

  assert.match(
    roomSync,
    /b\.setRate\(slowRate\);\s*hostSlowdownActiveRef\.current = true;\s*onSpeedFeedbackRef\.current\?\.\(slowRate, "sync-slowdown"\)/,
  );
  assert.match(
    roomSync,
    /b\.setRate\(slowRate\);\s*onSpeedFeedbackRef\.current\?\.\(slowRate, "sync-slowdown"\)/,
  );
  assert.match(roomSync, /onSpeedFeedbackRef\.current\?\.\(baseRate, "sync-restored"\)/);
  assert.match(roomSync, /onSpeedFeedbackRef\.current\?\.\(rate, "sync-restored"\)/);

  assert.match(
    stageOverlays,
    /<SpeedIndicator state=\{speedIndicator\} topOffset=\{topVolumeShowing\} \/>/,
  );
  assert.match(stageOverlays, /!speedIndicator\.visible/);

  assert.equal(uiFallback.Speed, "Speed");
  assert.equal(uiFallback["Syncing speed"], "Syncing speed");
  assert.equal(uiFallback["Speed synced"], "Speed synced");
  assert.equal(zhPlayback.Speed, "倍速");
  assert.equal(zhPlayback["Syncing speed"], "同步降速");
  assert.equal(zhPlayback["Speed synced"], "已恢复倍速");
});

test("Windows maximized-to-fullscreen disables DWM transitions and avoids shrinking before fullscreen", () => {
  const cargo = read("src-tauri/Cargo.toml");
  const fullscreenRs = read("src-tauri/src/fullscreen.rs");

  assert.match(cargo, /"Win32_Graphics_Dwm"/);
  assert.match(fullscreenRs, /DWMWA_TRANSITIONS_FORCEDISABLED/);
  assert.match(fullscreenRs, /work_placement_for_rect/);
  assert.match(fullscreenRs, /restore_normal_placement/);
  assert.match(fullscreenRs, /snap_to_monitor/);
});
