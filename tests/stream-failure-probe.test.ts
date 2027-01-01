import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import { emptySnapshot } from "../src/lib/player/bridge.ts";

function deferred<T = any>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function probeHarness(
  opts: { isLocalUrl?: (url: string) => boolean; initialPosition?: number } = {},
) {
  const effects: Array<{ deps?: unknown[]; cleanup?: () => void }> = [];
  const refs: Array<{ current: any }> = [];
  const states: any[] = [];
  const memos: any[] = [];
  let ri = 0;
  let si = 0;
  let mi = 0;
  let ei = 0;
  let position = opts.initialPosition ?? 0;
  let timer = 0;
  const timers = new Map<number, { id: number; cb: () => void; ms: number; cleared: boolean }>();
  let pending: Array<{ i: number; deps?: unknown[]; run: () => any }> = [];
  const same = (a?: unknown[], b?: unknown[]) =>
    !!a && !!b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));

  const react = {
    useRef: (value: any) => refs[ri++] ?? (refs[ri - 1] = { current: value }),
    useState: (value: any) => {
      const i = si++;
      if (!(i in states)) states[i] = value;
      return [
        states[i],
        (next: any) => {
          states[i] = typeof next === "function" ? next(states[i]) : next;
        },
      ];
    },
    useCallback: (fn: any, deps: unknown[]) => {
      const i = mi++;
      if (!memos[i] || !same(memos[i].deps, deps)) memos[i] = { deps, fn };
      return memos[i].fn;
    },
    useEffect: (run: () => any, deps?: unknown[]) => {
      const i = ei++;
      if (!effects[i] || !same(effects[i].deps, deps)) pending.push({ i, deps, run });
    },
  };

  const bridge = {
    loads: [] as any[],
    destroyed: 0,
    load(src: any) {
      this.loads.push(src);
      return Promise.resolve();
    },
    destroy() {
      this.destroyed++;
    },
  };
  const bridgeRef = { current: bridge as typeof bridge | null };
  const streamProbes: Array<{ args: any[]; job: ReturnType<typeof deferred> }> = [];
  const pickers: any[][] = [];

  const dependencies = {
    getPlaybackPosition: () => position,
    getPlaybackBuffered: () => 0,
    usePlaybackFlag: (read: () => boolean) => read(),
    isLocalUrl: opts.isLocalUrl ?? (() => false),
    isTruncatedEnd: () => false,
    clearOnePickerCache() {},
    registerStreamProxy: () => Promise.resolve({ sessionId: "s", url: "https://proxy.test/s" }),
    resolveViaDebrids: () => Promise.resolve({ ok: false }),
    probeStremioServer: () => Promise.resolve(false),
    buildTranscodedUrl: (url: string) => `transcode:${url}`,
    probeStreamStatus: (...args: any[]) => {
      const job = deferred();
      streamProbes.push({ args, job });
      return job.promise;
    },
    BLACK_SCREEN_GRACE_MS: 15000,
    MAX_AUTORETRY_ATTEMPTS: 4,
    NEVER_STARTED_CEILING_MS: 45000,
    ROOM_STALL_MS: 15000,
    SLOW_LOAD_MS: 10000,
    STUCK_AUTORETRY_MS: 20000,
    GENUINE_FAILURE_WINDOW_MS: 30000,
  };

  const source = readFileSync(
    new URL("../src/views/player/hooks/use-auto-retry.ts", import.meta.url),
    "utf8",
  );
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;

  const module: any = {};
  new Function("require", "exports", "window", "console", compiled)(
    (id: string) => (id === "react" ? react : dependencies),
    module,
    {
      setTimeout: (cb: () => void, ms = 0) => {
        const id = ++timer;
        timers.set(id, { id, cb, ms, cleared: false });
        return id;
      },
      clearTimeout: (id: number) => {
        const entry = timers.get(id);
        if (entry) entry.cleared = true;
      },
      setInterval: () => ++timer,
      clearInterval() {},
    },
    { warn() {} },
  );

  let params: any = {
    src: {
      url: "http://127.0.0.1:7000/play/abc123",
      meta: { id: "tt0369179", type: "series" },
      subtitles: [],
      autoFired: false,
      headers: { "X-Test": "1" },
    },
    snap: { ...emptySnapshot, status: "loading" },
    bridgeRef,
    stremioServerTranscode: false,
    instantPlay: false,
    inRoom: false,
    debrids: [],
    selfFrameReadyRef: { current: false },
    openPicker: (...args: any[]) => pickers.push(args),
    engineFailure: false,
    isP2pEngine: false,
    engineStats: null,
  };

  let result: any;
  const render = (patch: any = {}) => {
    params = { ...params, ...patch };
    ri = si = mi = ei = 0;
    pending = [];
    result = module.useAutoRetry(params);
    for (const e of pending) effects[e.i]?.cleanup?.();
    for (const e of pending) effects[e.i] = { deps: e.deps, cleanup: e.run() };
    return result;
  };

  const fail = () => render({ snap: { ...emptySnapshot, status: "error", errorCode: "decode" } });
  const cycle = () => {
    render({ snap: { ...emptySnapshot, status: "loading" } });
    return fail();
  };

  const firePendingTimers = (maxMs: number) => {
    let fired = 0;
    for (const entry of Array.from(timers.values())) {
      if (entry.cleared || entry.ms > maxMs) continue;
      entry.cleared = true;
      entry.cb();
      fired++;
    }
    return fired;
  };

  render();
  return {
    render,
    fail,
    cycle,
    firePendingTimers,
    bridge,
    streamProbes,
    pickers,
    setPosition: (sec: number) => {
      position = sec;
    },
    next: (url = "http://127.0.0.1:7000/play/other") =>
      render({
        src: { ...params.src, url, meta: { id: "tt0369179", type: "series" } },
        snap: { ...emptySnapshot, status: "loading" },
      }),
    unmount: () => {
      for (const effect of effects) effect.cleanup?.();
    },
  };
}

