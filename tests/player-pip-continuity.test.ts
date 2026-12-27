// @ts-expect-error Node test types are intentionally outside the browser-only tsconfig.
import assert from "node:assert/strict";
// @ts-expect-error Node test types are intentionally outside the browser-only tsconfig.
import test from "node:test";
import {
  applyOpenPlayerFrame,
  applyReplacePlayerSrcFrame,
  isOverlayFrame,
  navigateUnderPreview,
  playerViewKey,
  preservePreviewMode,
  previewPageStack,
  promoteBackgroundPickerFrame,
  reattachDetachedPipFrame,
  withoutTrailingOverlays,
} from "../src/lib/player/docked-navigation.ts";
import { formatEpisodeTransitionLabel } from "../src/lib/player/episode-transition-label.ts";
import {
  beginPipTransition,
  clearPipTransition,
  ensurePipListeners,
  enterDetachedPip,
  enterResizePip,
  getPipMode,
  isDetachedPipActive,
  isPipActive,
  isPipTransitioning,
  isResizePipActive,
  resetPipStateForTests,
  setPipModeForTests,
  setPipTransportForTests,
  subscribePipMode,
  syncPipStateFromNative,
} from "../src/lib/player/pip-state.ts";
import type { Frame, PlayerSrc } from "../src/lib/view.tsx";

const makePlayerSrc = (overrides: Partial<PlayerSrc> = {}): PlayerSrc => ({
  meta: { id: "tt0108778", type: "series", name: "Friends" },
  url: "https://example.com/ep1.mp4",
  title: "Friends",
  ...overrides,
});

const pushFrame = (stack: Frame[], frame: Frame): Frame[] => [...stack, frame];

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

test("enterResizePip and enterDetachedPip no-op cleanly outside Tauri", async () => {
  resetPipStateForTests();
  await enterResizePip();
  await enterDetachedPip();
  assert.equal(getPipMode(), "none");
  resetPipStateForTests();
});

test("syncPipStateFromNative ignores stale responses when a local toggle wins the race", async () => {
  resetPipStateForTests();
  let resolveDetached!: (v: boolean) => void;
  let resolveResize!: (v: boolean) => void;

  setPipTransportForTests({
    invoke: async <T>(cmd: string): Promise<T> => {
      if (cmd === "pip_window_active") {
        return new Promise<boolean>((r) => {
          resolveDetached = r;
        }) as Promise<T>;
      }
      if (cmd === "window_pip_active") {
        return new Promise<boolean>((r) => {
          resolveResize = r;
        }) as Promise<T>;
      }
      return undefined as T;
    },
    listen: async () => () => {},
  });

  const syncPromise = syncPipStateFromNative();
  // User enters detached PiP while the initial sync is still in flight.
  await enterDetachedPip();
  assert.equal(getPipMode(), "detached");

  // Stale [false, false] arrives late and must NOT revert activeMode to "none".
  resolveDetached(false);
  resolveResize(false);
  const result = await syncPromise;
  assert.equal(result, "detached");
  assert.equal(getPipMode(), "detached");

  resetPipStateForTests();
});

test("ensurePipListeners cleans up partial listeners on failure and clears detached on pip://detached-stop", async () => {
  resetPipStateForTests();
  let unlistens = 0;
  let calls = 0;
  const handlers = new Map<string, () => void>();

  setPipTransportForTests({
    invoke: async <T>() => undefined as T,
    listen: async (event, handler) => {
      calls += 1;
      if (calls === 2) {
        throw new Error("boom");
      }
      handlers.set(event, handler);
      return () => {
        unlistens += 1;
      };
    },
  });

  ensurePipListeners();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(unlistens, 1, "first listener should be cleaned up after second listen fails");

  // Retry succeeds and handles pip://detached-stop.
  setPipTransportForTests({
    invoke: async <T>() => undefined as T,
    listen: async (event, handler) => {
      handlers.set(event, handler);
      return () => {};
    },
  });
  ensurePipListeners();
  await new Promise((r) => setTimeout(r, 10));

  setPipModeForTests("detached");
  beginPipTransition({ title: "Friends" });
  assert.equal(isPipTransitioning(), true);
  handlers.get("pip://detached-stop")?.();
  assert.equal(getPipMode(), "none");
  assert.equal(isPipTransitioning(), false);

  resetPipStateForTests();
});

test("docked-navigation keeps pipBackground picker alive and promotes/reattaches cleanly", () => {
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

  const promoted = promoteBackgroundPickerFrame(stack);
  assert.deepEqual(promoted, [home, fgPicker]);
  assert.deepEqual(reattachDetachedPipFrame(stack), [home, fgPicker]);

  const dockedPlayer: Frame = { kind: "player", src: makePlayerSrc({ pipDocked: true }) };
  assert.deepEqual(reattachDetachedPipFrame([home, dockedPlayer]), [
    home,
    { kind: "player", src: makePlayerSrc({ pipDocked: false }) },
  ]);
});

