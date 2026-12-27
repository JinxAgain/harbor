import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { hookHarness } from "./helpers/hook-harness.ts";

test("a valid zero-start intro waits for playback and remains skippable after resume resolves", () => {
  let position = 0;
  const skips: number[] = [];
  const segment = { kind: "intro", startSec: 0, endSec: 90, source: "chapters" };
  const h = hookHarness("src/views/player/skip-pill-container.tsx", "SkipPillContainer", {
    "react/jsx-runtime": { jsx: (_type: any, props: any) => props },
    "@/lib/player/playback-clock": {
      usePlaybackPositionGated: (active: boolean) => (active ? position : 0),
    },
    "@/components/player/skip-pill": { SkipPill() {} },
    "@/views/big-picture/player/bp-skip-pill": { BpSkipPill() {} },
    "@/lib/skip-intro": {
      activeSegment: (_segments: any, at: number) => (at < 90 ? segment : null),
    },
    "@/lib/settings": {
      useSettings: () => ({
        settings: {
          autoSkipIntro: true,
          nextEpisodeLeadSec: 0,
          showSkipButton: true,
          skipButtonHideSec: 0,
        },
      }),
    },
  });
  const args = {
    skipSegments: [segment],
    durationSec: 1800,
    hasNextEpisode: false,
    allowAutoSkip: false,
    onSkip: (sec: number) => skips.push(sec),
  };
  h.render(args);
  position = 1;
  h.render(args);
  assert.deepEqual(skips, [], "pending resume owns the seek");
  position = 0;
  args.allowAutoSkip = true;
  h.render(args);
  assert.deepEqual(skips, [], "a reset clock is not evidence playback started");
  position = 1;
  h.render(args);
  position = 2;
  h.render(args);
  assert.deepEqual(skips, [90], "valid zero-start intros still skip once");
});

test("SkipPillContainer auto-skips silently when showUi is false (PiP mode)", () => {
  let position = 10;
  const clockActive: boolean[] = [];
  const skips: number[] = [];
  const segment = { kind: "intro", startSec: 0, endSec: 90, source: "chapters" };
  const h = hookHarness("src/views/player/skip-pill-container.tsx", "SkipPillContainer", {
    "react/jsx-runtime": { jsx: (_type: any, props: any) => props },
    "@/lib/player/playback-clock": {
      usePlaybackPositionGated: (active: boolean) => {
        clockActive.push(active);
        return active ? position : 0;
      },
    },
    "@/components/player/skip-pill": { SkipPill() {} },
    "@/views/big-picture/player/bp-skip-pill": { BpSkipPill() {} },
    "@/lib/skip-intro": {
      activeSegment: (_segments: any, at: number) => (at < 90 ? segment : null),
    },
    "@/lib/settings": {
      useSettings: () => ({
        settings: {
          autoSkipIntro: true,
          autoSkipRecap: false,
          autoSkipOutro: false,
          adSkipEnabled: false,
          autoSkipAd: false,
          nextEpisodeLeadSec: 0,
          showSkipButton: true,
          skipButtonHideSec: 0,
        },
      }),
    },
  });
  const rendered = h.render({
    skipSegments: [segment],
    durationSec: 1800,
    hasNextEpisode: false,
    allowAutoSkip: true,
    showUi: false,
    onSkip: (sec: number) => skips.push(sec),
  });
  assert.equal(rendered, null, "PiP mode must not render a skip overlay");
  assert.deepEqual(clockActive, [true], "PiP subscribes to clock when auto-skip is enabled");
  assert.deepEqual(skips, [90], "enabled auto-skip still triggers in PiP mode");
});

test("SkipPillContainer skips clock subscription when showUi is false and auto-skip is off", () => {
  const clockActive: boolean[] = [];
  const skips: number[] = [];
  const segment = { kind: "intro", startSec: 0, endSec: 90, source: "chapters" };
  const h = hookHarness("src/views/player/skip-pill-container.tsx", "SkipPillContainer", {
    "react/jsx-runtime": { jsx: (_type: any, props: any) => props },
    "@/lib/player/playback-clock": {
      usePlaybackPositionGated: (active: boolean) => {
        clockActive.push(active);
        return active ? 10 : 0;
      },
    },
    "@/components/player/skip-pill": { SkipPill() {} },
    "@/views/big-picture/player/bp-skip-pill": { BpSkipPill() {} },
    "@/lib/skip-intro": {
      activeSegment: (_segments: any, at: number) => (at < 90 ? segment : null),
    },
    "@/lib/settings": {
      useSettings: () => ({
        settings: {
          autoSkipIntro: false,
          autoSkipRecap: false,
          autoSkipOutro: false,
          adSkipEnabled: false,
          autoSkipAd: false,
          nextEpisodeLeadSec: 15,
          showSkipButton: true,
          skipButtonHideSec: 0,
        },
      }),
    },
  });
  const rendered = h.render({
    skipSegments: [segment],
    durationSec: 1800,
    hasNextEpisode: true,
    hasNextEpDisplay: true,
    allowAutoSkip: true,
    showUi: false,
    onSkip: (sec: number) => skips.push(sec),
  });
  assert.equal(rendered, null);
  assert.deepEqual(clockActive, [false]);
  assert.deepEqual(skips, []);
});

test("ToolsLayer keeps SkipPillContainer mounted during PiP with showUi={!pipMode}", () => {
  const source = readFileSync(
    new URL("../src/views/player/tools-layer.tsx", import.meta.url),
    "utf8",
  );
  assert.match(source, /showUi=\{!pipMode\}/);
  assert.doesNotMatch(
    source,
    /!pipMode\s*&&\s*!drawMode\s*&&\s*!showWaiting[\s\S]*?<SkipPillContainer/,
  );
});