async function settle() {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

test("1. manual source failure fast-path probes stream and enters archive_restoring countdown without blind reload", async () => {
  const h = probeHarness();
  // First decode error triggers fast-path probe before blind sameUrlRetried reload.
  h.fail();
  assert.equal(h.bridge.loads.length, 0);
  assert.equal(h.streamProbes.length, 1);
  assert.equal(h.streamProbes[0].args[0], "http://127.0.0.1:7000/play/abc123");

  h.streamProbes[0].job.resolve({
    status: 503,
    host: "dl-a10b-0862.mypikpak.net",
    viaHost: "127.0.0.1:7000",
    reason: "archive_restoring",
    retryAfterSec: 15,
    detail: "Archive · Restoring",
  });
  await settle();
  const res = h.render();

  assert.equal(h.bridge.loads.length, 0, "must skip wasted same-URL reload for archive_restoring");
  assert.equal(res.sourceError?.reason, "archive_restoring");
  assert.equal(res.sourceError?.status, 503);
  assert.equal(res.sourceError?.host, "dl-a10b-0862.mypikpak.net");
  assert.equal(res.sourceError?.viaHost, "127.0.0.1:7000");
  assert.equal(res.sourceError?.probing, false);
  assert.equal(res.sourceError?.autoRetryInSec, 15);
  assert.equal(res.sourceError?.autoRetryAttempt, 0);
});

test("1b. non-archive fast-path probe falls through to same-URL reload", async () => {
  const h = probeHarness();
  h.fail();
  assert.equal(h.bridge.loads.length, 0);
  assert.equal(h.streamProbes.length, 1);

  h.streamProbes[0].job.resolve({
    status: 206,
    host: "cdn.example.com",
    viaHost: "127.0.0.1:7000",
    reason: "truncated",
    retryAfterSec: null,
    detail: null,
  });
  await settle();
  h.render();

  assert.equal(h.bridge.loads.length, 1, "non-archive failure must still retry same URL once");
});

test("1c. archive_needs_activation surfaces immediately with no auto-retry countdown", async () => {
  const h = probeHarness();
  h.fail();
  assert.equal(h.streamProbes.length, 1);

  h.streamProbes[0].job.resolve({
    status: 503,
    host: "dl-a10b-0862.mypikpak.net",
    viaHost: "127.0.0.1:7000",
    reason: "archive_needs_activation",
    retryAfterSec: null,
    detail: "Add a secondary PikPak mount in OpenList.",
  });
  await settle();
  const res = h.render();

  assert.equal(h.bridge.loads.length, 0);
  assert.equal(res.sourceError?.reason, "archive_needs_activation");
  assert.equal(res.sourceError?.autoRetryInSec, null);
  assert.equal(res.sourceError?.detail, "Add a secondary PikPak mount in OpenList.");
});

test("2. archive_restoring countdown polls in background and auto-reloads when file becomes ready", async () => {
  const h = probeHarness();
  h.fail();
  h.streamProbes[0].job.resolve({
    status: 206,
    host: "dl-a10b-0862.mypikpak.net",
    viaHost: "127.0.0.1:7000",
    reason: "archive_restoring",
    retryAfterSec: 10,
    detail: "Archive · Restoring",
  });
  await settle();
  let res = h.render();
  assert.equal(res.sourceError?.autoRetryInSec, 10);

  for (let sec = 10; sec > 0; sec--) {
    h.firePendingTimers(1000);
    res = h.render();
    assert.equal(res.sourceError?.autoRetryInSec, sec - 1);
  }

  // At 0s, background probe runs.
  assert.equal(h.streamProbes.length, 2);
  h.streamProbes[1].job.resolve({
    status: 206,
    host: "dl-a10b-0862.mypikpak.net",
    viaHost: "127.0.0.1:7000",
    reason: "ready",
    retryAfterSec: null,
    detail: null,
  });
  await settle();
  res = h.render();

  assert.equal(res.sourceError, null);
  assert.equal(h.bridge.loads.length, 1);
  assert.equal(h.bridge.loads[0].url, "http://127.0.0.1:7000/play/abc123");
});

test("3. archive_restoring stops auto-polling after ARCHIVE_MAX_AUTO_RETRIES (20) attempts", async () => {
  const h = probeHarness();
  h.fail();
  h.streamProbes[0].job.resolve({
    status: 206,
    host: "dl-a10b-0862.mypikpak.net",
    viaHost: "127.0.0.1:7000",
    reason: "archive_restoring",
    retryAfterSec: 10,
    detail: "Archive · Restoring",
  });
  await settle();
  let res = h.render();

  for (let attempt = 1; attempt <= 20; attempt++) {
    for (let sec = res.sourceError.autoRetryInSec; sec > 0; sec--) {
      h.firePendingTimers(1000);
      res = h.render();
    }
    const probeIdx = h.streamProbes.length - 1;
    h.streamProbes[probeIdx].job.resolve({
      status: 206,
      host: "dl-a10b-0862.mypikpak.net",
      viaHost: "127.0.0.1:7000",
      reason: "archive_restoring",
      retryAfterSec: 10,
      detail: "Archive · Restoring",
    });
    await settle();
    res = h.render();
    assert.equal(res.sourceError?.autoRetryAttempt, attempt);
  }

  assert.equal(res.sourceError?.autoRetryInSec, null);
  assert.equal(h.streamProbes.length, 21);
});

test("4. switching url or clearing sourceError discards in-flight probe results", async () => {
  const h = probeHarness();
  h.fail();
  h.streamProbes[0].job.resolve(null);
  await settle();
  h.cycle();
  assert.equal(h.streamProbes.length, 2);

  h.render().clearSourceError();
  let res = h.render();
  assert.equal(res.sourceError, null);

  h.streamProbes[1].job.resolve({
    status: 206,
    host: "dl-a10b-0862.mypikpak.net",
    viaHost: "127.0.0.1:7000",
    reason: "archive_restoring",
    retryAfterSec: null,
    detail: "Archive · Restoring",
  });
  await settle();
  res = h.render();
  assert.equal(res.sourceError, null, "cleared error must stay cleared after stale probe");

  // Also test switching source while fast-path probe is in flight.
  const h2 = probeHarness();
  h2.fail();
  assert.equal(h2.streamProbes.length, 1);
  h2.next("http://127.0.0.1:7000/play/new_hash");
  h2.streamProbes[0].job.resolve({
    status: 504,
    host: "127.0.0.1:7000",
    viaHost: null,
    reason: "http_error",
    retryAfterSec: null,
    detail: "Timed out",
  });
  await settle();
  res = h2.render();
  assert.equal(res.sourceError, null, "stale probe from old URL must be ignored");
});

test("5. initial failure probe returning ready updates status/host without looping", async () => {
  const h = probeHarness();
  h.fail();
  h.streamProbes[0].job.resolve(null);
  await settle();
  h.cycle();
  const loadsBefore = h.bridge.loads.length;

  h.streamProbes[1].job.resolve({
    status: 206,
    host: "cdn.example.com",
    viaHost: "127.0.0.1:7000",
    reason: "ready",
    retryAfterSec: null,
    detail: null,
  });
  await settle();
  const res = h.render();

  assert.equal(res.sourceError?.status, 206);
  assert.equal(res.sourceError?.host, "cdn.example.com");
  assert.equal(res.sourceError?.viaHost, "127.0.0.1:7000");
  assert.equal(res.sourceError?.probing, false);
  assert.equal(h.bridge.loads.length, loadsBefore, "must not auto-reload in a loop");
});

test("6. http_error probe surfaces real status, host, and sanitized detail", async () => {
  const h = probeHarness();
  h.fail();
  h.streamProbes[0].job.resolve(null);
  await settle();
  h.cycle();

  h.streamProbes[1].job.resolve({
    status: 504,
    host: "127.0.0.1:7000",
    viaHost: null,
    reason: "http_error",
    retryAfterSec: null,
    detail: "Offline download timed out. Please retry in a few moments.",
  });
  await settle();
  const res = h.render();

  assert.equal(res.sourceError?.reason, "http_error");
  assert.equal(res.sourceError?.status, 504);
  assert.equal(res.sourceError?.host, "127.0.0.1:7000");
  assert.equal(
    res.sourceError?.detail,
    "Offline download timed out. Please retry in a few moments.",
  );
  assert.equal(res.sourceError?.probing, false);
});

test("7. retryCurrentSource pre-probes HTTP VOD stream and reloads clean URL with resume position", async () => {
  const refreshed: any[] = [];
  const h = probeHarness({ initialPosition: 42.5 });
  h.render({
    snap: { ...emptySnapshot, status: "playing", firstFrameReady: true, durationSec: 1200 },
    onStreamRefreshed: (info: any) => refreshed.push(info),
  });

  const promise = h.render().retryCurrentSource();
  assert.equal(h.streamProbes.length, 1);
  assert.equal(h.streamProbes[0].args[0], "http://127.0.0.1:7000/play/abc123");
  assert.deepEqual(h.streamProbes[0].args[1], { "X-Test": "1" });
  assert.equal(h.bridge.loads.length, 0, "must wait for pre-probe before reloading mpv");
  assert.equal(h.render().refreshingStream, true);

  h.streamProbes[0].job.resolve({
    status: 206,
    host: "dl-a10b-1558.mypikpak.net",
    viaHost: "127.0.0.1:7000",
    reason: "ready",
    retryAfterSec: null,
    detail: null,
  });
  const ok = await promise;
  assert.equal(ok, true);
  assert.equal(h.bridge.loads.length, 1);
  assert.equal(h.bridge.loads[0].url, "http://127.0.0.1:7000/play/abc123");
  assert.equal(h.bridge.loads[0].startAtSec, 42.5);
  assert.equal(h.bridge.loads[0].preserveSubtitles, true);
  assert.equal(h.render().refreshingStream, false);
  assert.deepEqual(refreshed, [
    {
      url: "http://127.0.0.1:7000/play/abc123",
      host: "dl-a10b-1558.mypikpak.net",
      viaHost: "127.0.0.1:7000",
    },
  ]);
});

test("8. retryCurrentSource surfaces archive_restoring without reloading mpv", async () => {
  const h = probeHarness({ initialPosition: 10 });
  h.render({
    snap: { ...emptySnapshot, status: "playing", firstFrameReady: true, durationSec: 1200 },
  });

  const promise = h.render().retryCurrentSource();
  assert.equal(h.streamProbes.length, 1);

  h.streamProbes[0].job.resolve({
    status: 503,
    host: "dl-a10b-1533.mypikpak.net",
    viaHost: "127.0.0.1:7000",
    reason: "archive_restoring",
    retryAfterSec: 15,
    detail: "Archive · Restoring",
  });
  const ok = await promise;
  assert.equal(ok, false);
  assert.equal(h.bridge.loads.length, 0);
  const res = h.render();
  assert.equal(res.refreshingStream, false);
  assert.equal(res.sourceError?.reason, "archive_restoring");
  assert.equal(res.sourceError?.autoRetryInSec, 15);
  assert.equal(res.sourceError?.host, "dl-a10b-1533.mypikpak.net");
});

test("9. retryCurrentSource skips pre-probe for local files, live channels, P2P, and skipPreProbe", async () => {
  const hLocal = probeHarness({ isLocalUrl: () => true });
  assert.equal(await hLocal.render().retryCurrentSource(), true);
  assert.equal(hLocal.streamProbes.length, 0);
  assert.equal(hLocal.bridge.loads.length, 1);

  const hLive = probeHarness();
  hLive.render({
    src: { url: "http://127.0.0.1:7000/live/1", meta: { id: "iptv:1", type: "tv" }, subtitles: [] },
  });
  assert.equal(await hLive.render().retryCurrentSource(), true);
  assert.equal(hLive.streamProbes.length, 0);
  assert.equal(hLive.bridge.loads.length, 1);

  const hP2p = probeHarness();
  hP2p.render({ isP2pEngine: true });
  assert.equal(await hP2p.render().retryCurrentSource(), true);
  assert.equal(hP2p.streamProbes.length, 0);
  assert.equal(hP2p.bridge.loads.length, 1);

  const hSkip = probeHarness();
  assert.equal(await hSkip.render().retryCurrentSource({ skipPreProbe: true }), true);
  assert.equal(hSkip.streamProbes.length, 0);
  assert.equal(hSkip.bridge.loads.length, 1);
});

test("10. overlapping retryCurrentSource calls supersede stale probe", async () => {
  const h = probeHarness();
  const first = h.render().retryCurrentSource();
  const second = h.render().retryCurrentSource();
  assert.equal(h.streamProbes.length, 2);

  h.streamProbes[0].job.resolve({
    status: 206,
    host: "stale.mypikpak.net",
    viaHost: "127.0.0.1:7000",
    reason: "ready",
    retryAfterSec: null,
    detail: null,
  });
  assert.equal(await first, false);
  assert.equal(h.bridge.loads.length, 0, "stale refresh must not reload mpv");
  assert.equal(h.render().refreshingStream, true, "newer refresh still owns refreshingStream");

  h.streamProbes[1].job.resolve({
    status: 206,
    host: "fresh.mypikpak.net",
    viaHost: "127.0.0.1:7000",
    reason: "ready",
    retryAfterSec: null,
    detail: null,
  });
  assert.equal(await second, true);
  assert.equal(h.bridge.loads.length, 1);
  assert.equal(h.render().refreshingStream, false);
});

test("11. retryCurrentSource supports overridden url and headers after in-place switch", async () => {
  const h = probeHarness();
  const promise = h.render().retryCurrentSource({
    url: "http://127.0.0.1:7000/play/swapped",
  });
  assert.equal(h.streamProbes.length, 1);
  assert.equal(h.streamProbes[0].args[0], "http://127.0.0.1:7000/play/swapped");
  assert.equal(h.streamProbes[0].args[1], undefined);

  h.streamProbes[0].job.resolve({
    status: 206,
    host: "dl-a10b-0861.mypikpak.net",
    viaHost: "127.0.0.1:7000",
    reason: "ready",
    retryAfterSec: null,
    detail: null,
  });
  assert.equal(await promise, true);
  assert.equal(h.bridge.loads.length, 1);
  assert.equal(h.bridge.loads[0].url, "http://127.0.0.1:7000/play/swapped");
  assert.equal(h.bridge.loads[0].headers, undefined);
});