test("applyOpenPlayerFrame and applyReplacePlayerSrcFrame preserve PiP safely and guard incompatible streams", () => {
  const home: Frame = { kind: "home" };
  const showA = makePlayerSrc({
    meta: { id: "tt0108778", type: "series", name: "Friends" },
    pipDocked: true,
  });
  const showB = makePlayerSrc({ meta: { id: "tt0944947", type: "series", name: "GoT" } });
  const broadcast = makePlayerSrc({
    meta: { id: "live:1", type: "movie", name: "Live" },
    officialBroadcast: {
      provider: "youtube",
      url: "https://youtube.com/watch?v=123",
      title: "Live",
    },
  });
  const sportsDocked = makePlayerSrc({
    meta: { id: "sport:1", type: "movie", name: "Match" },
    sportsDocked: true,
  });

  // Regular show swap in detached PiP keeps pipDocked and signals transition before remount.
  const swapRes = applyOpenPlayerFrame(
    [home, { kind: "player", src: showA }],
    showB,
    true,
    pushFrame,
  );
  assert.equal(swapRes.shouldExitDetachedPip, false);
  assert.equal(swapRes.shouldBeginTransition, true);
  assert.equal(swapRes.nextStack.length, 2);
  assert.equal(swapRes.nextStack[1].kind === "player" && swapRes.nextStack[1].src.pipDocked, true);

  // Official broadcast and sportsDocked exit detached PiP instead of forcing pipDocked.
  const bcRes = applyOpenPlayerFrame(
    [home, { kind: "player", src: showA }],
    broadcast,
    true,
    pushFrame,
  );
  assert.equal(bcRes.shouldExitDetachedPip, true);
  assert.equal(bcRes.shouldBeginTransition, false);
  assert.equal(bcRes.nextStack[1].kind === "player" && bcRes.nextStack[1].src.pipDocked, undefined);

  const spRes = applyOpenPlayerFrame(
    [home, { kind: "player", src: showA }],
    sportsDocked,
    true,
    pushFrame,
  );
  assert.equal(spRes.shouldExitDetachedPip, true);
  assert.equal(spRes.shouldBeginTransition, false);

  // Opening a normal movie while sportsDocked is on the stack strips the stale docked player.
  const fromSports = applyOpenPlayerFrame(
    [home, { kind: "player", src: sportsDocked }],
    showB,
    false,
    pushFrame,
  );
  assert.deepEqual(fromSports.nextStack, [home, { kind: "player", src: showB }]);

  // replacePlayerSrc inherits pipDocked and signals transition when meta.id changes (unmatched local files).
  const localEp1 = makePlayerSrc({
    meta: { id: "local:1", type: "series", name: "Ep 1" },
    pipDocked: true,
  });
  const localEp2 = makePlayerSrc({ meta: { id: "local:2", type: "series", name: "Ep 2" } });
  const localSameId = makePlayerSrc({
    meta: { id: "local:1", type: "series", name: "Ep 1 retry" },
  });

  const repDiff = applyReplacePlayerSrcFrame([home, { kind: "player", src: localEp1 }], localEp2);
  assert.equal(repDiff.shouldBeginTransition, true);
  assert.equal(repDiff.nextStack[1].kind === "player" && repDiff.nextStack[1].src.pipDocked, true);

  const repSame = applyReplacePlayerSrcFrame(
    [home, { kind: "player", src: localEp1 }],
    localSameId,
  );
  assert.equal(repSame.shouldBeginTransition, false);
  assert.equal(repSame.nextStack[1].kind === "player" && repSame.nextStack[1].src.pipDocked, true);

  // preservePreviewMode and playerViewKey contracts.
  assert.equal(preservePreviewMode(showA, showB).pipDocked, true);
  assert.equal(
    playerViewKey(makePlayerSrc({ meta: { id: "iptv:123", type: "movie", name: "CH" } })),
    "player-live",
  );
  assert.equal(playerViewKey(showA), "player-tt0108778");
});

test("formatEpisodeTransitionLabel matches standard, imdb-mapped, and split-cour anime labels", () => {
  assert.equal(
    formatEpisodeTransitionLabel(
      { id: "tt0108778" },
      { season: 5, episode: 4, name: "The One" },
      true,
    ),
    "S5 · E04 · The One",
  );
  assert.equal(
    formatEpisodeTransitionLabel(
      { id: "tt0108778" },
      { season: 2, episode: 3, imdbSeason: 4, imdbEpisode: 12 },
    ),
    "S4 · E12",
  );
  assert.equal(formatEpisodeTransitionLabel({ id: "tt0108778" }, null), undefined);
});
