// @ts-expect-error Node test types are intentionally outside the browser-only tsconfig.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
// @ts-expect-error Node test types are intentionally outside the browser-only tsconfig.
import test from "node:test";
import ts from "typescript";
import { SubtitlePreparationError } from "../src/lib/subtitles/prepare.ts";
import { PreparedSubtitleCleanupRegistry } from "../src/lib/player/prepared-subtitle-cleanups.ts";
import { subtitleLoadMetadataOf } from "../src/lib/subtitles/provider-label.ts";
import {
  activeTranslationJobs,
  clearTranslationJobs,
  completeTranslationJob,
  registerTranslationJob,
  TRANSLATION_JOB_MAX_MS,
} from "../src/lib/subtitles/translation-jobs.ts";
import { flushBridge, mpvBridgeHarness } from "./helpers/mpv-bridge-harness.ts";

function createHookRunner() {
  const states: unknown[] = [];
  const refs: Array<{ current: unknown }> = [];
  const effects: Array<{ deps: unknown[] | undefined; cleanup?: () => void }> = [];
  const pending: Array<{
    index: number;
    fn: () => void | (() => void);
    deps: unknown[] | undefined;
  }> = [];
  let stateCursor = 0;
  let refCursor = 0;
  let effectCursor = 0;

  const depsChanged = (a: unknown[] | undefined, b: unknown[] | undefined) => {
    if (!a || !b || a.length !== b.length) return true;
    return a.some((val, i) => !Object.is(val, b[i]));
  };

  const reactMock = {
    useState<T>(init: T | (() => T)) {
      const idx = stateCursor++;
      if (!(idx in states)) {
        states[idx] = typeof init === "function" ? (init as () => T)() : init;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        states[idx] =
          typeof next === "function" ? (next as (prev: T) => T)(states[idx] as T) : next;
      };
      return [states[idx] as T, setState] as const;
    },
    useRef<T>(init: T) {
      const idx = refCursor++;
      if (!(idx in refs)) refs[idx] = { current: init };
      return refs[idx] as { current: T };
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T) {
      return fn;
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const index = effectCursor++;
      const prev = effects[index];
      if (!prev || depsChanged(prev.deps, deps)) {
        pending.push({ index, fn, deps });
      }
    },
  };

  return {
    reactMock,
    render<T>(fn: () => T): T {
      stateCursor = 0;
      refCursor = 0;
      effectCursor = 0;
      pending.length = 0;
      const result = fn();
      while (pending.length > 0) {
        const item = pending.shift()!;
        effects[item.index]?.cleanup?.();
        const cleanup = item.fn();
        effects[item.index] = {
          deps: item.deps,
          cleanup: typeof cleanup === "function" ? cleanup : undefined,
        };
      }
      return result;
    },
    unmount() {
      for (const eff of effects) eff?.cleanup?.();
    },
  };
}

test("mpv loadfile reload surfaces fast HTTP 403 end-file error instead of swallowing it, while ignoring stale eof", async () => {
  const h = mpvBridgeHarness();
  try {
    await h.bridge.load({ url: "http://example.test/ep2.mkv", startAtSec: 0 });
    h.emitEvent({ event: "file-loaded" });
    h.emitEvent({ event: "playback-restart" });

    // Same-session reload (mpvStarted = true)
    await h.bridge.load({ url: "http://example.test/ep2.mkv", startAtSec: 25.4 });

    // Stale EOF from the stopped stream before file-loaded must be ignored
    h.emitEvent({ event: "end-file", reason: "eof" });
    assert.equal(h.snapshot().status, "loading");
    assert.equal(h.snapshot().errorCode, null);

    // Fast HTTP 403 error (<1500ms) from the new loadfile must surface immediately
    h.emitEvent({ event: "end-file", reason: "error" });
    assert.equal(h.snapshot().status, "error");
    assert.equal(h.snapshot().errorCode, "decode");
  } finally {
    h.bridge.destroy();
  }
});

