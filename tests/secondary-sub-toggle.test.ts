import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { TrackInfo } from "../src/lib/player/bridge.ts";
import {
  adoptSecondarySubTrackId,
  getRememberedSecondarySub,
  getSecondarySubToggleBridge,
  publishSecondarySubToggleBridge,
  rememberSecondarySub,
  resetSecondarySub,
  resolveSecondarySubToggle,
  setSecondarySub,
} from "../src/lib/player/secondary-sub.ts";
import {
  CONTROL_META,
  CONTROL_STATES,
  DEFAULT_DEFAULT_CONFIG,
  DEFAULT_STREMIO_CONFIG,
  ICON_REPLACEABLE_CONTROLS,
} from "../src/lib/player-chrome.ts";
import { PROFILE_DB_KEY, listProfiles } from "../src/lib/player-chrome-profiles.ts";
import {
  HOTKEYS,
  effectiveBinding,
  findHotkeyMatch,
} from "../src/lib/hotkeys.ts";
import uiFallback from "../src/lib/i18n/locales/ui-fallback.ts";
import zhCoverage from "../src/lib/i18n/locales/zh/coverage.ts";
import zhPlayback from "../src/lib/i18n/locales/zh/playback.ts";
import {
  moveControlOrder,
  moveControlSlot,
} from "../src/views/settings/player-layout-panel/config-helpers.ts";

function track(overrides: Partial<TrackInfo> & { id: string }): TrackInfo {
  return {
    title: overrides.id,
    lang: "eng",
    selected: false,
    secondary: false,
    external: false,
    ...overrides,
  };
}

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

test("resolveSecondarySubToggle handles all 5 resolution paths", () => {
  const enPrimary = track({ id: "t-en", lang: "eng", selected: true });
  const zhSub = track({ id: "t-zh", lang: "zho", title: "Chinese" });
  const frSub = track({ id: "t-fr", lang: "fra", title: "French" });
  const pgsSub = track({ id: "t-pgs", lang: "zho", codec: "hdmv_pgs_subtitle" });

  // 1. turn-off when a secondary track is currently active
  assert.deepEqual(
    resolveSecondarySubToggle({
      tracks: [enPrimary, { ...zhSub, secondary: true }],
      secondarySubLang: "Chinese",
      rememberedTrackId: null,
      allowBitmap: true,
      preferEmbedded: false,
    }),
    { kind: "turn-off", previousTrackId: "t-zh" },
  );

  // 2. turn-on-remembered takes priority over secondarySubLang and skips primary
  assert.deepEqual(
    resolveSecondarySubToggle({
      tracks: [enPrimary, zhSub, frSub],
      secondarySubLang: "Chinese",
      rememberedTrackId: "t-fr",
      allowBitmap: true,
      preferEmbedded: false,
    }),
    { kind: "turn-on-remembered", track: frSub },
  );

  // Remembered track that became primary is ignored and falls back to secondarySubLang
  assert.deepEqual(
    resolveSecondarySubToggle({
      tracks: [enPrimary, zhSub],
      secondarySubLang: "Chinese",
      rememberedTrackId: "t-en",
      allowBitmap: true,
      preferEmbedded: false,
    }),
    { kind: "turn-on-auto", track: zhSub },
  );

  // Remembered bitmap track is skipped when allowBitmap is false
  assert.deepEqual(
    resolveSecondarySubToggle({
      tracks: [enPrimary, pgsSub],
      secondarySubLang: "Chinese",
      rememberedTrackId: "t-pgs",
      allowBitmap: false,
      preferEmbedded: false,
    }),
    { kind: "no-matching-track", lang: "Chinese" },
  );

  // 3. turn-on-auto picks matching secondarySubLang
  assert.deepEqual(
    resolveSecondarySubToggle({
      tracks: [enPrimary, zhSub, frSub],
      secondarySubLang: "Chinese",
      rememberedTrackId: null,
      allowBitmap: true,
      preferEmbedded: false,
    }),
    { kind: "turn-on-auto", track: zhSub },
  );

  // 4. missing-language when no remembered track and secondarySubLang is empty
  assert.deepEqual(
    resolveSecondarySubToggle({
      tracks: [enPrimary, frSub],
      secondarySubLang: "   ",
      rememberedTrackId: null,
      allowBitmap: true,
      preferEmbedded: false,
    }),
    { kind: "missing-language" },
  );

  // 5. no-matching-track does not guess another language
  assert.deepEqual(
    resolveSecondarySubToggle({
      tracks: [enPrimary, frSub],
      secondarySubLang: "Japanese",
      rememberedTrackId: null,
      allowBitmap: true,
      preferEmbedded: false,
    }),
    { kind: "no-matching-track", lang: "Japanese" },
  );
});

