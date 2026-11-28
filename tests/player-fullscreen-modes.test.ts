// @ts-expect-error Node test types are intentionally outside the browser-only tsconfig.
import assert from "node:assert/strict";
// @ts-expect-error Node test types are intentionally outside the browser-only tsconfig.
import { readFileSync } from "node:fs";
// @ts-expect-error Node test types are intentionally outside the browser-only tsconfig.
import test from "node:test";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

const stateSource = read("../src/lib/fullscreen-state.ts");
const hookSource = read("../src/views/player/hooks/use-fullscreen.ts");
const settingsSource = read("../src/views/settings/quality-panel/window-options.tsx");
const previewSource = read("../src/views/settings/fullscreen-preview.tsx");

test("fullscreen state always resolves to true fullscreen and normalizes legacy modes", () => {
  assert.match(stateSource, /export type FullscreenMode = "fullscreen";/);
  assert.match(
    stateSource,
    /export function normalizeFullscreenMode\(_value\?: string \| null\): FullscreenMode \{\s*return "fullscreen";/,
  );
  assert.doesNotMatch(stateSource, /borderless/);
  assert.doesNotMatch(stateSource, /setMaximized/);
});

test("the player enters and reasserts true fullscreen without duplicate concurrent enters", () => {
  assert.match(hookSource, /reassertFullscreenMode/);
  assert.doesNotMatch(hookSource, /invoke\("window_fullscreen_enter"\)/);
  assert.match(stateSource, /export async function reassertFullscreenMode\(\)/);
  assert.match(stateSource, /if \(!windowFullscreen \|\| enteringFullscreen\) return;/);
  assert.match(stateSource, /await invoke\("window_fullscreen_enter"\);/);
});

test("the fullscreen settings panel no longer exposes borderless or maximize overrides", () => {
  assert.doesNotMatch(settingsSource, /What fullscreen does/);
  assert.doesNotMatch(settingsSource, /Borderless window/);
  assert.doesNotMatch(settingsSource, /borderless/i);
  assert.doesNotMatch(previewSource, /borderless/i);
  assert.match(previewSource, /windowed=\{false\}/);
});