test("ordinary subtitle addon errors never register translation jobs; only explicit translation-pending does", async () => {
  const h = mpvBridgeHarness();
  try {
    await h.bridge.load({ url: "http://example.test/video.mkv" });
    h.emitEvent({ event: "file-loaded" });

    const seenTranslationFlags: boolean[] = [];
    h.prepareWith(async (input) => {
      seenTranslationFlags.push(Boolean(input.translation));
      if (input.translation) {
        throw new SubtitlePreparationError("translation-pending", "still translating");
      }
      throw new SubtitlePreparationError("invalid-cues", "corrupt html response");
    });

    const ordinaryMeta = subtitleLoadMetadataOf({
      id: "os-123",
      url: "https://opensubtitles.example/sub/123.srt",
      lang: "Chinese",
      source: "addon",
      provider: "OpenSubtitles v3",
    });
    assert.equal(ordinaryMeta.refreshable, true);
    assert.equal(ordinaryMeta.translation, false);

    const ordinaryOk = await h.bridge.addSubtitle(
      ordinaryMeta.originalUrl!,
      "zh",
      "OpenSubtitles",
      false,
      ordinaryMeta,
    );
    assert.equal(ordinaryOk, false);
    assert.equal(h.translationJobs.length, 0);

    // Ordinary addon returning translation-pending-like filename without translation=true must still not register
    const translationMeta = subtitleLoadMetadataOf({
      id: "sm-456",
      url: "https://submaker.example/translate/zh.srt",
      lang: "Make Chinese",
      source: "addon",
      provider: "SubMaker",
    });
    assert.equal(translationMeta.translation, true);

    const translationOk = await h.bridge.addSubtitle(
      translationMeta.originalUrl!,
      "zh",
      "SubMaker",
      true,
      translationMeta,
    );
    assert.equal(translationOk, false);
    assert.equal(h.translationJobs.length, 1);
    assert.equal(h.translationJobs[0]?.url, translationMeta.originalUrl);
    assert.deepEqual(seenTranslationFlags, [false, true]);
  } finally {
    h.bridge.destroy();
  }
});

test("useTranslationAutoSelect stops polling expired jobs instead of re-reading stale jobsRef", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_000 });
  clearTranslationJobs();
  t.after(() => {
    clearTranslationJobs();
    t.mock.timers.reset();
  });

  const source = readFileSync(
    new URL("../src/views/player/hooks/use-translation-auto-select.ts", import.meta.url),
    "utf8",
  );
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;

  const hooks = createHookRunner();
  const listeners = new Set<() => void>();
  const addedMarks: string[] = [];
  const mod = { exports: {} as { useTranslationAutoSelect: (args: any) => void } };

  new Function("require", "module", "exports", "window", compiled)(
    (id: string) => {
      if (id === "react") {
        return {
          ...hooks.reactMock,
        };
      }
      if (id === "@/lib/subtitles/added-subs") {
        return { markAddedSub: (url: string) => addedMarks.push(url) };
      }
      if (id === "@/lib/subtitles/translation-jobs") {
        return {
          activeTranslationJobs,
          clearTranslationJobs,
          completeTranslationJob,
          expiredTranslationJobs: () =>
            activeTranslationJobs().filter(
              (j) => Date.now() - j.startedAt >= TRANSLATION_JOB_MAX_MS,
            ),
          TRANSLATION_JOB_MAX_MS,
          useTranslationJobs: () => activeTranslationJobs(),
        };
      }
      return {};
    },
    mod,
    mod.exports,
    {
      setInterval: globalThis.setInterval,
      clearInterval: globalThis.clearInterval,
    },
  );
  void listeners;

  const jobUrl = "https://submaker.example/translate/stale.srt";
  let addCalls = 0;
  const bridgeRef = {
    current: {
      addSubtitle: async () => {
        addCalls += 1;
        // Simulate mpv returning false after failing
        return false;
      },
    },
  };

  // Mount first so the initial clearTranslationJobs() mediaUrl effect runs, then register job and re-render.
  hooks.render(() =>
    mod.exports.useTranslationAutoSelect({ bridgeRef, mediaUrl: "http://example.test/video.mkv" }),
  );
  registerTranslationJob({
    url: jobUrl,
    lang: "zh",
    title: "SubMaker",
    metadata: { translation: true },
  });
  hooks.render(() =>
    mod.exports.useTranslationAutoSelect({ bridgeRef, mediaUrl: "http://example.test/video.mkv" }),
  );

  // First 30s tick while job is still active
  t.mock.timers.tick(30_000);
  await flushBridge();
  assert.equal(addCalls, 1);
  assert.equal(activeTranslationJobs().length, 1);

  // Advance past TRANSLATION_JOB_MAX_MS (10 minutes): expired job must be dropped BEFORE polling
  t.mock.timers.tick(TRANSLATION_JOB_MAX_MS);
  await flushBridge();
  assert.equal(addCalls, 1, "expired job must not be polled again");
  assert.equal(activeTranslationJobs().length, 0);
  hooks.unmount();
});