test("rememberSecondarySub, adoptSecondarySubTrackId, and resetSecondarySub manage lifecycle", () => {
  resetSecondarySub();
  assert.equal(getRememberedSecondarySub(), null);

  rememberSecondarySub("sub-1");
  setSecondarySub("sub-1");
  assert.equal(getRememberedSecondarySub(), "sub-1");

  adoptSecondarySubTrackId("sub-1", "sub-2");
  assert.equal(getRememberedSecondarySub(), "sub-2");

  resetSecondarySub();
  assert.equal(getRememberedSecondarySub(), null);
});

test("SecondarySubToggleBridge publishes active state, label, and toggle callback", () => {
  let toggles = 0;
  publishSecondarySubToggleBridge({
    active: true,
    label: "Chinese",
    toggle: () => {
      toggles += 1;
    },
  });
  const bridge = getSecondarySubToggleBridge();
  assert.ok(bridge);
  assert.equal(bridge.active, true);
  assert.equal(bridge.label, "Chinese");
  bridge.toggle();
  assert.equal(toggles, 1);

  publishSecondarySubToggleBridge(null);
  assert.equal(getSecondarySubToggleBridge(), null);
});

test("secondary-sub-toggle is registered, repositionable, and migrated into legacy chrome profiles", () => {
  assert.deepEqual(CONTROL_META["secondary-sub-toggle"], {
    label: "Secondary subtitles",
    group: "actions",
    defaultSlot: "bottom-right",
  });
  assert.deepEqual(CONTROL_STATES["secondary-sub-toggle"], ["active", "inactive"]);
  assert.equal(ICON_REPLACEABLE_CONTROLS.includes("secondary-sub-toggle"), true);

  for (const [name, config] of [
    ["default", DEFAULT_DEFAULT_CONFIG],
    ["stremio", DEFAULT_STREMIO_CONFIG],
  ] as const) {
    const entry = config.controls.find((c) => c.id === "secondary-sub-toggle");
    assert.ok(entry, `${name} config should include secondary-sub-toggle`);
    assert.equal(entry.slot, "bottom-right");
    assert.equal(entry.order, 21);
    assert.equal(entry.hidden, undefined);
    const sameOrder = config.controls.filter((c) => c.slot === "bottom-right" && c.order === 21);
    assert.equal(sameOrder.length, 1, `${name} order 21 should be unique in bottom-right`);

    const reordered = moveControlOrder(config, "secondary-sub-toggle", -1);
    const afterReorder = reordered.controls.find((c) => c.id === "secondary-sub-toggle");
    assert.ok(afterReorder && afterReorder.order < 21, `${name} should reorder upward`);

    const movedSlot = moveControlSlot(config, "secondary-sub-toggle", -1);
    const afterSlot = movedSlot.controls.find((c) => c.id === "secondary-sub-toggle");
    assert.equal(afterSlot?.slot, "bottom-center", `${name} should move to previous slot`);
  }

  const origStorage = (globalThis as { localStorage?: unknown }).localStorage;
  const store = new Map<string, string>();
  const iconDataUrl = "data:image/png;base64,iVBORw0KGgo=";
  store.set(
    PROFILE_DB_KEY,
    JSON.stringify({
      profiles: [
        {
          id: "legacy",
          name: "Legacy",
          themeId: "default",
          createdAt: 1,
          modifiedAt: 1,
          config: {
            controls: DEFAULT_DEFAULT_CONFIG.controls.filter(
              (c) => c.id !== "secondary-sub-toggle",
            ),
            customIcons: {
              "secondary-sub-toggle:active": iconDataUrl,
              "secondary-sub-toggle:inactive": iconDataUrl,
              "secondary-sub-toggle:invalid": iconDataUrl,
            },
            panels: {},
            options: { volumeStyle: "popover", timeFormat: "elapsed-total" },
          },
        },
      ],
      active: { default: "legacy" },
    }),
  );
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  };
  try {
    const profiles = listProfiles("default");
    const legacy = profiles.find((p) => p.id === "legacy");
    assert.ok(legacy);
    assert.ok(legacy.config.controls.some((c) => c.id === "secondary-sub-toggle"));
    assert.equal(legacy.config.customIcons["secondary-sub-toggle:active"], iconDataUrl);
    assert.equal(legacy.config.customIcons["secondary-sub-toggle:inactive"], iconDataUrl);
    assert.equal(legacy.config.customIcons["secondary-sub-toggle:invalid"], undefined);
  } finally {
    (globalThis as { localStorage?: unknown }).localStorage = origStorage;
  }
});

