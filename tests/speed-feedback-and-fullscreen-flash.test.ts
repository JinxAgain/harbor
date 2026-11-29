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
  assert.match(fullscreenRs, /MonitorFromRect/);
});

test("audit regressions: exitAnyFullscreen invokes window_fullscreen_exit and HDR overlay omits drag region", async () => {
  const ts = (await import("typescript")).default;
  const fsStateSrc = read("src/lib/fullscreen-state.ts");
  const invoked: Array<{ cmd: string; args: unknown }> = [];
  const code = ts.transpileModule(fsStateSrc, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const mod = { exports: {} as any };
  new Function("require", "module", "exports", "window", "document", code)(
    (id: string) => {
      if (id === "@/lib/settings/load") {
        return { loadStoredSettings: () => ({ fullscreenRestorePosition: true }) };
      }
      if (id === "@tauri-apps/api/window") {
        return {
          getCurrentWindow: () => ({
            isFullscreen: async () => true,
            setFullscreen: async () => {
              throw new Error("should not bypass window_fullscreen_exit");
            },
          }),
        };
      }
      if (id === "@tauri-apps/api/core") {
        return {
          invoke: async (cmd: string, args: unknown) => {
            invoked.push({ cmd, args });
          },
        };
      }
      return {};
    },
    mod,
    mod.exports,
    { __TAURI_INTERNALS__: {} },
    { fullscreenElement: null },
  );
  await mod.exports.exitAnyFullscreen();
  assert.deepEqual(invoked, [{ cmd: "window_fullscreen_exit", args: { restorePosition: true } }]);

  const hdrOverlaySrc = read("src/views/hdr-overlay-app.tsx");
  const transportSrc = read("src/components/player/transport.tsx");
  const stremioSrc = read("src/components/player/transport-stremio.tsx");
  assert.match(hdrOverlaySrc, /isHdrOverlay/);
  assert.match(hdrOverlaySrc, /<SpeedIndicator state=\{payload\.speedIndicator\}/);
  assert.match(transportSrc, /fullscreen \|\| isHdrOverlay \? undefined : ""/);
  assert.match(stremioSrc, /fullscreen \|\| isHdrOverlay \? undefined : ""/);
});
