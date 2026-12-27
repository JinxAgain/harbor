import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  CONTROL_META,
  CONTROL_STATES,
  DEFAULT_DEFAULT_CONFIG,
  DEFAULT_STREMIO_CONFIG,
  ICON_REPLACEABLE_CONTROLS,
} from "../src/lib/player-chrome.ts";
import {
  captureAutoSkipMask,
  computeToggleAutoSkipPatch,
  getHdrAutoSkipBridge,
  isAutoSkipEnabled,
  nextAutoSkipPatch,
  publishHdrAutoSkipBridge,
  type AutoSkipSettingsSlice,
} from "../src/lib/skip-intro/auto-skip-toggle.ts";
import { PROFILE_DB_KEY, listProfiles } from "../src/lib/player-chrome-profiles.ts";
import {
  moveControlOrder,
  moveControlSlot,
} from "../src/views/settings/player-layout-panel/config-helpers.ts";

function slice(overrides: Partial<AutoSkipSettingsSlice> = {}): AutoSkipSettingsSlice {
  return {
    autoSkipIntro: false,
    autoSkipRecap: false,
    autoSkipOutro: false,
    autoSkipAd: false,
    adSkipEnabled: false,
    ...overrides,
  };
}

test("isAutoSkipEnabled and nextAutoSkipPatch handle all-off, all-on, and partial states", () => {
  const allOff = slice();
  assert.equal(isAutoSkipEnabled(allOff), false);
  assert.deepEqual(nextAutoSkipPatch(allOff), {
    autoSkipIntro: true,
    autoSkipRecap: true,
    autoSkipOutro: true,
  });

  const allOn = slice({ autoSkipIntro: true, autoSkipRecap: true, autoSkipOutro: true });
  assert.equal(isAutoSkipEnabled(allOn), true);
  assert.deepEqual(nextAutoSkipPatch(allOn), {
    autoSkipIntro: false,
    autoSkipRecap: false,
    autoSkipOutro: false,
  });

  const partialIntro = slice({ autoSkipIntro: true });
  assert.equal(isAutoSkipEnabled(partialIntro), true);
  assert.deepEqual(nextAutoSkipPatch(partialIntro), {
    autoSkipIntro: false,
    autoSkipRecap: false,
    autoSkipOutro: false,
  });
});

test("nextAutoSkipPatch preserves granular subset across off-to-on round trip", () => {
  const introOnly = slice({ autoSkipIntro: true, autoSkipOutro: false, autoSkipRecap: false });
  const saved = captureAutoSkipMask(introOnly);
  assert.deepEqual(saved, {
    autoSkipIntro: true,
    autoSkipRecap: false,
    autoSkipOutro: false,
    autoSkipAd: false,
  });
  const turnedOff = nextAutoSkipPatch(introOnly);
  assert.deepEqual(turnedOff, {
    autoSkipIntro: false,
    autoSkipRecap: false,
    autoSkipOutro: false,
  });
  // Turning back on restores only intro, never silently enabling outro.
  assert.deepEqual(nextAutoSkipPatch(slice(), saved), {
    autoSkipIntro: true,
    autoSkipRecap: false,
    autoSkipOutro: false,
  });
  // A remembered mask that only had ad skip enabled falls back to all-on when adSkipEnabled is off.
  assert.deepEqual(
    nextAutoSkipPatch(slice({ adSkipEnabled: false }), {
      autoSkipIntro: false,
      autoSkipRecap: false,
      autoSkipOutro: false,
      autoSkipAd: true,
    }),
    {
      autoSkipIntro: true,
      autoSkipRecap: true,
      autoSkipOutro: true,
    },
  );
  // Safe localStorage round trip via computeToggleAutoSkipPatch.
  const origStorage = (globalThis as { localStorage?: unknown }).localStorage;
  const store = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  };
  try {
    assert.deepEqual(computeToggleAutoSkipPatch(introOnly), {
      autoSkipIntro: false,
      autoSkipRecap: false,
      autoSkipOutro: false,
    });
    assert.deepEqual(computeToggleAutoSkipPatch(slice()), {
      autoSkipIntro: true,
      autoSkipRecap: false,
      autoSkipOutro: false,
    });
  } finally {
    (globalThis as { localStorage?: unknown }).localStorage = origStorage;
  }
});