test("playerSecondarySubToggle (d) and playerAutoSkipToggle (k) hotkeys match defaults and overrides", () => {
  const secSub = HOTKEYS.find((h) => h.id === "playerSecondarySubToggle");
  assert.deepEqual(secSub, {
    id: "playerSecondarySubToggle",
    scope: "Player",
    group: "Tracks",
    label: "Toggle secondary subtitles",
    description: "Turn the second subtitle track on or off.",
    defaultBinding: "d",
  });

  const autoSkip = HOTKEYS.find((h) => h.id === "playerAutoSkipToggle");
  assert.deepEqual(autoSkip, {
    id: "playerAutoSkipToggle",
    scope: "Player",
    group: "Playback",
    label: "Toggle auto-skip",
    description: "Turn automatic intro, recap, outro, and ad skipping on or off.",
    defaultBinding: "k",
  });

  assert.equal(findHotkeyMatch(keyboardEvent("d"), {}, "Player"), "playerSecondarySubToggle");
  assert.equal(findHotkeyMatch(keyboardEvent("k"), {}, "Player"), "playerAutoSkipToggle");

  const overrides = {
    playerSecondarySubToggle: "alt+d",
    playerAutoSkipToggle: "alt+k",
  };
  assert.equal(
    findHotkeyMatch(keyboardEvent("d", { altKey: true }), overrides, "Player"),
    "playerSecondarySubToggle",
  );
  assert.equal(findHotkeyMatch(keyboardEvent("d"), overrides, "Player"), null);
  assert.equal(effectiveBinding("playerAutoSkipToggle", overrides), "alt+k");

  const shortcutsSrc = readFileSync(
    new URL("../src/views/player/hooks/use-keyboard-shortcuts.ts", import.meta.url),
    "utf8",
  );
  assert.match(shortcutsSrc, /match\("playerSecondarySubToggle"\)/);
  assert.match(shortcutsSrc, /match\("playerAutoSkipToggle"\)/);
});

test("ui-fallback and zh locales include all secondary subtitle and auto-skip strings", () => {
  const playbackKeys = [
    "Secondary subtitles",
    "Toggle secondary subtitles",
    "Turn the second subtitle track on or off.",
    "Secondary subtitles: On",
    "Secondary subtitles: Off",
    "Secondary subtitles: {lang}",
    "No second subtitle language set. Choose one in Settings or pick a 2nd track in Subtitles.",
    "No matching secondary subtitle found ({lang}). Pick one in Subtitles or change the second language in Settings.",
  ];
  for (const key of playbackKeys) {
    assert.ok(uiFallback[key], `uiFallback missing: ${key}`);
    assert.ok(zhPlayback[key], `zhPlayback missing: ${key}`);
  }

  const coverageKeys = [
    "Toggle auto-skip",
    "Auto-skip: On",
    "Auto-skip: Off",
    "Turn automatic intro, recap, outro, and ad skipping on or off.",
    "Enable second subtitle",
    "Automatically show the second subtitle track when available. You can also toggle this during playback.",
  ];
  for (const key of coverageKeys) {
    assert.ok(uiFallback[key], `uiFallback missing: ${key}`);
    assert.ok(zhCoverage[key], `zhCoverage missing: ${key}`);
  }
});
