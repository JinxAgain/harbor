// @ts-expect-error Node test types are intentionally outside the browser-only tsconfig.
import assert from "node:assert/strict";
// @ts-expect-error Node test types are intentionally outside the browser-only tsconfig.
import { readFileSync } from "node:fs";
// @ts-expect-error Node test types are intentionally outside the browser-only tsconfig.
import test from "node:test";
import {
  isOverlayFrame,
  navigateUnderPreview,
  preservePreviewMode,
  previewPageStack,
  withoutTrailingOverlays,
} from "../src/lib/player/docked-navigation.ts";
import {
  beginPipTransition,
  clearPipTransition,
  getPipMode,
  isDetachedPipActive,
  isPipActive,
  isPipTransitioning,
  isResizePipActive,
  resetPipStateForTests,
  setPipModeForTests,
  subscribePipMode,
} from "../src/lib/player/pip-state.ts";
import type { Frame, PlayerSrc } from "../src/lib/view.tsx";

const makePlayerSrc = (overrides: Partial<PlayerSrc> = {}): PlayerSrc => ({
  meta: { id: "tt0108778", type: "series", name: "Friends" },
  url: "https://example.com/ep1.mp4",
  title: "Friends",
  ...overrides,
});

const readRepoFile = (relPath: string): string =>
  readFileSync(new URL(`../${relPath}`, import.meta.url), "utf8");

test("pip-state tracks active mode, subscribers, and transition lifecycle", () => {
  resetPipStateForTests();
  const seen: string[] = [];
  const unsubscribe = subscribePipMode(() => seen.push(getPipMode()));

  assert.equal(getPipMode(), "none");
  assert.equal(isPipActive(), false);
  assert.equal(beginPipTransition({ title: "Friends" }), "none");
  assert.equal(isPipTransitioning(), false);

  setPipModeForTests("resize");
  assert.equal(isPipActive(), true);
  assert.equal(isResizePipActive(), true);
  assert.equal(isDetachedPipActive(), false);
  assert.equal(beginPipTransition({ title: "Friends", subtitle: "S5 · E14" }), "resize");
  assert.equal(isPipTransitioning(), true);
  clearPipTransition();
  assert.equal(isPipTransitioning(), false);

  setPipModeForTests("detached");
  assert.equal(isDetachedPipActive(), true);
  assert.equal(beginPipTransition({ title: "Friends", subtitle: "S5 · E14" }), "detached");
  assert.equal(isPipTransitioning(), true);

  setPipModeForTests("none");
  assert.equal(isPipActive(), false);
  assert.equal(isPipTransitioning(), false);
  assert.deepEqual(seen, ["resize", "detached", "none"]);

  unsubscribe();
  resetPipStateForTests();
});

test("preservePreviewMode keeps existing contract and replacePlayerSrc inherits pipDocked", () => {
  const pipPrev = makePlayerSrc({ pipDocked: true });
  const nextEp = makePlayerSrc({ url: "https://example.com/ep2.mp4" });
  assert.equal(preservePreviewMode(pipPrev, nextEp).pipDocked, true);

  const sportsPrev = makePlayerSrc({ sportsDocked: false });
  const sportsNext = makePlayerSrc({ sportsDocked: true });
  assert.equal(preservePreviewMode(sportsPrev, sportsNext).sportsDocked, false);

  const viewSource = readRepoFile("src/lib/view.tsx");
  assert.match(viewSource, /src\.pipDocked === undefined && top\.src\.pipDocked !== undefined/);
});

test("docked-navigation keeps pipBackground picker alive across page navigation", () => {
  const home: Frame = { kind: "home" };
  const settings: Frame = { kind: "settings" };
  const bgPicker: Frame = {
    kind: "picker",
    meta: { id: "tt0108778", type: "series", name: "Friends" },
    episode: { season: 5, episode: 14 },
    autoPlay: true,
    pipBackground: true,
  };
  const fgPicker: Frame = { ...bgPicker, pipBackground: false };
  const stack: Frame[] = [home, bgPicker];

  assert.equal(isOverlayFrame(bgPicker), true);
  assert.equal(isOverlayFrame(fgPicker), false);
  assert.deepEqual(withoutTrailingOverlays(stack), [home]);
  assert.deepEqual(previewPageStack(stack), [home]);

  const navigated = navigateUnderPreview(stack, (pages) => [...pages, settings]);
  assert.deepEqual(navigated, [home, settings, bgPicker]);

  const foregrounded = navigateUnderPreview(stack, (pages) => [...pages, fgPicker]);
  assert.deepEqual(foregrounded, [home, fgPicker]);
});

test("Rust PiP backend is idempotent and routes detached mpv embed to PIP_LABEL", () => {
  const pipRs = readRepoFile("src-tauri/src/pip.rs");
  assert.match(pipRs, /pub fn window_pip_active\(/);
  assert.match(
    pipRs,
    /if state\.window_pip_active\.load\(Ordering::SeqCst\)\s*\{\s*let _ = app\.emit_to\("main", "pip:\/\/entered", \(\)\);\s*return Ok\(\(\)\);/,
  );
  assert.match(pipRs, /if !state\.window_pip_active\.swap\(false, Ordering::SeqCst\)/);

  const libRs = readRepoFile("src-tauri/src/lib.rs");
  assert.match(libRs, /pip::window_pip_active,/);
  assert.match(libRs, /pip_window::pip_window_set_transition,/);
  assert.match(libRs, /pip_window::pip_window_stop,/);

  const mpvRs = readRepoFile("src-tauri/src/mpv.rs");
  assert.match(mpvRs, /fn embed_host_label\(app: &AppHandle\) -> &'static str/);
  assert.match(mpvRs, /fit_windows_pip\(&app\)/);
});

test("PlayPicker and App handle Resize PiP compact loader, manual fallback, and non-playback exit", () => {
  const pickerSource = readRepoFile("src/views/play-picker.tsx");
  assert.match(pickerSource, /pickerNeedsManualUi/);
  assert.match(pickerSource, /exitResizePip\(\)/);
  assert.match(pickerSource, /promoteBackgroundPicker\(\)/);
  assert.match(pickerSource, /compactPip=\{activePipMode === "resize"\}/);

  const appSource = readRepoFile("src/App.tsx");
  assert.match(appSource, /pickerTop && !themeHasTopbar && pipMode !== "resize"/);
  assert.match(appSource, /if \(!player && !picker && !backgroundPicker && pipMode === "resize"\)/);
});
