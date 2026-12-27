import assert from "node:assert/strict";
import test from "node:test";
import {
  CONTROL_META,
  CONTROL_STATES,
  DEFAULT_DEFAULT_CONFIG,
  DEFAULT_STREMIO_CONFIG,
  ICON_REPLACEABLE_CONTROLS,
} from "../src/lib/player-chrome.ts";
import {
  isAutoSkipEnabled,
  nextAutoSkipPatch,
  type AutoSkipSettingsSlice,
} from "../src/lib/skip-intro/auto-skip-toggle.ts";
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

test("auto-skip-toggle is registered and repositionable in player chrome configs", () => {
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
});