test("useAutoRetry preserves startAtSec across mid-playback reloads and surfaces sourceError when reload fails", async () => {
  const source = readFileSync(
    new URL("../src/views/player/hooks/use-auto-retry.ts", import.meta.url),
    "utf8",
  );
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;

  const hooks = createHookRunner();
  let playbackPos = 25.5;
  const loads: Array<Record<string, unknown>> = [];
  const openPickerCalls: Array<unknown[]> = [];
  const mod = { exports: {} as { useAutoRetry: (args: any) => any } };

  new Function("require", "module", "exports", "window", compiled)(
    (id: string) => {
      if (id === "react") return hooks.reactMock;
      if (id === "@/lib/player/playback-clock") {
        return {
          getPlaybackBuffered: () => 0,
          getPlaybackPosition: () => playbackPos,
          usePlaybackFlag: (fn: () => boolean) => fn(),
        };
      }
      if (id === "@/lib/player/playback-end") {
        return {
          isTruncatedEnd: (snap: { durationSec: number }, pos: number) =>
            snap.durationSec > 120 && pos > 0 && pos < snap.durationSec - 120,
        };
      }
      if (id === "@/lib/player/local-url") return { isLocalUrl: () => false };
      if (id === "@/lib/player/stream-probe") {
        return {
          probeStreamStatus: async () => ({
            status: 403,
            host: "pikpak.example",
            reason: "http_error",
          }),
        };
      }
      if (id === "@/lib/picker-cache") return { clearOnePickerCache() {} };
      if (id === "@/lib/playback-history") return { clearMatchingPlayback() {} };
      if (id === "@/lib/streams/resolve") return { resolveViaDebrids: async () => ({ ok: false }) };
      if (id === "@/lib/stream-proxy") {
        return {
          registerStreamProxy: async () => {
            throw new Error("no proxy in unit test");
          },
        };
      }
      if (id === "@/lib/stremio-server") {
        return { buildTranscodedUrl: (u: string) => u, probeStremioServer: async () => false };
      }
      if (id === "../player-utils") {
        return {
          BLACK_SCREEN_GRACE_MS: 6000,
          MAX_AUTORETRY_ATTEMPTS: 5,
          NEVER_STARTED_CEILING_MS: 45000,
          ROOM_STALL_MS: 9000,
          SLOW_LOAD_MS: 50000,
          STUCK_AUTORETRY_MS: 18000,
        };
      }
      if (id === "@/lib/torrent/engine-stats") return { GENUINE_FAILURE_WINDOW_MS: 15000 };
      return {};
    },
    mod,
    mod.exports,
    {
      setTimeout: () => 1,
      clearTimeout: () => {},
      setInterval: () => 1,
      clearInterval: () => {},
    },
  );

  const selfFrameReadyRef = { current: true };
  const bridgeRef = {
    current: {
      load: async (args: Record<string, unknown>) => {
        loads.push(args);
      },
      destroy() {},
    },
  };
  const src = {
    url: "http://pikpak.example:7000/play/ep2.mkv",
    meta: { id: "kitsu:50792", name: "Fool Night", type: "series" },
    episode: { season: 1, episode: 2 },
    autoFired: true,
    subtitles: [],
    notWebReady: false,
  };

  // 1. Initial playing snapshot at 25.5s
  hooks.render(() =>
    mod.exports.useAutoRetry({
      bridgeRef,
      src,
      snap: {
        status: "playing",
        positionSec: 25.5,
        durationSec: 1617.9,
        videoWidth: 1920,
        videoHeight: 1080,
        firstFrameReady: true,
        errorCode: null,
      },
      stremioServerTranscode: false,
      instantPlay: false,
      inRoom: true,
      debrids: [],
      selfFrameReadyRef,
      openPicker: (...args: unknown[]) => openPickerCalls.push(args),
      engineFailure: false,
      isP2pEngine: false,
      engineStats: null,
    }),
  );

  // 2. Premature EOF at 25.5s triggers same-URL reload with startAtSec = 25.5
  hooks.render(() =>
    mod.exports.useAutoRetry({
      bridgeRef,
      src,
      snap: {
        status: "ended",
        positionSec: 25.5,
        durationSec: 1617.9,
        videoWidth: 1920,
        videoHeight: 1080,
        firstFrameReady: true,
        errorCode: null,
      },
      stremioServerTranscode: false,
      instantPlay: false,
      inRoom: true,
      debrids: [],
      selfFrameReadyRef,
      openPicker: (...args: unknown[]) => openPickerCalls.push(args),
      engineFailure: false,
      isP2pEngine: false,
      engineStats: null,
    }),
  );
  assert.equal(loads.length, 1);
  assert.equal(loads[0]?.startAtSec, 25.5);

  // 3. Reloaded stream enters loading at 0s then fails with decode error -> sameUrlRetried preserves startAtSec = 25.5
  playbackPos = 0;
  hooks.render(() =>
    mod.exports.useAutoRetry({
      bridgeRef,
      src,
      snap: {
        status: "loading",
        positionSec: 0,
        durationSec: 0,
        videoWidth: 0,
        videoHeight: 0,
        firstFrameReady: false,
        errorCode: null,
      },
      stremioServerTranscode: false,
      instantPlay: false,
      inRoom: true,
      debrids: [],
      selfFrameReadyRef,
      openPicker: (...args: unknown[]) => openPickerCalls.push(args),
      engineFailure: false,
      isP2pEngine: false,
      engineStats: null,
    }),
  );

  hooks.render(() =>
    mod.exports.useAutoRetry({
      bridgeRef,
      src,
      snap: {
        status: "error",
        positionSec: 0,
        durationSec: 0,
        videoWidth: 0,
        videoHeight: 0,
        firstFrameReady: false,
        errorCode: "decode",
      },
      stremioServerTranscode: false,
      instantPlay: false,
      inRoom: true,
      debrids: [],
      selfFrameReadyRef,
      openPicker: (...args: unknown[]) => openPickerCalls.push(args),
      engineFailure: false,
      isP2pEngine: false,
      engineStats: null,
    }),
  );
  assert.equal(loads.length, 2);
  assert.equal(loads[1]?.startAtSec, 25.5, "sameUrlRetried must preserve resume position");

  // 4. Subsequent HTTP 403 error on the reload (errorCode flips null -> "decode") surfaces SourceErrorCard instead of silent black screen
  hooks.render(() =>
    mod.exports.useAutoRetry({
      bridgeRef,
      src,
      snap: {
        status: "loading",
        positionSec: 0,
        durationSec: 0,
        videoWidth: 0,
        videoHeight: 0,
        firstFrameReady: false,
        errorCode: null,
      },
      stremioServerTranscode: false,
      instantPlay: false,
      inRoom: true,
      debrids: [],
      selfFrameReadyRef,
      openPicker: (...args: unknown[]) => openPickerCalls.push(args),
      engineFailure: false,
      isP2pEngine: false,
      engineStats: null,
    }),
  );

  let state = hooks.render(() =>
    mod.exports.useAutoRetry({
      bridgeRef,
      src,
      snap: {
        status: "error",
        positionSec: 0,
        durationSec: 0,
        videoWidth: 0,
        videoHeight: 0,
        firstFrameReady: false,
        errorCode: "decode",
      },
      stremioServerTranscode: false,
      instantPlay: false,
      inRoom: true,
      debrids: [],
      selfFrameReadyRef,
      openPicker: (...args: unknown[]) => openPickerCalls.push(args),
      engineFailure: false,
      isP2pEngine: false,
      engineStats: null,
    }),
  );
  await flushBridge();
  state = hooks.render(() =>
    mod.exports.useAutoRetry({
      bridgeRef,
      src,
      snap: {
        status: "error",
        positionSec: 0,
        durationSec: 0,
        videoWidth: 0,
        videoHeight: 0,
        firstFrameReady: false,
        errorCode: "decode",
      },
      stremioServerTranscode: false,
      instantPlay: false,
      inRoom: true,
      debrids: [],
      selfFrameReadyRef,
      openPicker: (...args: unknown[]) => openPickerCalls.push(args),
      engineFailure: false,
      isP2pEngine: false,
      engineStats: null,
    }),
  );

  assert.ok(state.sourceError != null, "mid-playback reload failure must surface SourceErrorCard");
  assert.equal(state.sourceError.midPlayback, true);
  assert.equal(state.sourceError.status, 403);
  assert.equal(state.sourceError.reason, "http_error");
  assert.equal(openPickerCalls.length, 0, "must not kick user out of Watch Together room");

  // 5. Clicking Retry on mid-playback SourceErrorCard reconnects in place with startAtSec = 25.5
  state.retryCurrentSource();
  assert.equal(loads.length, 3);
  assert.equal(loads[2]?.startAtSec, 25.5);

  const playerSrc = readFileSync(new URL("../src/views/player.tsx", import.meta.url), "utf8");
  assert.match(
    playerSrc,
    /\(src\.autoFired === false \|\| sourceError\.midPlayback\) && !sourceError\.exhausted/,
  );

  hooks.unmount();
});