test("nextAutoSkipPatch includes autoSkipAd when adSkipEnabled is on or clearing stale autoSkipAd", () => {
  const adEnabledOff = slice({ adSkipEnabled: true });
  assert.equal(isAutoSkipEnabled(adEnabledOff), false);
  assert.deepEqual(nextAutoSkipPatch(adEnabledOff), {
    autoSkipIntro: true,
    autoSkipRecap: true,
    autoSkipOutro: true,
    autoSkipAd: true,
  });

  const adOnlyOn = slice({ adSkipEnabled: true, autoSkipAd: true });
  assert.equal(isAutoSkipEnabled(adOnlyOn), true);
  assert.deepEqual(nextAutoSkipPatch(adOnlyOn), {
    autoSkipIntro: false,
    autoSkipRecap: false,
    autoSkipOutro: false,
    autoSkipAd: false,
  });

  const staleAdOnly = slice({ adSkipEnabled: false, autoSkipAd: true });
  assert.equal(isAutoSkipEnabled(staleAdOnly), false);
  assert.deepEqual(nextAutoSkipPatch(staleAdOnly), {
    autoSkipIntro: true,
    autoSkipRecap: true,
    autoSkipOutro: true,
  });

  const staleAdWithIntro = slice({ adSkipEnabled: false, autoSkipAd: true, autoSkipIntro: true });
  assert.equal(isAutoSkipEnabled(staleAdWithIntro), true);
  assert.deepEqual(nextAutoSkipPatch(staleAdWithIntro), {
    autoSkipIntro: false,
    autoSkipRecap: false,
    autoSkipOutro: false,
    autoSkipAd: false,
  });
});

test("HDR auto-skip bridge overrides active state and delegates toggle", () => {
  let toggles = 0;
  publishHdrAutoSkipBridge({
    active: true,
    toggle: () => {
      toggles += 1;
    },
  });
  const bridge = getHdrAutoSkipBridge();
  assert.ok(bridge);
  assert.equal(bridge.active, true);
  bridge.toggle();
  assert.equal(toggles, 1);
  publishHdrAutoSkipBridge(null);
  assert.equal(getHdrAutoSkipBridge(), null);
});

test("auto-skip-toggle is registered, repositionable, and migrated into legacy chrome profiles", () => {
  assert.deepEqual(CONTROL_META["auto-skip-toggle"], {
    label: "Auto-skip toggle",
    group: "actions",
    defaultSlot: "bottom-right",
  });
  assert.deepEqual(CONTROL_STATES["auto-skip-toggle"], ["active", "inactive"]);
  assert.equal(ICON_REPLACEABLE_CONTROLS.includes("auto-skip-toggle"), true);

  for (const [name, config] of [
    ["default", DEFAULT_DEFAULT_CONFIG],
    ["stremio", DEFAULT_STREMIO_CONFIG],
  ] as const) {
    const entry = config.controls.find((c) => c.id === "auto-skip-toggle");
    assert.ok(entry, `${name} config should include auto-skip-toggle`);
    assert.equal(entry.slot, "bottom-right");
    assert.equal(entry.order, 26);
    assert.equal(entry.hidden, undefined);
    const sameOrder = config.controls.filter((c) => c.slot === "bottom-right" && c.order === 26);
    assert.equal(sameOrder.length, 1, `${name} order 26 should be unique in bottom-right`);

    const reordered = moveControlOrder(config, "auto-skip-toggle", -1);
    const afterReorder = reordered.controls.find((c) => c.id === "auto-skip-toggle");
    assert.ok(afterReorder && afterReorder.order < 26, `${name} should reorder upward`);

    const movedSlot = moveControlSlot(config, "auto-skip-toggle", -1);
    const afterSlot = movedSlot.controls.find((c) => c.id === "auto-skip-toggle");
    assert.equal(afterSlot?.slot, "bottom-center", `${name} should move to previous slot`);
  }

  // Legacy saved profile missing auto-skip-toggle gets it merged automatically,
  // valid active/inactive custom icons survive, and invalid state keys are stripped.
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
            controls: DEFAULT_DEFAULT_CONFIG.controls.filter((c) => c.id !== "auto-skip-toggle"),
            customIcons: {
              "auto-skip-toggle:active": iconDataUrl,
              "auto-skip-toggle:inactive": iconDataUrl,
              "auto-skip-toggle:invalid": iconDataUrl,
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
    assert.ok(legacy.config.controls.some((c) => c.id === "auto-skip-toggle"));
    assert.equal(legacy.config.customIcons["auto-skip-toggle:active"], iconDataUrl);
    assert.equal(legacy.config.customIcons["auto-skip-toggle:inactive"], iconDataUrl);
    assert.equal(legacy.config.customIcons["auto-skip-toggle:invalid"], undefined);
  } finally {
    (globalThis as { localStorage?: unknown }).localStorage = origStorage;
  }
});

test("SkipPillContainer gates ad auto-skip on adSkipEnabled", () => {
  const source = readFileSync(
    new URL("../src/views/player/skip-pill-container.tsx", import.meta.url),
    "utf8",
  );
  assert.match(
    source,
    /realActiveSkip\.kind === "ad" && settings\.adSkipEnabled && settings\.autoSkipAd/,
  );
});
