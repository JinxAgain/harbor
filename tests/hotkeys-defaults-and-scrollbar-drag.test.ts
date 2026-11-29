// @ts-expect-error Node test types are intentionally outside the browser-only tsconfig.
import assert from "node:assert/strict";
// @ts-expect-error Node test types are intentionally outside the browser-only tsconfig.
import { readFileSync } from "node:fs";
// @ts-expect-error Node test types are intentionally outside the browser-only tsconfig.
import test from "node:test";
import {
  HOTKEYS,
  HOTKEY_MAP,
  effectiveBinding,
  findHotkeyMatch,
  formatBindingForDisplay,
} from "../src/lib/hotkeys.ts";
import uiFallback from "../src/lib/i18n/locales/ui-fallback.ts";
import zhPlayback from "../src/lib/i18n/locales/zh/playback.ts";

function keyboardEvent(key: string, init: Partial<KeyboardEvent> = {}): KeyboardEvent {
  return {
    key,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    ...init,
  } as KeyboardEvent;
}

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("updated default player hotkeys match user defaults without conflicts", () => {
  assert.equal(HOTKEY_MAP.playerSeekBack30.defaultBinding, "ctrl+ArrowLeft");
  assert.equal(HOTKEY_MAP.playerSeekForward30.defaultBinding, "ctrl+ArrowRight");
  assert.equal(HOTKEY_MAP.playerSubDelayDown.defaultBinding, ".");
  assert.equal(HOTKEY_MAP.playerSubDelayUp.defaultBinding, ",");
  assert.equal(HOTKEY_MAP.playerSpeedDown.defaultBinding, "z");
  assert.equal(HOTKEY_MAP.playerSpeedUp.defaultBinding, "x");
  assert.equal(HOTKEY_MAP.playerSubtitleLines.defaultBinding, "ctrl+l");
  assert.equal(HOTKEY_MAP.playerScreenLock.defaultBinding, "ctrl+alt+l");

  const updatedIds = new Set([
    "playerSeekBack30",
    "playerSeekForward30",
    "playerSubDelayDown",
    "playerSubDelayUp",
    "playerSpeedDown",
    "playerSpeedUp",
    "playerSubtitleLines",
    "playerScreenLock",
  ]);
  const playerDefs = HOTKEYS.filter((h) => h.scope === "Player");
  for (const id of updatedIds) {
    const target = HOTKEY_MAP[id as keyof typeof HOTKEY_MAP];
    const clash = playerDefs.find((h) => h.id !== id && h.defaultBinding === target.defaultBinding);
    assert.equal(
      clash,
      undefined,
      `Player default binding ${target.defaultBinding} for ${id} conflicts with ${clash?.id}`,
    );
  }
});

test("Ctrl+L resolves to playerSubtitleLines and is wired into player shortcuts and TextSyncOverlay", () => {
  const def = HOTKEY_MAP.playerSubtitleLines;
  assert.equal(def.scope, "Player");
  assert.equal(def.group, "Tracks");
  assert.equal(def.label, "Show subtitle lines");
  assert.equal(formatBindingForDisplay(def.defaultBinding), "Ctrl + L");
  assert.equal(
    findHotkeyMatch(keyboardEvent("l", { ctrlKey: true }), {}, "Player"),
    "playerSubtitleLines",
  );
  assert.equal(
    findHotkeyMatch(keyboardEvent("l", { ctrlKey: true, altKey: true }), {}, "Player"),
    "playerScreenLock",
  );
  assert.equal(effectiveBinding("playerSubtitleLines", {}), "ctrl+l");

  const keyboardShortcuts = read("src/views/player/hooks/use-keyboard-shortcuts.ts");
  const playerHotkeys = read("src/views/player/hooks/use-player-hotkeys.ts");
  const player = read("src/views/player.tsx");
  const overlay = read("src/views/player/text-sync-overlay.tsx");

  assert.match(
    keyboardShortcuts,
    /if\s*\(\s*match\("playerSubtitleLines"\)\s*&&\s*toggleSubtitleLines\s*\)/,
  );
  assert.match(playerHotkeys, /toggleSubtitleLines/);
  assert.match(player, /toggleSubtitleLines/);
  assert.match(overlay, /effectiveBinding\("playerSubtitleLines"/);
  assert.doesNotMatch(overlay, /autoFocus/);

  assert.ok(uiFallback["Show subtitle lines"]);
  assert.equal(zhPlayback["Show subtitle lines"], "显示字幕");
  assert.ok(uiFallback["No subtitle track is active. Pick a subtitle first, then try again."]);
  assert.ok(zhPlayback["No subtitle track is active. Pick a subtitle first, then try again."]);
});

test("top chrome drag and resize edges leave the top-right scrollbar strip unobstructed", () => {
  const resizeEdges = read("src/chrome/window-resize-edges.tsx");
  const topbar = read("src/chrome/topbar.tsx");
  const topdock = read("src/chrome/topdock.tsx");
  const cinematic = read("src/chrome/cinematic-overlay.tsx");
  const royal = read("src/chrome/royal-topbar.tsx");
  const floatingTop = read("src/chrome/minui-dock/floating-top.tsx");

  assert.doesNotMatch(resizeEdges, /inset-x-0 top-0/);
  assert.doesNotMatch(resizeEdges, /h-5 w-5/);
  assert.match(topbar, /me-3 grid h-full/);
  assert.match(topdock, /pointer-events-none fixed inset-x-0 top-0/);
  assert.match(cinematic, /pointer-events-none fixed inset-x-0 top-0/);
  assert.match(royal, /pointer-events-none fixed inset-x-0 top-0/);
  assert.match(floatingTop, /pointer-events-none fixed inset-x-0 top-0/);
  assert.match(floatingTop, /inset-y-0 start-0 end-3/);

  // C9: Hidden chrome bars must gate pointer-events-auto on !chromeHidden
  assert.match(topdock, /chromeHidden \? "pointer-events-none" : "pointer-events-auto"/);
  assert.match(cinematic, /chromeHidden \? "pointer-events-none" : "pointer-events-auto"/);
  assert.match(royal, /chromeHidden \? "pointer-events-none" : "pointer-events-auto"/);
  assert.match(floatingTop, /chromeHidden \? "pointer-events-none" : "pointer-events-auto"/);
});