test("useAutoRetry uses getLastSeekTarget on mid-seek premature EOF, passes preserveSubtitles, and surfaces midPlayback sourceError after 3 reloads", async () => {
  const source = readFileSync(
    new URL("../src/views/player/hooks/use-auto-retry.ts", import.meta.url),
    "utf8",
  );
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;

  const hooks = createHookRunner();
  let playbackPos = 12.0;
  const mod = { exports: {} as { useAutoRetry: (args: any) => any } };
  new Function("require", "module", "exports", "window", compiled)(
    (id: string) => {
      if (id === "react") return hooks.reactMock;
      if (id === "@/lib/player/playback-clock") {
        return {
          getPlaybackBuffered: () => 0,
          getPlaybackPosition: () => playbackPos,
          usePlaybackFlag: (fn: () => boolean) => fn(),
        };
      }
      if (id === "@/lib/player/playback-end") {
        return {
          isTruncatedEnd: (snap: { durationSec: number }, pos: number) =>
            snap.durationSec > 120 && pos > 0 && pos < snap.durationSec - 120,
        };
      }
      if (id === "@/lib/player/local-url") return { isLocalUrl: () => false };
      if (id === "@/lib/player/stream-probe") {
        return {
          probeStreamStatus: async () => ({ reason: "ready", status: 200, host: "127.0.0.1" }),
        };
      }
      if (id === "@/lib/picker-cache") return { clearOnePickerCache() {} };
      if (id === "@/lib/playback-history") return { clearMatchingPlayback() {} };
      if (id === "@/lib/streams/resolve") return { resolveViaDebrids: async () => ({ ok: false }) };
      if (id === "@/lib/stream-proxy") {
        return {
          registerStreamProxy: async () => {
            throw new Error("no proxy in unit test");
          },
        };
      }
      if (id === "@/lib/stremio-server") {
        return { buildTranscodedUrl: (u: string) => u, probeStremioServer: async () => false };
      }
      if (id === "../player-utils") {
        return {
          BLACK_SCREEN_GRACE_MS: 6000,
          MAX_AUTORETRY_ATTEMPTS: 5,
          NEVER_STARTED_CEILING_MS: 45000,
          ROOM_STALL_MS: 9000,
          SLOW_LOAD_MS: 50000,
          STUCK_AUTORETRY_MS: 18000,
        };
      }
      if (id === "@/lib/torrent/engine-stats") return { GENUINE_FAILURE_WINDOW_MS: 15000 };
      return {};
    },
    mod,
    mod.exports,
    {
      setTimeout: () => 1,
      clearTimeout() {},
      setInterval: () => 1,
      clearInterval() {},
    },
  );

  const loads: Array<{ url: string; startAtSec?: number; preserveSubtitles?: boolean }> = [];
  const reloadCallbacks: boolean[] = [];
  let lastSeekTarget: { sec: number; at: number } | null = { sec: 230.16, at: Date.now() };
  const bridgeRef = {
    current: {
      load: async (next: { url: string; startAtSec?: number; preserveSubtitles?: boolean }) => {
        loads.push(next);
      },
      getLastSeekTarget: () => lastSeekTarget,
    },
  };
  const selfFrameReadyRef = { current: false };
  const src = {
    url: "http://127.0.0.1:11470/play/tt39602215",
    meta: { id: "tt39602215", type: "movie", name: "The Samurai and the Prisoner" },
    autoFired: true,
    subtitles: [],
    notWebReady: false,
  };

  const renderWith = (snap: Record<string, unknown>) => {
    if (typeof snap.positionSec === "number") playbackPos = snap.positionSec;
    return hooks.render(() =>
      mod.exports.useAutoRetry({
        bridgeRef,
        src,
        snap,
        stremioServerTranscode: false,
        instantPlay: false,
        inRoom: true,
        debrids: [],
        selfFrameReadyRef,
        openPicker: () => {},
        onSameUrlReload: (hadExternalSubs: boolean) => reloadCallbacks.push(hadExternalSubs),
        engineFailure: false,
        isP2pEngine: false,
        engineStats: null,
      }),
    );
  };

  // 1. Healthy playback with an external subtitle track loaded.
  renderWith({
    status: "playing",
    positionSec: 12.0,
    durationSec: 6996.0,
    videoWidth: 1920,
    videoHeight: 1080,
    firstFrameReady: true,
    errorCode: null,
    subtitleTracks: [{ id: 1, title: "Chinese", external: true }],
  });

  // 2. Premature EOF #1 right after a seek to 230.16s: must reload at 230.16s with preserveSubtitles: true.
  renderWith({
    status: "ended",
    positionSec: 2.6,
    durationSec: 6996.0,
    videoWidth: 1920,
    videoHeight: 1080,
    firstFrameReady: true,
    errorCode: null,
    subtitleTracks: [{ id: 1, title: "Chinese", external: true }],
  });
  assert.equal(loads.length, 1);
  assert.equal(loads[0]?.startAtSec, 230.16);
  assert.equal(loads[0]?.preserveSubtitles, true);
  assert.deepEqual(reloadCallbacks, [true]);

  // 3. Reload #1 resumes, then premature EOF #2 & #3 happen within 60s.
  lastSeekTarget = null;
  for (const pos of [240.0, 250.0]) {
    renderWith({
      status: "playing",
      positionSec: pos,
      durationSec: 6996.0,
      videoWidth: 1920,
      videoHeight: 1080,
      firstFrameReady: true,
      errorCode: null,
      subtitleTracks: [],
    });
    renderWith({
      status: "ended",
      positionSec: pos,
      durationSec: 6996.0,
      videoWidth: 1920,
      videoHeight: 1080,
      firstFrameReady: true,
      errorCode: null,
      subtitleTracks: [],
    });
  }
  assert.equal(loads.length, 3, "should allow up to 3 premature-EOF reloads in 60s");

  // 4. Reload #3 resumes, then premature EOF #4 exhausts the budget -> surfaces midPlayback sourceError.
  renderWith({
    status: "playing",
    positionSec: 260.0,
    durationSec: 6996.0,
    videoWidth: 1920,
    videoHeight: 1080,
    firstFrameReady: true,
    errorCode: null,
    subtitleTracks: [],
  });
  renderWith({
    status: "ended",
    positionSec: 260.0,
    durationSec: 6996.0,
    videoWidth: 1920,
    videoHeight: 1080,
    firstFrameReady: true,
    errorCode: null,
    subtitleTracks: [],
  });
  const state = renderWith({
    status: "ended",
    positionSec: 260.0,
    durationSec: 6996.0,
    videoWidth: 1920,
    videoHeight: 1080,
    firstFrameReady: true,
    errorCode: null,
    subtitleTracks: [],
  });
  assert.equal(loads.length, 3, "must not reload a 4th time within 60s");
  assert.ok(state.sourceError != null, "exhausted premature-EOF budget must surface SourceError");
  assert.equal(state.sourceError.midPlayback, true);

  hooks.unmount();
});

test("PreparedSubtitleCleanupRegistry.promoteBefore keeps cleanups across promoted loads and clears on non-promoted loads", () => {
  const reg = new PreparedSubtitleCleanupRegistry();
  let cleanedA = 0;
  let cleanedB = 0;
  reg.register(() => {
    cleanedA += 1;
  }, 1);
  reg.promoteBefore(2);
  reg.clearBefore(2);
  assert.equal(cleanedA, 0, "promoted cleanup must survive clearBefore(2)");

  reg.register(() => {
    cleanedB += 1;
  }, 2);
  reg.clearBefore(3);
  assert.equal(cleanedA, 1, "promoted cleanup must be cleaned on a later non-promoted load");
  assert.equal(cleanedB, 1);
});

test("mpv preserveSubtitles restores external subs, embedded primary before secondary, subtitles-OFF, aid, back-to-back reloads, and getLastSeekTarget", async () => {
  const h = mpvBridgeHarness();
  try {
    await h.bridge.load({ url: "http://example.test/movie.mkv", startAtSec: 0 });
    h.emitEvent({ event: "file-loaded" });
    h.emitEvent({ event: "playback-restart" });

    // Record seek target and verify getLastSeekTarget clears once time-pos settles within 2s
    h.bridge.seek(230.16);
    assert.equal(h.bridge.getLastSeekTarget?.()?.sec, 230.16);
    h.emitEvent({ event: "property-change", name: "time-pos", data: 229.5 });
    assert.equal(h.bridge.getLastSeekTarget?.(), null);

    // Populate embedded primary sub + external secondary sub + audio track 2 + sub-delay
    h.emitEvent({
      event: "property-change",
      name: "track-list",
      data: [
        { id: 1, type: "audio", lang: "jpn", selected: true },
        { id: 2, type: "audio", lang: "eng", selected: false },
        { id: 1, type: "sub", lang: "eng", title: "Embedded EN", selected: true, external: false },
        {
          id: 2,
          type: "sub",
          lang: "chi",
          title: "External ZH",
          selected: true,
          "main-selection": 1,
          external: true,
          "external-filename": "/tmp/zh.srt",
        },
      ],
    });
    h.emitEvent({ event: "property-change", name: "sub-delay", data: 1.25 });
    // User switches to audio track 2 right before premature EOF
    h.bridge.setAudioTrack("2");

    // Reload #1 with preserveSubtitles: true
    h.commands.length = 0;
    await h.bridge.load({
      url: "http://example.test/movie.mkv",
      startAtSec: 230.16,
      preserveSubtitles: true,
    });
    // Back-to-back Reload #2 BEFORE track-list arrives must carry forward the snapshot
    await h.bridge.load({
      url: "http://example.test/movie.mkv",
      startAtSec: 230.16,
      preserveSubtitles: true,
    });
    h.commands.length = 0;
    h.emitEvent({ event: "file-loaded" });
    await flushBridge();

    const subAdds = h.commands.filter((i) => i.command === "mpv_sub_add");
    assert.equal(subAdds.length, 1, "must re-attach preserved external subtitle");
    assert.equal(subAdds[0]?.args.url, "/tmp/zh.srt");

    const propSets = h.commands
      .filter((i) => i.command === "mpv_set_property")
      .map((i) => ({ name: i.args.name, value: i.args.value }));
    const sidIdx = propSets.findIndex((p) => p.name === "sid" && p.value === 1);
    assert.ok(sidIdx >= 0, "must restore embedded primary sid=1");
    assert.ok(
      propSets.some((p) => p.name === "sub-delay" && p.value === 1.25),
      "must restore sub-delay",
    );
    assert.ok(
      propSets.some((p) => p.name === "aid" && p.value === 2),
      "must restore switched audio track aid=2",
    );

    // Now test subtitles OFF with external track loaded: reload must set sid="no"
    h.emitEvent({
      event: "property-change",
      name: "track-list",
      data: [
        {
          id: 2,
          type: "sub",
          lang: "chi",
          title: "External ZH",
          selected: false,
          external: true,
          "external-filename": "/tmp/zh.srt",
        },
      ],
    });
    await h.bridge.load({
      url: "http://example.test/movie.mkv",
      startAtSec: 240,
      preserveSubtitles: true,
    });
    h.commands.length = 0;
    h.emitEvent({ event: "file-loaded" });
    await flushBridge();
    assert.ok(
      h.commands.some(
        (i) => i.command === "mpv_set_property" && i.args.name === "sid" && i.args.value === "no",
      ),
      "must keep subtitles OFF (sid='no') after reload when user had subtitles disabled",
    );
  } finally {
    h.bridge.destroy();
  }
});

test("useAutoRetry immediately surfaces midPlayback sourceError when mid-playback reload dies before first frame (durationSec=0) and retryCurrentSource preserves subtitles", async () => {
  const source = readFileSync(
    new URL("../src/views/player/hooks/use-auto-retry.ts", import.meta.url),
    "utf8",
  );
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;

  const hooks = createHookRunner();
  let playbackPos = 100.0;
  const mod = { exports: {} as { useAutoRetry: (args: any) => any } };
  new Function("require", "module", "exports", "window", compiled)(
    (id: string) => {
      if (id === "react") return hooks.reactMock;
      if (id === "@/lib/player/playback-clock") {
        return {
          getPlaybackBuffered: () => 0,
          getPlaybackPosition: () => playbackPos,
          usePlaybackFlag: (fn: () => boolean) => fn(),
        };
      }
      if (id === "@/lib/player/playback-end") {
        return {
          isTruncatedEnd: (snap: { durationSec: number }, pos: number) =>
            snap.durationSec > 120 && pos > 0 && pos < snap.durationSec - 120,
        };
      }
      if (id === "@/lib/player/local-url") return { isLocalUrl: () => false };
      if (id === "@/lib/player/stream-probe") {
        return {
          probeStreamStatus: async () => ({ reason: "ready", status: 200, host: "127.0.0.1" }),
        };
      }
      if (id === "@/lib/picker-cache") return { clearOnePickerCache() {} };
      if (id === "@/lib/playback-history") return { clearMatchingPlayback() {} };
      if (id === "@/lib/streams/resolve") return { resolveViaDebrids: async () => ({ ok: false }) };
      if (id === "@/lib/stream-proxy") {
        return {
          registerStreamProxy: async () => {
            throw new Error("no proxy");
          },
        };
      }
      if (id === "@/lib/stremio-server") {
        return { buildTranscodedUrl: (u: string) => u, probeStremioServer: async () => false };
      }
      if (id === "../player-utils") {
        return {
          BLACK_SCREEN_GRACE_MS: 6000,
          MAX_AUTORETRY_ATTEMPTS: 5,
          NEVER_STARTED_CEILING_MS: 45000,
          ROOM_STALL_MS: 9000,
          SLOW_LOAD_MS: 50000,
          STUCK_AUTORETRY_MS: 18000,
        };
      }
      if (id === "@/lib/torrent/engine-stats") return { GENUINE_FAILURE_WINDOW_MS: 15000 };
      return {};
    },
    mod,
    mod.exports,
    {
      setTimeout: () => 1,
      clearTimeout() {},
      setInterval: () => 1,
      clearInterval() {},
    },
  );

  const loads: Array<{ url: string; startAtSec?: number; preserveSubtitles?: boolean }> = [];
  const bridgeRef = {
    current: {
      load: async (next: { url: string; startAtSec?: number; preserveSubtitles?: boolean }) => {
        loads.push(next);
      },
      getLastSeekTarget: () => ({ sec: 230.16, at: Date.now() }),
    },
  };
  const selfFrameReadyRef = { current: false };
  const src = {
    url: "http://127.0.0.1:11470/play/tt39602215",
    meta: { id: "tt39602215", type: "movie", name: "The Samurai and the Prisoner" },
    autoFired: true,
    subtitles: [],
    notWebReady: false,
  };

  const renderWith = (snap: Record<string, unknown>) => {
    if (typeof snap.positionSec === "number") playbackPos = snap.positionSec;
    return hooks.render(() =>
      mod.exports.useAutoRetry({
        bridgeRef,
        src,
        snap,
        stremioServerTranscode: false,
        instantPlay: false,
        inRoom: false,
        debrids: [],
        selfFrameReadyRef,
        openPicker: () => {},
        engineFailure: false,
        isP2pEngine: false,
        engineStats: null,
      }),
    );
  };

  // 1. Healthy playback, then premature EOF #1 triggers reload at 230.16s
  renderWith({
    status: "playing",
    positionSec: 100,
    durationSec: 6996,
    videoWidth: 1920,
    videoHeight: 1080,
    firstFrameReady: true,
    errorCode: null,
    subtitleTracks: [],
  });
  renderWith({
    status: "ended",
    positionSec: 100,
    durationSec: 6996,
    videoWidth: 1920,
    videoHeight: 1080,
    firstFrameReady: true,
    errorCode: null,
    subtitleTracks: [],
  });
  assert.equal(loads.length, 1);
  assert.equal(loads[0]?.startAtSec, 230.16);

  // 2. Reload transitions to loading (durationSec=0) and immediately dies with status="ended" before first frame
  renderWith({
    status: "loading",
    positionSec: 0,
    durationSec: 0,
    videoWidth: 0,
    videoHeight: 0,
    firstFrameReady: false,
    errorCode: null,
    subtitleTracks: [],
  });
  renderWith({
    status: "ended",
    positionSec: 0,
    durationSec: 0,
    videoWidth: 0,
    videoHeight: 0,
    firstFrameReady: false,
    errorCode: null,
    subtitleTracks: [],
  });
  const state = renderWith({
    status: "ended",
    positionSec: 0,
    durationSec: 0,
    videoWidth: 0,
    videoHeight: 0,
    firstFrameReady: false,
    errorCode: null,
    subtitleTracks: [],
  });
  assert.ok(
    state.sourceError != null,
    "dead mid-playback reload must immediately surface SourceError",
  );
  assert.equal(state.sourceError.midPlayback, true);

  // 3. Clicking Retry preserves subtitles and resumes at the mid-seek target 230.16s
  state.retryCurrentSource();
  assert.equal(loads.length, 2);
  assert.equal(loads[1]?.preserveSubtitles, true);
  assert.equal(loads[1]?.startAtSec, 230.16);

  // 4. If that Retry also dies before first frame (durationSec=0, truncatedReloadTimesRef cleared),
  //    it must still immediately surface midPlayback SourceError instead of stranding the player.
  renderWith({
    status: "loading",
    positionSec: 0,
    durationSec: 0,
    videoWidth: 0,
    videoHeight: 0,
    firstFrameReady: false,
    errorCode: null,
    subtitleTracks: [],
  });
  renderWith({
    status: "ended",
    positionSec: 0,
    durationSec: 0,
    videoWidth: 0,
    videoHeight: 0,
    firstFrameReady: false,
    errorCode: null,
    subtitleTracks: [],
  });
  const afterDeadRetry = renderWith({
    status: "ended",
    positionSec: 0,
    durationSec: 0,
    videoWidth: 0,
    videoHeight: 0,
    firstFrameReady: false,
    errorCode: null,
    subtitleTracks: [],
  });
  assert.ok(
    afterDeadRetry.sourceError != null,
    "dead Retry before first frame must surface SourceError even after budget reset",
  );
  assert.equal(afterDeadRetry.sourceError.midPlayback, true);

  hooks.unmount();
});

test("mpv preserves lastReloadSnapshot across embedded-only track-list and claims manual selection synchronously for restored and manually-off subtitles", async () => {
  const h = mpvBridgeHarness();
  try {
    await h.bridge.load({ url: "http://example.test/movie.mkv", startAtSec: 0 });
    h.emitEvent({ event: "file-loaded" });
    h.emitEvent({
      event: "property-change",
      name: "track-list",
      data: [
        { id: 1, type: "audio", lang: "jpn", selected: true },
        {
          id: 2,
          type: "sub",
          lang: "chi",
          title: "External ZH",
          selected: true,
          external: true,
          "external-filename": "/tmp/zh.srt",
        },
      ],
    });

    // Reload #1 starts; mpv emits an embedded-only track-list BEFORE file-loaded / mpv_sub_add finishes
    await h.bridge.load({
      url: "http://example.test/movie.mkv",
      startAtSec: 120,
      preserveSubtitles: true,
    });
    h.emitEvent({
      event: "property-change",
      name: "track-list",
      data: [{ id: 1, type: "audio", lang: "jpn", selected: true }],
    });

    // Reload #2 immediately triggers before external sub attached — must STILL preserve /tmp/zh.srt
    await h.bridge.load({
      url: "http://example.test/movie.mkv",
      startAtSec: 120,
      preserveSubtitles: true,
    });
    h.commands.length = 0;
    h.emitEvent({ event: "file-loaded" });
    // Synchronously right after file-loaded (before flushBridge), canAutoSelectSubtitle must already be false
    assert.equal(
      h.bridge.canAutoSelectSubtitle?.(),
      false,
      "restoreReloadSubtitles must claim manual selection synchronously before mpv_sub_add resolves",
    );
    await flushBridge();
    assert.ok(
      h.commands.some((c) => c.command === "mpv_sub_add" && c.args.url === "/tmp/zh.srt"),
      "external subtitle must survive embedded-only track-list between rapid reloads",
    );

    // Manually turn subtitles OFF, then reload: must claim manual selection so autoload cannot turn them back ON
    h.bridge.setSubtitleTrack(null, "manual");
    await flushBridge();
    await h.bridge.load({
      url: "http://example.test/movie.mkv",
      startAtSec: 130,
      preserveSubtitles: true,
    });
    h.emitEvent({ event: "file-loaded" });
    assert.equal(
      h.bridge.canAutoSelectSubtitle?.(),
      false,
      "manually-off subtitle state must claim manual selection synchronously on reload",
    );
  } finally {
    h.bridge.destroy();
  }
});
