import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

// Transpile player-utils.ts to read real constants
const utilsSource = readFileSync(new URL("../src/views/player/player-utils.ts", import.meta.url), "utf8");
const utilsCode = ts.transpileModule(utilsSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const utilsExports: any = {};
new Function("require", "exports", utilsCode)(
  () => ({ isLinuxDesktop: () => false, isMacDesktop: () => false, isWindowsDesktop: () => true }),
  utilsExports,
);
const { SYNC_DRIFT_TOLERANCE_S, SYNC_PLAY_LOOKAHEAD_S, SYNC_SEEK_COOLDOWN_MS } = utilsExports;

// Transpile invite.ts
const inviteSource = readFileSync(new URL("../src/lib/together/invite.ts", import.meta.url), "utf8")
  .replace(/import\.meta\.env\?\.DEV/g, "false")
  .replace(/import\.meta/g, "({ env: { DEV: false } })");
const inviteCode = ts.transpileModule(inviteSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const inviteExports: any = {};
new Function("require", "exports", "window", inviteCode)(
  (name: string) => {
    if (name === "./protocol") {
      return { normalizeRoomCode: (c: string) => c.trim().toUpperCase() };
    }
    return { HARBOR_RELAY_BASE: "https://pub.harbor.site" };
  },
  inviteExports,
  undefined,
);
const { isValidRelayUrl } = inviteExports;

// Transpile use-room-sync.ts to get syncExpectedPosition and syncTarget
const syncSource = readFileSync(new URL("../src/views/player/hooks/use-room-sync.ts", import.meta.url), "utf8");
const syncCode = ts.transpileModule(syncSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const syncExports: any = {};
new Function("require", "exports", syncCode)(
  (name: string) => {
    if (name.includes("player-utils")) {
      return utilsExports;
    }
    return {
      getPlaybackPosition: () => 0,
      getPlaybackBuffered: () => 0,
      useRef: () => ({ current: null }),
      useEffect: () => {},
    };
  },
  syncExports,
);
const { syncExpectedPosition, syncTarget } = syncExports;

test("isValidRelayUrl validates secure wss endpoints and rejects unauthorized schemes", () => {
  assert.equal(isValidRelayUrl("wss://pub.harbor.site"), true);
  assert.equal(isValidRelayUrl("wss://together.mydomain.org/r/room"), true);
  assert.equal(isValidRelayUrl("http://evil.com"), false);
  assert.equal(isValidRelayUrl("ftp://evil.com"), false);
  assert.equal(isValidRelayUrl("javascript:alert(1)"), false);
  assert.equal(isValidRelayUrl("not-a-url"), false);
});

test("syncExpectedPosition computes pure projected position without lookahead offset", () => {
  const now = Date.now();
  const state = {
    mediaId: "tt123",
    positionSeconds: 100,
    playing: true,
    updatedAt: now - 1000, // 1 second ago
    updatedBy: "host",
    speed: 1,
  };
  const duration = 2000;
  const expected = syncExpectedPosition(state, duration);
  const target = syncTarget(state, duration);

  // Expected position should be roughly 100 + 1.0s = 101.0s (age = 1s, speed = 1)
  assert.ok(Math.abs(expected - 101.0) < 0.1);

  // Target adds SYNC_PLAY_LOOKAHEAD_S (0.4s) for seek lead time
  assert.ok(Math.abs(target - (expected + SYNC_PLAY_LOOKAHEAD_S)) < 0.05);

  // Drift tolerance is 1.5s (accommodates 200ms RTT + mpv 200ms time-pos update cadence)
  assert.equal(SYNC_DRIFT_TOLERANCE_S, 1.5);
  assert.equal(SYNC_SEEK_COOLDOWN_MS, 3500);

  // A live position within 0.8s lag does not exceed SYNC_DRIFT_TOLERANCE_S
  const livePos = 100.3; // 0.7s behind host
  const drift = Math.abs(livePos - expected);
  assert.ok(drift < SYNC_DRIFT_TOLERANCE_S);
});

test("paused playback does not project age into expected position or target", () => {
  const now = Date.now();
  const state = {
    mediaId: "tt123",
    positionSeconds: 50,
    playing: false,
    updatedAt: now - 5000, // 5 seconds ago
    updatedBy: "host",
  };
  const duration = 2000;
  const expected = syncExpectedPosition(state, duration);
  const target = syncTarget(state, duration);

  assert.equal(expected, 50);
  assert.equal(target, 50);
});

test("Syncplay-style smooth rate catch-up adjusts rate after sustained drift and avoids seeking for small drift", () => {
  let livePos = 101.8; // 1.8s ahead of host (100.0)
  let liveBuffered = 10;
  let incomingCb: ((s: any) => void) | null = null;
  const seekCalls: number[] = [];
  const rateCalls: number[] = [];
  const rateOpts: any[] = [];
  let rateRefInstance: { current: any } | null = null;
  const mockBridge = {
    seek: (p: number) => seekCalls.push(p),
    setRate: (r: number, opts?: any) => {
      rateCalls.push(r);
      rateOpts.push(opts);
      if (rateRefInstance) rateRefInstance.current = r;
    },
    play: async () => {},
    pause: () => {},
  };

  const localExports: any = {};
  const origNow = Date.now;
  let mockNow = 100_000;
  Date.now = () => mockNow;
  try {
    new Function("require", "exports", syncCode)(
      (name: string) => {
        if (name.includes("player-utils")) return utilsExports;
        if (name.includes("playback-clock")) {
          return {
            getPlaybackPosition: () => livePos,
            getPlaybackBuffered: () => liveBuffered,
          };
        }
        return {
          useRef: (init: any) => {
            const ref = { current: init };
            if (init === 1.0 && !rateRefInstance) {
              rateRefInstance = ref;
            }
            return ref;
          },
          useEffect: (fn: any) => fn(),
        };
      },
      localExports,
    );

    const { useRoomSync: hook } = localExports;
    hook({
      inRoom: true,
      isHost: false,
      hasStarted: true,
      setHasStarted: () => {},
      selfFrameReadyRef: { current: true },
      roomSnapshot: { participants: [], started: true },
      clientId: "guest",
      src: { meta: { id: "tt123" } },
      snap: { status: "playing", durationSec: 1000, rate: 1.0, buffering: false, firstFrameReady: true },
      bridgeRef: { current: mockBridge },
      hostSourceRef: { current: null },
      guestPickRef: { current: false },
      publishState: () => {},
      onIncomingState: (cb: any) => {
        incomingCb = cb;
        return () => {};
      },
      onIncomingCommand: () => () => {},
      markReady: () => {},
      suppressOutgoingFor: () => {},
      setForeignNotice: () => {},
      syncSettings: {
        togetherSlowOnDesync: true,
        togetherRewindThresholdSec: 4.0,
        togetherSyncOnPause: false,
      },
    });

    assert.ok(incomingCb, "incomingState callback registered");

    // State 1a: initial ahead drift (+1.8s) must not slow down yet
    incomingCb({
      mediaId: "tt123",
      positionSeconds: 100,
      playing: true,
      updatedAt: mockNow,
      updatedBy: "host",
      speed: 1,
    });
    assert.equal(seekCalls.length, 0);
    assert.equal(rateCalls.length, 0);

    // State 1b: sustained 1.8s ahead at +1500ms (< 3000ms) still holds 1.0x
    mockNow += 1500;
    livePos = 103.3;
    incomingCb({
      mediaId: "tt123",
      positionSeconds: 101.5,
      playing: true,
      updatedAt: mockNow,
      updatedBy: "host",
      speed: 1,
    });
    assert.equal(rateCalls.length, 0);

    // State 1c: sustained >= 3000ms across >= 2 spaced heartbeats -> slows to 0.98x pure resample
    mockNow += 1600;
    livePos = 104.9;
    incomingCb({
      mediaId: "tt123",
      positionSeconds: 103.1,
      playing: true,
      updatedAt: mockNow,
      updatedBy: "host",
      speed: 1,
    });
    assert.equal(seekCalls.length, 0);
    assert.equal(rateCalls.length, 1);
    assert.equal(Math.round(rateCalls[0] * 100) / 100, 0.98);
    assert.deepEqual(rateOpts[0], { preservePitch: false });

    // State 1d (Zero-crossing): guest was slowing down (0.98x) and signedDrift crosses zero to -0.25s
    mockNow += 1000;
    livePos = 103.85;
    incomingCb({
      mediaId: "tt123",
      positionSeconds: 104.1,
      playing: true,
      updatedAt: mockNow,
      updatedBy: "host",
      speed: 1,
    });
    assert.equal(seekCalls.length, 0);
    assert.equal(rateCalls.length, 2);
    assert.equal(rateCalls[1], 1.0);
    assert.deepEqual(rateOpts[1], { preservePitch: true });

    // State 1e (Host speed change during normal drift <= 1.5s): guest is at 104.6s, host changes speed to 1.5
    mockNow += 60;
    livePos = 104.6;
    incomingCb({
      mediaId: "tt123",
      positionSeconds: 104.1,
      playing: true,
      updatedAt: mockNow,
      updatedBy: "host",
      speed: 1.5,
    });
    assert.equal(seekCalls.length, 0);
    assert.equal(rateCalls.length, 3);
    assert.equal(rateCalls[2], 1.5);
    assert.deepEqual(rateOpts[2], { preservePitch: true });

    // Reset host speed to 1.0 for subsequent tests
    if (rateRefInstance) rateRefInstance.current = 1.0;

    // State 2: guest is behind at 102.2s (drift = -1.9s, > 1.5s, < 4.0s)
    livePos = 102.2;
    rateCalls.length = 0;
    mockNow += 90;
    incomingCb({
      mediaId: "tt123",
      positionSeconds: 104.1,
      playing: true,
      updatedAt: mockNow,
      updatedBy: "host",
      speed: 1,
    });
    assert.equal(seekCalls.length, 0);

    // State 3: drift converges to <= 0.15s
    livePos = 104.15;
    rateCalls.length = 0;
    mockNow += 120;
    incomingCb({
      mediaId: "tt123",
      positionSeconds: 104.1,
      playing: true,
      updatedAt: mockNow,
      updatedBy: "host",
      speed: 1,
    });
    assert.equal(seekCalls.length, 0);
    assert.equal(rateCalls.length, 0);

    // State 4: drift exceeds togetherRewindThresholdSec (4.0s) across >= 3000ms -> guest at 108.6s
    livePos = 108.6;
    mockNow += 1000;
    incomingCb({
      mediaId: "tt123",
      positionSeconds: 104.1,
      playing: true,
      updatedAt: mockNow,
      updatedBy: "host",
      speed: 1,
    });
    assert.equal(seekCalls.length, 0, "Single spike above rewind threshold waits for sustained confirmation");

    mockNow += 3100;
    livePos = 111.7;
    incomingCb({
      mediaId: "tt123",
      positionSeconds: 107.2,
      playing: true,
      updatedAt: mockNow,
      updatedBy: "host",
      speed: 1,
    });
    assert.ok(seekCalls.length > 0, "Sustained drift above rewind threshold triggers hard seek");
  } finally {
    Date.now = origNow;
  }
});

test("Pause and unpause with small drift does not force seek when togetherSyncOnPause is false", () => {
  let livePos = 101.0; // 1.0s ahead of host (drift = 1.0s < 4.0s)
  let liveBuffered = 10;
  let incomingCb: ((s: any) => void) | null = null;
  const seekCalls: number[] = [];
  const pauseCalls: number[] = [];
  const mockBridge = {
    seek: (p: number) => seekCalls.push(p),
    setRate: () => {},
    play: async () => {},
    pause: () => { pauseCalls.push(Date.now()); },
  };

  const localExports: any = {};
  new Function("require", "exports", syncCode)(
    (name: string) => {
      if (name.includes("player-utils")) return utilsExports;
      if (name.includes("playback-clock")) {
        return {
          getPlaybackPosition: () => livePos,
          getPlaybackBuffered: () => liveBuffered,
        };
      }
      return {
        useRef: (init: any) => ({ current: init }),
        useEffect: (fn: any) => fn(),
      };
    },
    localExports,
  );

  const { useRoomSync: hook } = localExports;
  hook({
    inRoom: true,
    isHost: false,
    hasStarted: true,
    setHasStarted: () => {},
    selfFrameReadyRef: { current: true },
    roomSnapshot: { participants: [], started: true },
    clientId: "guest",
    src: { meta: { id: "tt123" } },
    snap: { status: "playing", durationSec: 1000, rate: 1.0, buffering: false, firstFrameReady: true },
    bridgeRef: { current: mockBridge },
    hostSourceRef: { current: null },
    guestPickRef: { current: false },
    publishState: () => {},
    onIncomingState: (cb: any) => {
      incomingCb = cb;
      return () => {};
    },
    onIncomingCommand: () => () => {},
    markReady: () => {},
    suppressOutgoingFor: () => {},
    setForeignNotice: () => {},
    syncSettings: {
      togetherSlowOnDesync: true,
      togetherRewindThresholdSec: 4.0,
      togetherSyncOnPause: false,
    },
  });

  assert.ok(incomingCb);

  // Host pauses, guest is playing, drift is 1.0s (< 4.0s)
  const now = Date.now();
  incomingCb({
    mediaId: "tt123",
    positionSeconds: 100,
    playing: false,
    updatedAt: now,
    updatedBy: "host",
    speed: 1,
  });

  // bridge.pause() should be called, but bridge.seek() should NOT be called
  assert.equal(pauseCalls.length, 1);
  assert.equal(seekCalls.length, 0);
});

test("Syncplay-style Host Slowdown & Rewind for Lagging Guest", () => {
  let livePos = 100.0;
  let intervalCb: (() => void) | null = null;
  let incomingCmdCb: ((from: string, cmd: any) => void) | null = null;
  const seekCalls: number[] = [];
  const rateCalls: number[] = [];
  let rateRefInstance: { current: any } | null = null;
  const snapObj = { status: "playing", durationSec: 1000, rate: 1.0, buffering: false };
  const mockBridge = {
    seek: (p: number) => seekCalls.push(p),
    setRate: (r: number) => {
      rateCalls.push(r);
      snapObj.rate = r;
      if (rateRefInstance) {
        rateRefInstance.current = r;
      }
    },
    play: async () => {},
    pause: () => {},
  };

  const origNow = Date.now;
  let mockNow = 200_000;
  Date.now = () => mockNow;
  try {
    const localExports: any = {};
    new Function("require", "exports", "window", syncCode)(
      (name: string) => {
        if (name.includes("player-utils")) return utilsExports;
        if (name.includes("playback-clock")) {
          return {
            getPlaybackPosition: () => livePos,
            getPlaybackBuffered: () => 10,
          };
        }
        return {
          useRef: (init: any) => {
            const ref = { current: init };
            if (init === 1.0 && !rateRefInstance) rateRefInstance = ref;
            return ref;
          },
          useEffect: (fn: any) => fn(),
        };
      },
      localExports,
      {
        setInterval: (cb: any) => { intervalCb = cb; return 1; },
        clearInterval: () => {},
        setTimeout: (cb: any) => cb(),
        clearTimeout: () => {},
      },
    );

    const { useRoomSync: hook } = localExports;
    hook({
      inRoom: true,
      isHost: true,
      hasStarted: true,
      setHasStarted: () => {},
      selfFrameReadyRef: { current: true },
      roomSnapshot: {
        participants: [{ id: "host", name: "Host" }, { id: "guest1", name: "Guest" }],
        started: true,
      },
      clientId: "host",
      src: { meta: { id: "tt123" } },
      snap: snapObj,
      bridgeRef: { current: mockBridge },
      hostSourceRef: { current: null },
      guestPickRef: { current: false },
      publishState: () => {},
      onIncomingState: () => () => {},
      onIncomingCommand: (cb: any) => {
        incomingCmdCb = cb;
        return () => {};
      },
      markReady: () => {},
      suppressOutgoingFor: () => {},
      setForeignNotice: () => {},
      syncSettings: {
        togetherSlowOnDesync: true,
        togetherRewindThresholdSec: 4.0,
        togetherSyncOnPause: false,
      },
    });

    assert.ok(incomingCmdCb, "incomingCommand callback registered");
    assert.ok(intervalCb, "tick interval callback registered");

    // Initial tick: both in sync
    intervalCb();
    assert.equal(rateCalls.length, 0);
    assert.equal(seekCalls.length, 0);

    // Guest reports 2.2s behind host (first sample must NOT slow down yet)
    incomingCmdCb("guest1", {
      action: "report",
      positionSeconds: 97.8,
      playing: true,
      buffering: false,
      mediaId: "tt123",
      updatedAt: mockNow,
    });
    intervalCb();
    assert.equal(rateCalls.length, 0);

    // Advance >= 3000ms with fresh reports maintaining 2.2s drift -> host slows down to 0.98x
    mockNow += 1500;
    livePos = 101.5;
    incomingCmdCb("guest1", {
      action: "report",
      positionSeconds: 99.3,
      playing: true,
      buffering: false,
      mediaId: "tt123",
      updatedAt: mockNow,
    });
    intervalCb();
    assert.equal(rateCalls.length, 0);

    mockNow += 1600;
    livePos = 103.1;
    incomingCmdCb("guest1", {
      action: "report",
      positionSeconds: 100.9,
      playing: true,
      buffering: false,
      mediaId: "tt123",
      updatedAt: mockNow,
    });
    intervalCb();
    assert.equal(rateCalls.length, 1);
    assert.equal(Math.round(rateCalls[0] * 100) / 100, 0.98);
    assert.equal(seekCalls.length, 0);

    // Run subsequent ticks while still slowed down: rate should stay at 0.98 and NOT decay
    mockNow += 1000;
    livePos = 104.08;
    incomingCmdCb("guest1", {
      action: "report",
      positionSeconds: 101.88,
      playing: true,
      buffering: false,
      mediaId: "tt123",
      updatedAt: mockNow,
    });
    intervalCb();
    assert.equal(rateCalls.length, 1, "Rate must not re-trigger or decay on subsequent slowed ticks");
    assert.equal(rateRefInstance?.current, 0.98);

    mockNow += 1000;
    livePos = 105.06;
    incomingCmdCb("guest1", {
      action: "report",
      positionSeconds: 102.86,
      playing: true,
      buffering: false,
      mediaId: "tt123",
      updatedAt: mockNow,
    });
    intervalCb();
    assert.equal(rateCalls.length, 1, "Rate must remain at 0.98 across multiple host ticks");
    assert.equal(rateRefInstance?.current, 0.98);

    // Guest converges to within 0.1s (drift = 0.1s <= 0.15s)
    mockNow += 1000;
    livePos = 106.0;
    incomingCmdCb("guest1", {
      action: "report",
      positionSeconds: 105.9,
      playing: true,
      buffering: false,
      mediaId: "tt123",
      updatedAt: mockNow,
    });
    intervalCb();
    assert.equal(rateCalls.length, 2);
    assert.equal(rateCalls[1], 1.0, "Rate must restore to base rate 1.0 upon convergence");
    assert.equal(rateRefInstance?.current, 1.0);
    assert.equal(seekCalls.length, 0);

    // Guest stalls 4.5s behind (host at 106s, guest at 101.5s)
    rateCalls.length = 0;
    seekCalls.length = 0;
    mockNow += 1000;
    livePos = 106.0;
    incomingCmdCb("guest1", {
      action: "report",
      positionSeconds: 101.5,
      playing: false,
      buffering: true,
      mediaId: "tt123",
      updatedAt: mockNow,
    });
    intervalCb();
    assert.equal(seekCalls.length, 0);

    // Tick after >= 2000ms: host has advanced 2.5s normally while guest remains stalled at 101.5
    mockNow += 2500;
    livePos = 108.5;
    intervalCb();
    assert.equal(seekCalls.length, 1);
    assert.equal(seekCalls[0], 101.5);
  } finally {
    Date.now = origNow;
  }
});

test("Regression Test 2: Explicit Host Seek (doSeek: true) ignores lag and guest seeks immediately", () => {
  let livePos = 100.0;
  let intervalCb: (() => void) | null = null;
  let incomingCmdCb: ((from: string, cmd: any) => void) | null = null;
  let incomingStateCb: ((s: any) => void) | null = null;
  const hostSeekCalls: number[] = [];
  const hostRateCalls: number[] = [];
  const guestSeekCalls: number[] = [];
  const mockHostBridge = {
    seek: (p: number) => hostSeekCalls.push(p),
    setRate: (r: number) => hostRateCalls.push(r),
    play: async () => {},
    pause: () => {},
  };
  const mockGuestBridge = {
    seek: (p: number) => guestSeekCalls.push(p),
    setRate: () => {},
    play: async () => {},
    pause: () => {},
  };

  const localExports: any = {};
  new Function("require", "exports", syncCode)(
    (name: string) => {
      if (name.includes("player-utils")) return utilsExports;
      if (name.includes("playback-clock")) {
        return {
          getPlaybackPosition: () => livePos,
          getPlaybackBuffered: () => 10,
        };
      }
      return {
        useRef: (init: any) => ({ current: init }),
        useEffect: (fn: any) => fn(),
      };
    },
    localExports,
  );
  const { useRoomSync: hook } = localExports;

  globalThis.window = {
    setInterval: (cb: any) => { intervalCb = cb; return 123; },
    clearInterval: () => {},
    setTimeout: () => 123,
    clearTimeout: () => {},
  } as any;

  hook({
    inRoom: true,
    isHost: true,
    hasStarted: true,
    setHasStarted: () => {},
    selfFrameReadyRef: { current: true },
    roomSnapshot: {
      participants: [{ id: "host" }, { id: "guest1" }],
      started: true,
      hostClientId: "host",
    },
    clientId: "host",
    src: { meta: { id: "tt123" } },
    snap: { status: "playing", durationSec: 1000, rate: 1.0, buffering: false, firstFrameReady: true },
    bridgeRef: { current: mockHostBridge },
    hostSourceRef: { current: null },
    guestPickRef: { current: false },
    publishState: () => {},
    onIncomingState: () => () => {},
    onIncomingCommand: (cb: any) => { incomingCmdCb = cb; return () => {}; },
    markReady: () => {},
    suppressOutgoingFor: () => {},
    setForeignNotice: () => {},
    syncSettings: { togetherSlowOnDesync: true, togetherRewindThresholdSec: 4.0 },
  });

  // Seed lastHostPosRef and lastHostTickAtRef at 100.0s
  intervalCb!();

  // Guest reports old position 95s
  incomingCmdCb!("guest1", {
    action: "report",
    positionSeconds: 95.0,
    playing: true,
    buffering: false,
    mediaId: "tt123",
    updatedAt: Date.now(),
  });
  // Host jumps to 115.0s: hostDrift = 115 - 95 = 20s (< 30s and >= 4.0s).
  // Because |115 - expectedHostPos| > 1.5, isHostJump is triggered and arms hostSeekGraceUntilRef
  livePos = 115.0;
  intervalCb!();
  assert.equal(hostRateCalls.length, 0, "Host should NOT slow down after an explicit jump");
  assert.equal(hostSeekCalls.length, 0, "Host should NOT rewind after an explicit jump");

  // Guest side: Guest at position 100 receives host state with doSeek: true at positionSeconds: 115
  livePos = 100.0;
  hook({
    inRoom: true,
    isHost: false,
    hasStarted: true,
    setHasStarted: () => {},
    selfFrameReadyRef: { current: true },
    roomSnapshot: { participants: [{ id: "host" }, { id: "guest1" }], started: true },
    clientId: "guest1",
    src: { meta: { id: "tt123" } },
    snap: { status: "playing", durationSec: 1000, rate: 1.0, buffering: false, firstFrameReady: true },
    bridgeRef: { current: mockGuestBridge },
    hostSourceRef: { current: null },
    guestPickRef: { current: false },
    publishState: () => {},
    onIncomingState: (cb: any) => { incomingStateCb = cb; return () => {}; },
    onIncomingCommand: () => () => {},
    markReady: () => {},
    suppressOutgoingFor: () => {},
    setForeignNotice: () => {},
    syncSettings: { togetherSlowOnDesync: true, togetherRewindThresholdSec: 4.0 },
  });

  incomingStateCb!({
    mediaId: "tt123",
    positionSeconds: 115,
    playing: true,
    updatedAt: Date.now(),
    updatedBy: "host",
    speed: 1,
    doSeek: true,
  });
  assert.equal(guestSeekCalls.length, 1, "Guest must immediately seek on doSeek: true");
  assert.equal(Math.round(guestSeekCalls[0]), 115);
});

test("Regression Test 3: No 4-second PPT seek loop under slow seek / unbuffered catch-up", () => {
  let livePos = 95.8; // lagging 4.2s behind host (100.0)
  let liveBuffered = 0.5; // slow seek / unbuffered (< 2.0s)
  let incomingStateCb: ((s: any) => void) | null = null;
  const seekCalls: number[] = [];
  const mockBridge = {
    seek: (p: number) => {
      seekCalls.push(p);
      livePos = p;
    },
    setRate: () => {},
    play: async () => {},
    pause: () => {},
  };

  const localExports: any = {};
  new Function("require", "exports", syncCode)(
    (name: string) => {
      if (name.includes("player-utils")) return utilsExports;
      if (name.includes("playback-clock")) {
        return {
          getPlaybackPosition: () => livePos,
          getPlaybackBuffered: () => liveBuffered,
        };
      }
      return {
        useRef: (init: any) => ({ current: init }),
        useEffect: (fn: any) => fn(),
      };
    },
    localExports,
  );
  const { useRoomSync: hook } = localExports;

  hook({
    inRoom: true,
    isHost: false,
    hasStarted: true,
    setHasStarted: () => {},
    selfFrameReadyRef: { current: true },
    roomSnapshot: { participants: [], started: true },
    clientId: "guest",
    src: { meta: { id: "tt123" } },
    snap: { status: "playing", durationSec: 1000, rate: 1.0, buffering: false, firstFrameReady: true },
    bridgeRef: { current: mockBridge },
    hostSourceRef: { current: null },
    guestPickRef: { current: false },
    publishState: () => {},
    onIncomingState: (cb: any) => { incomingStateCb = cb; return () => {}; },
    onIncomingCommand: () => () => {},
    markReady: () => {},
    suppressOutgoingFor: () => {},
    setForeignNotice: () => {},
    syncSettings: { togetherSlowOnDesync: true, togetherRewindThresholdSec: 4.0 },
  });

  const now = Date.now();
  // t = 0: Initial hard seek triggered by host doSeek (host at 100s, guest at 50s)
  incomingStateCb!({
    mediaId: "tt123",
    positionSeconds: 100,
    playing: true,
    updatedAt: now,
    updatedBy: "host",
    speed: 1,
    doSeek: true,
  });
  assert.equal(seekCalls.length, 1, "Initial seek triggered");

  // While buffer has not settled (liveBuffered = 0.5s < 2.0s), simulate heartbeats at t = 1s, 2s, 3s, 4s, 5s
  for (let sec = 1; sec <= 5; sec++) {
    incomingStateCb!({
      mediaId: "tt123",
      positionSeconds: 100 + sec,
      playing: true,
      updatedAt: now + sec * 1000,
      updatedBy: "host",
      speed: 1,
    });
  }
  assert.equal(seekCalls.length, 1, "b.seek should NOT be called again while buffer is settling (no PPT loop)");
});

test("Regression Test 4: No seek while guest is loading / durationSec === 0", () => {
  let livePos = 0.0;
  let incomingStateCb: ((s: any) => void) | null = null;
  const seekCalls: number[] = [];
  const mockBridge = {
    seek: (p: number) => seekCalls.push(p),
    setRate: () => {},
    play: async () => {},
    pause: () => {},
  };

  const localExports: any = {};
  new Function("require", "exports", syncCode)(
    (name: string) => {
      if (name.includes("player-utils")) return utilsExports;
      if (name.includes("playback-clock")) {
        return {
          getPlaybackPosition: () => livePos,
          getPlaybackBuffered: () => 0,
        };
      }
      return {
        useRef: (init: any) => ({ current: init }),
        useEffect: (fn: any) => fn(),
      };
    },
    localExports,
  );
  const { useRoomSync: hook } = localExports;

  // Guest in loading state with durationSec = 0
  hook({
    inRoom: true,
    isHost: false,
    hasStarted: true,
    setHasStarted: () => {},
    selfFrameReadyRef: { current: false },
    roomSnapshot: { participants: [], started: true },
    clientId: "guest",
    src: { meta: { id: "tt123" } },
    snap: { status: "loading", durationSec: 0, rate: 1.0, buffering: true, firstFrameReady: false },
    bridgeRef: { current: mockBridge },
    hostSourceRef: { current: null },
    guestPickRef: { current: false },
    publishState: () => {},
    onIncomingState: (cb: any) => { incomingStateCb = cb; return () => {}; },
    onIncomingCommand: () => () => {},
    markReady: () => {},
    suppressOutgoingFor: () => {},
    setForeignNotice: () => {},
    syncSettings: { togetherSlowOnDesync: true, togetherRewindThresholdSec: 4.0 },
  });

  // Emits host heartbeat at 1200s
  incomingStateCb!({
    mediaId: "tt123",
    positionSeconds: 1200,
    playing: true,
    updatedAt: Date.now(),
    updatedBy: "host",
    speed: 1,
  });

  assert.equal(seekCalls.length, 0, "No seek allowed while snap.status === 'loading' or durationSec === 0");
});

test("Regression Test 5: Track switch grace window suppresses hard seeks during rebuffering", () => {
  let livePos = 95.8; // 4.2s behind host (100.0)
  let liveBuffered = 0;
  let incomingStateCb: ((s: any) => void) | null = null;
  const seekCalls: number[] = [];
  const commandCalls: any[] = [];
  const mockBridge = {
    seek: (p: number) => seekCalls.push(p),
    setRate: () => {},
    play: async () => {},
    pause: () => {},
  };

  let refIndex = 0;
  const refs: any[] = [];
  let effectIndex = 0;
  const effects: any[] = [];
  const localExports: any = {};
  new Function("require", "exports", syncCode)(
    (name: string) => {
      if (name.includes("player-utils")) return utilsExports;
      if (name.includes("playback-clock")) {
        return {
          getPlaybackPosition: () => livePos,
          getPlaybackBuffered: () => liveBuffered,
        };
      }
      return {
        useRef: (init: any) => refs[refIndex++] ?? (refs[refIndex - 1] = { current: init }),
        useEffect: (fn: any, deps?: any[]) => {
          const index = effectIndex++;
          const old = effects[index];
          if (
            old &&
            deps &&
            old.deps &&
            deps.length === old.deps.length &&
            deps.every((v, i) => Object.is(v, old.deps[i]))
          ) {
            return;
          }
          old?.cleanup?.();
          effects[index] = { deps, cleanup: fn() };
        },
      };
    },
    localExports,
  );
  const { useRoomSync: hook } = localExports;

  const render = (snapParam: any) => {
    refIndex = 0;
    effectIndex = 0;
    hook({
      inRoom: true,
      isHost: false,
      hasStarted: true,
      setHasStarted: () => {},
      selfFrameReadyRef: { current: true },
      roomSnapshot: { participants: [], started: true },
      clientId: "guest",
      src: { meta: { id: "tt123" } },
      snap: snapParam,
      bridgeRef: { current: mockBridge },
      hostSourceRef: { current: null },
      guestPickRef: { current: false },
      publishState: () => {},
      sendCommand: (cmd: any) => commandCalls.push(cmd),
      onIncomingState: (cb: any) => { incomingStateCb = cb; return () => {}; },
      onIncomingCommand: () => () => {},
      markReady: () => {},
      suppressOutgoingFor: () => {},
      setForeignNotice: () => {},
      syncSettings: { togetherSlowOnDesync: true, togetherRewindThresholdSec: 4.0 },
    });
  };

  // Initial render: audio-1 selected
  render({
    status: "playing",
    durationSec: 1000,
    rate: 1.0,
    buffering: false,
    firstFrameReady: true,
    audioTracks: [{ id: "audio-1", selected: true }],
    subtitleTracks: [],
  });

  // Track switch: audio-2 selected
  render({
    status: "playing",
    durationSec: 1000,
    rate: 1.0,
    buffering: false,
    firstFrameReady: true,
    audioTracks: [{ id: "audio-2", selected: true }],
    subtitleTracks: [],
  });

  // Incoming host state with drift 4.2s (host at 100s, guest at 95.8s) during grace window
  incomingStateCb!({
    mediaId: "tt123",
    positionSeconds: 100,
    playing: true,
    updatedAt: Date.now(),
    updatedBy: "host",
    speed: 1,
  });

  assert.equal(seekCalls.length, 0, "Hard seek must be suppressed during track switch grace window");
  assert.ok(commandCalls.some((c) => c.action === "report" && c.buffering === true), "Reported buffering to host");
});

// Transpile relay-version.ts
const relayVerSource = readFileSync(new URL("../src/lib/together/relay-version.ts", import.meta.url), "utf8");
const relayVerCode = ts.transpileModule(relayVerSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const relayVerExports: any = {};
new Function("require", "exports", relayVerCode)(() => ({}), relayVerExports);
const { REQUIRED_RELAY_VERSION, relayOutdated } = relayVerExports;

// Load worker.js Room and sanitize functions
const workerSource = readFileSync(new URL("../src-tauri/relay/worker.js", import.meta.url), "utf8")
  .replace("export class Room", "class Room")
  .replace("export default", "const defaultExport =") +
  "\nmodule.exports = { Room, WORKER_VERSION, sanitizeLocation };";
const workerExports: any = {};
const workerModule = { exports: workerExports };
new Function("module", "exports", "fetch", "Response", "WebSocketPair", workerSource)(
  workerModule,
  workerExports,
  () => {},
  class {},
  class { 0 = {}; 1 = {}; },
);
const { Room, WORKER_VERSION, sanitizeLocation } = workerModule.exports;

test("REQUIRED_RELAY_VERSION is 14 and matches WORKER_VERSION", () => {
  assert.equal(REQUIRED_RELAY_VERSION, 14);
  assert.equal(WORKER_VERSION, 14);
  assert.equal(relayOutdated(13), true);
  assert.equal(relayOutdated(14), false);
});

test("worker Room handleClaimHost guards against hijacking by peer2 even with fresh: true", () => {
  const storageMap = new Map();
  const mockStorage = {
    get: async () => new Map(),
    put: (k: string, v: any) => storageMap.set(k, v),
    delete: (k: string) => storageMap.delete(k),
  };
  const mockState = {
    storage: mockStorage,
    getWebSockets: () => [],
    blockConcurrencyWhile: (fn: any) => fn(),
    acceptWebSocket: () => {},
  };

  const room = new Room(mockState);
  const sentMsgs1: any[] = [];
  const sentMsgs2: any[] = [];
  const s1: any = {
    send: (raw: string) => sentMsgs1.push(JSON.parse(raw)),
    close: () => {},
    serializeAttachment: () => {},
  };
  const s2: any = {
    send: (raw: string) => sentMsgs2.push(JSON.parse(raw)),
    close: () => {},
    serializeAttachment: () => {},
  };

  // Peer 1 joins and is host
  room.handleHello(s1, { clientId: "peer1", name: "HostUser" });
  assert.equal(room.hostClientId, "peer1");

  // Peer 2 joins
  room.handleHello(s2, { clientId: "peer2", name: "GuestUser" });
  assert.equal(room.hostClientId, "peer1");

  // Peer 2 sends claim-host with fresh: true (e.g. clicking Play in picker/detail)
  room.handleClaimHost(s2, { t: "claim-host", fresh: true });

  // Host MUST NOT be hijacked by peer2!
  assert.equal(room.hostClientId, "peer1");

  // Peer 2 should have received rejection message with the true hostClientId
  const lastMsg2 = sentMsgs2[sentMsgs2.length - 1];
  assert.deepEqual(lastMsg2, { t: "host", hostClientId: "peer1" });
});

test("worker Room handleState compensates one-way sender latency from peer RTT", () => {
  const storageMap = new Map();
  const mockStorage = {
    get: async () => new Map(),
    put: (k: string, v: any) => storageMap.set(k, v),
    delete: (k: string) => storageMap.delete(k),
  };
  const mockState = {
    storage: mockStorage,
    getWebSockets: () => [],
    blockConcurrencyWhile: (fn: any) => fn(),
    acceptWebSocket: () => {},
  };

  const room = new Room(mockState);
  const s1: any = {
    send: () => {},
    close: () => {},
    serializeAttachment: () => {},
  };
  room.handleHello(s1, { clientId: "peer1", name: "HostUser" });

  // Peer 1 sends state with rtt = 300ms
  const now = Date.now();
  room.handleState(s1, {
    t: "state",
    state: {
      mediaId: "tt123",
      positionSeconds: 100,
      playing: true,
      updatedAt: now,
      updatedBy: "peer1",
    },
    rtt: 300,
  });

  // srvAt should be compensated by ~150ms (rtt / 2)
  assert.ok(room.syncState);
  const diff = Date.now() - room.syncState.srvAt;
  assert.ok(diff >= 140 && diff <= 300, `srvAt should be ~150ms in the past, got diff ${diff}`);
});

test("sanitizeLocation preserves service, addonId, personId, meta logo/releaseInfo, and episode name", () => {
  // Service location
  const svc = sanitizeLocation({ kind: "service", service: "stremio" });
  assert.deepEqual(svc, { kind: "service", service: "stremio" });

  // Addon location
  const addon = sanitizeLocation({ kind: "addon-detail", addonId: "community.torrentio" });
  assert.deepEqual(addon, { kind: "addon-detail", addonId: "community.torrentio" });

  // Person location
  const person = sanitizeLocation({ kind: "person", personId: 98765 });
  assert.deepEqual(person, { kind: "person", personId: 98765 });

  // Full detail location with logo, releaseInfo, and episode name
  const detail = sanitizeLocation({
    kind: "series-detail",
    id: "tt123456",
    name: "Show Title",
    meta: {
      id: "tt123456",
      type: "series",
      name: "Show Title",
      poster: "https://poster.jpg",
      background: "https://bg.jpg",
      logo: "https://logo.png",
      releaseInfo: "2024-",
    },
    episode: {
      season: 2,
      episode: 5,
      name: "Chapter Five",
    },
  });
  assert.deepEqual(detail, {
    kind: "series-detail",
    id: "tt123456",
    name: "Show Title",
    meta: {
      id: "tt123456",
      type: "series",
      name: "Show Title",
      poster: "https://poster.jpg",
      background: "https://bg.jpg",
      logo: "https://logo.png",
      releaseInfo: "2024-",
    },
    episode: {
      season: 2,
      episode: 5,
      name: "Chapter Five",
    },
  });
});

test("worker Room preserves joinedAt, ready, location across reconnect within grace period and cleans up when empty", () => {
  const storageMap = new Map();
  const mockStorage = {
    get: async (keys: string | string[]) => {
      const res = new Map();
      const arr = Array.isArray(keys) ? keys : [keys];
      for (const k of arr) if (storageMap.has(k)) res.set(k, storageMap.get(k));
      return Array.isArray(keys) ? res : res.get(keys);
    },
    put: (k: string, v: any) => storageMap.set(k, v),
    delete: (k: string) => storageMap.delete(k),
  };
  const mockState = {
    storage: mockStorage,
    getWebSockets: () => [],
    blockConcurrencyWhile: (fn: any) => fn(),
    acceptWebSocket: () => {},
  };

  const room = new Room(mockState);
  const sentMsgs: any[] = [];
  const s1: any = {
    send: (raw: string) => sentMsgs.push(JSON.parse(raw)),
    close: () => {},
    serializeAttachment: () => {},
  };

  // Peer 1 joins as host
  room.handleHello(s1, { clientId: "peer1", name: "HostUser" });
  assert.equal(room.hostClientId, "peer1");
  const p1 = room.peers.get(s1);
  assert.ok(p1);
  p1.ready = true;
  p1.location = { kind: "service", service: "stremio" };
  const initialJoinedAt = p1.joinedAt;

  // Socket 1 drops -> triggers onClose
  room.onClose(s1);
  assert.equal(room.peers.size, 0);
  assert.ok(room.disconnectTimers.has("peer1"));
  const pending = room.disconnectTimers.get("peer1");
  assert.ok(pending.peer);
  assert.equal(pending.peer.ready, true);
  assert.deepEqual(pending.peer.location, { kind: "service", service: "stremio" });

  // Peer 1 reconnects on new socket s2 before grace expires
  const s2: any = {
    send: (raw: string) => sentMsgs.push(JSON.parse(raw)),
    close: () => {},
    serializeAttachment: () => {},
  };
  room.handleHello(s2, { clientId: "peer1", name: "HostUser" });
  assert.equal(room.disconnectTimers.size, 0);
  assert.equal(room.peers.size, 1);
  const reconnected = room.peers.get(s2);
  assert.equal(reconnected.joinedAt, initialJoinedAt);
  assert.equal(reconnected.ready, true);
  assert.deepEqual(reconnected.location, { kind: "service", service: "stremio" });

  // Peer 1 explicitly leaves -> resetIfEmpty resets room state
  room.started = true;
  room.syncState = { mediaId: "tt123", positionSeconds: 10, playing: true };
  room.handleLeave(s2);
  assert.equal(room.peers.size, 0);
  assert.equal(room.started, false);
  assert.equal(room.syncState, null);
  assert.equal(room.hostClientId, null);
  assert.equal(room.explicitHostClientId, null);
});

test("Draw Mode Callback Stability across stroke updates", () => {
  const drawModeSource = readFileSync(new URL("../src/views/player/hooks/use-draw-mode.ts", import.meta.url), "utf8");
  const drawModeCode = ts.transpileModule(drawModeSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;

  const stateMap = new Map<number, any>();
  let hookIndex = 0;
  const mockReact = {
    useState: (initial: any) => {
      const idx = hookIndex++;
      if (!stateMap.has(idx)) stateMap.set(idx, initial);
      const val = stateMap.get(idx);
      const setVal = (updater: any) => {
        const next = typeof updater === "function" ? updater(stateMap.get(idx)) : updater;
        stateMap.set(idx, next);
      };
      return [val, setVal];
    },
    useCallback: (fn: any, deps: any[]) => {
      const idx = hookIndex++;
      const prev = stateMap.get(idx);
      if (prev && deps.every((d: any, i: number) => d === prev.deps[i])) {
        return prev.fn;
      }
      stateMap.set(idx, { fn, deps });
      return fn;
    },
    useEffect: () => {},
  };

  const drawModeExports: any = {};
  new Function("require", "exports", drawModeCode)(
    (name: string) => {
      if (name === "react") return mockReact;
      if (name.includes("colors")) return { nameColor: () => "#ff0000" };
      return {};
    },
    drawModeExports,
  );

  const { useDrawMode } = drawModeExports;
  const sendDraw = () => {};

  // First render
  hookIndex = 0;
  const render1 = useDrawMode({
    inRoom: true,
    participantCount: 2,
    clientId: "c1",
    topPath: "/player",
    onIncomingDraw: () => () => {},
    sendDraw,
  });

  // Simulate drawing a stroke point which updates strokes state
  render1.onDrawStart({
    id: "s1",
    authorId: "c1",
    authorName: "Alice",
    color: "#ff0000",
    points: [{ x: 0.1, y: 0.2 }],
    bornAt: Date.now(),
  });

  // Second render after strokes state change
  hookIndex = 0;
  const render2 = useDrawMode({
    inRoom: true,
    participantCount: 2,
    clientId: "c1",
    topPath: "/player",
    onIncomingDraw: () => () => {},
    sendDraw,
  });

  // Verify callbacks are referentially identical
  assert.equal(render1.onDrawStart, render2.onDrawStart);
  assert.equal(render1.onDrawPoint, render2.onDrawPoint);
  assert.equal(render1.onDrawEnd, render2.onDrawEnd);
  assert.equal(render1.clearStrokes, render2.clearStrokes);
  assert.equal(render2.strokes.length, 1);
});

test("SeekBar container disables pointer events when drawMode is true", () => {
  const transportSource = readFileSync(new URL("../src/components/player/transport.tsx", import.meta.url), "utf8");
  assert.ok(transportSource.includes('drawMode ? "pointer-events-none" : ""'));

  const stremioSource = readFileSync(new URL("../src/components/player/transport-stremio.tsx", import.meta.url), "utf8");
  assert.ok(stremioSource.includes('drawMode ? "pointer-events-none" : "pointer-events-auto"'));
});

test("Regression Test 6: Guest does not deadlock when firstFrameReady transitions false -> true after pause", () => {
  let livePos = 16.308;
  let incomingStateCb: ((s: any) => void) | null = null;
  const playCalls: number[] = [];
  const seekCalls: number[] = [];
  const mockBridge = {
    seek: (p: number) => seekCalls.push(p),
    setRate: () => {},
    play: async () => { playCalls.push(Date.now()); },
    pause: () => {},
  };

  let refIndex = 0;
  const refs: any[] = [];
  let effectIndex = 0;
  const effects: any[] = [];
  const localExports: any = {};
  new Function("require", "exports", syncCode)(
    (name: string) => {
      if (name.includes("player-utils")) return utilsExports;
      if (name.includes("playback-clock")) {
        return {
          getPlaybackPosition: () => livePos,
          getPlaybackBuffered: () => 5,
        };
      }
      return {
        useRef: (init: any) => refs[refIndex++] ?? (refs[refIndex - 1] = { current: init }),
        useEffect: (fn: any, deps?: any[]) => {
          const index = effectIndex++;
          const old = effects[index];
          if (
            old &&
            deps &&
            old.deps &&
            deps.length === old.deps.length &&
            deps.every((v, i) => Object.is(v, old.deps[i]))
          ) {
            return;
          }
          old?.cleanup?.();
          effects[index] = { deps, cleanup: fn() };
        },
      };
    },
    localExports,
  );
  const { useRoomSync: hook } = localExports;

  const selfFrameReadyRef = { current: false };
  const render = (snapParam: any) => {
    refIndex = 0;
    effectIndex = 0;
    hook({
      inRoom: true,
      isHost: false,
      hasStarted: true,
      setHasStarted: () => {},
      selfFrameReadyRef,
      roomSnapshot: { participants: [], started: true },
      clientId: "guest",
      src: { url: "http://127.0.0.1:7000/play/test", meta: { id: "tt123" } },
      snap: snapParam,
      bridgeRef: { current: mockBridge },
      hostSourceRef: { current: null },
      guestPickRef: { current: false },
      publishState: () => {},
      onIncomingState: (cb: any) => { incomingStateCb = cb; return () => {}; },
      onIncomingCommand: () => () => {},
      markReady: () => {},
      suppressOutgoingFor: () => {},
      setForeignNotice: () => {},
      syncSettings: { togetherSlowOnDesync: true, togetherRewindThresholdSec: 4.0 },
    });
  };

  // 1. file-loaded arrives: status is "paused", durationSec > 0, but firstFrameReady is still false
  render({
    status: "paused",
    durationSec: 7533,
    rate: 1.0,
    buffering: false,
    firstFrameReady: false,
    videoWidth: 1920,
    videoHeight: 804,
  });

  // 2. playback-restart arrives: status and durationSec unchanged, firstFrameReady becomes true
  render({
    status: "paused",
    durationSec: 7533,
    rate: 1.0,
    buffering: false,
    firstFrameReady: true,
    videoWidth: 1920,
    videoHeight: 804,
  });

  // 3. Host sends playing: true at 16.308s -> Guest MUST call bridge.play() and NOT drop the state!
  incomingStateCb!({
    mediaId: "tt123",
    positionSeconds: 16.308,
    playing: true,
    updatedAt: Date.now(),
    updatedBy: "host",
    speed: 1,
  });
  assert.equal(playCalls.length, 1, "Guest must unpause when host starts playing after firstFrameReady");
});

test("Regression Test 7: Host immediate seek broadcast, pending seek guard, and no rewind to 0s or paused guest", () => {
  let livePos = 23.5;
  let intervalCb: (() => void) | null = null;
  let incomingCmdCb: ((from: string, cmd: any) => void) | null = null;
  const hostSeekCalls: number[] = [];
  const publishedStates: any[] = [];
  const mockHostBridge = {
    seek: (p: number) => hostSeekCalls.push(p),
    setRate: () => {},
    play: async () => {},
    pause: () => {},
  };

  const localExports: any = {};
  new Function("require", "exports", "window", syncCode)(
    (name: string) => {
      if (name.includes("player-utils")) return utilsExports;
      if (name.includes("playback-clock")) {
        return {
          getPlaybackPosition: () => livePos,
          getPlaybackBuffered: () => 10,
        };
      }
      return {
        useRef: (init: any) => ({ current: init }),
        useEffect: (fn: any) => fn(),
      };
    },
    localExports,
    {
      setInterval: (cb: any) => { intervalCb = cb; return 1; },
      clearInterval: () => {},
      setTimeout: (cb: any) => cb(),
      clearTimeout: () => {},
    },
  );
  const { useRoomSync: hook } = localExports;

  const guestControlRef = { current: true };
  const api = hook({
    inRoom: true,
    isHost: true,
    hasStarted: true,
    setHasStarted: () => {},
    selfFrameReadyRef: { current: true },
    roomSnapshot: {
      participants: [{ id: "host" }, { id: "guest1" }],
      started: true,
      hostClientId: "host",
    },
    clientId: "host",
    src: { url: "http://127.0.0.1:7000/play/test", meta: { id: "tt123" } },
    snap: { status: "playing", durationSec: 1000, rate: 1.0, buffering: false, firstFrameReady: true },
    bridgeRef: { current: mockHostBridge },
    hostSourceRef: { current: null },
    guestPickRef: { current: false },
    guestControlRef,
    publishState: (s: any) => publishedStates.push(s),
    onIncomingState: () => () => {},
    onIncomingCommand: (cb: any) => { incomingCmdCb = cb; return () => {}; },
    markReady: () => {},
    suppressOutgoingFor: () => {},
    setForeignNotice: () => {},
    syncSettings: { togetherSlowOnDesync: true, togetherRewindThresholdSec: 4.0 },
  });

  // 1. Guest reports reloading at 0.0s (buffering: true, positionSeconds: 0)
  incomingCmdCb!("guest1", {
    action: "report",
    positionSeconds: 0,
    playing: false,
    buffering: true,
    mediaId: "tt123",
    updatedAt: Date.now(),
  });
  intervalCb!();
  const origNow = Date.now;
  try {
    Date.now = () => origNow() + 3000;
    intervalCb!();
    assert.equal(hostSeekCalls.length, 0, "Host must NEVER rewind to 0.0s when guest is reloading");
  } finally {
    Date.now = origNow;
  }

  // 2. Host explicitly seeks to 300s while mpv getPlaybackPosition() is still at 23.5s
  publishedStates.length = 0;
  api.notifyHostSeek(300);
  assert.equal(publishedStates.length, 1, "notifyHostSeek immediately publishes state");
  assert.equal(publishedStates[0].positionSeconds, 300);
  assert.equal(publishedStates[0].doSeek, true);

  // Next tick runs 500ms later while mpv time-pos is STILL 23.5s (seek in flight)
  intervalCb!();
  const lastPub = publishedStates[publishedStates.length - 1];
  assert.ok(
    lastPub.positionSeconds >= 300,
    `Host tick during in-flight seek must not snap back to 23.5s (got ${lastPub.positionSeconds})`,
  );

  // 3. When guestControlRef is false, incoming guest play/pause/seek commands are ignored
  guestControlRef.current = false;
  const prevSeekLen = hostSeekCalls.length;
  incomingCmdCb!("guest1", { action: "seek", positionSeconds: 500, seq: 1 });
  assert.equal(hostSeekCalls.length, prevSeekLen, "Guest seek ignored when guestControl is false");
});

test("worker Room enforces guestControl on commands and resets started/ready on host-leaving", () => {
  const storageMap = new Map();
  const mockStorage = {
    get: async () => new Map(),
    put: (k: string, v: any) => storageMap.set(k, v),
    delete: (k: string) => storageMap.delete(k),
  };
  const mockState = {
    storage: mockStorage,
    getWebSockets: () => [],
    blockConcurrencyWhile: (fn: any) => fn(),
    acceptWebSocket: () => {},
  };

  const room = new Room(mockState);
  const hostMsgs: any[] = [];
  const guestMsgs: any[] = [];
  const sHost: any = {
    send: (raw: string) => hostMsgs.push(JSON.parse(raw)),
    close: () => {},
    serializeAttachment: () => {},
  };
  const sGuest: any = {
    send: (raw: string) => guestMsgs.push(JSON.parse(raw)),
    close: () => {},
    serializeAttachment: () => {},
  };

  room.handleHello(sHost, { clientId: "host1", name: "Host" });
  room.handleHello(sGuest, { clientId: "guest1", name: "Guest" });
  room.handleReady(sHost, { ready: true });
  room.handleReady(sGuest, { ready: true });
  room.handleStart(sHost);
  assert.equal(room.started, true);

  // Host publishes state with guestControl: false
  room.handleState(sHost, {
    t: "state",
    state: {
      mediaId: "tt123",
      positionSeconds: 50,
      playing: true,
      guestControl: false,
      updatedAt: Date.now(),
      updatedBy: "host1",
    },
  });

  hostMsgs.length = 0;
  // Guest tries to pause while guestControl is false -> blocked by relay
  room.handleCommand(sGuest, { t: "cmd", command: { action: "pause" } });
  assert.equal(hostMsgs.length, 0, "Relay blocks guest pause when guestControl is false");

  // Guest report is still allowed even when guestControl is false
  room.handleCommand(sGuest, {
    t: "cmd",
    command: { action: "report", positionSeconds: 49, playing: true },
  });
  assert.equal(hostMsgs.length, 1, "Relay still forwards guest report when guestControl is false");

  // Host leaves video -> broadcasts started: false and resets ready: false
  guestMsgs.length = 0;
  room.handleHostLeaving(sHost);
  assert.equal(room.started, false);
  assert.ok(guestMsgs.some((m) => m.t === "started" && m.started === false));
  assert.ok(guestMsgs.some((m) => m.t === "participant-ready" && m.clientId === "guest1" && m.ready === false));
});

test("worker Room handleClaimHost clears syncState and resets started when msg.fresh is true", () => {
  const storageMap = new Map();
  const mockStorage = {
    get: async () => new Map(),
    put: (k: string, v: any) => storageMap.set(k, v),
    delete: (k: string) => storageMap.delete(k),
  };
  const mockState = {
    storage: mockStorage,
    getWebSockets: () => [],
    blockConcurrencyWhile: (fn: any) => fn(),
    acceptWebSocket: () => {},
  };

  const room = new Room(mockState);
  const sHost: any = { send: () => {}, close: () => {}, serializeAttachment: () => {} };
  room.handleHello(sHost, { clientId: "host1", name: "Host" });
  room.handleClaimHost(sHost, { t: "claim-host", fresh: false });
  room.syncState = { mediaId: "tt123", positionSeconds: 1410, playing: false };
  room.started = true;
  assert.ok(room.syncState !== null);
  assert.equal(room.started, true);

  // When claimHost is called with fresh: true (e.g. switching episode), syncState must be cleared
  room.handleClaimHost(sHost, { t: "claim-host", fresh: true });
  assert.equal(room.syncState, null, "syncState must be cleared on fresh claimHost");
  assert.equal(room.started, false, "started must be reset to false on fresh claimHost");
});

test("useRoomInvite allows guest with roomGuestControl to send invite without claiming host", () => {
  const inviteSource = readFileSync(new URL("../src/views/play-picker/use-room-invite.ts", import.meta.url), "utf8");
  const inviteCode = ts.transpileModule(inviteSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;

  const createRunner = () => {
    const refs: any[] = [];
    let refIdx = 0;
    const lastDeps: any[][] = [];
    const effectFns: any[] = [];

    const mockReact = {
      useRef: (init: any) => {
        const idx = refIdx++;
        if (refs[idx] === undefined) refs[idx] = { current: init };
        return refs[idx];
      },
      useEffect: (fn: any, deps?: any[]) => {
        const idx = effectFns.length;
        const prev = lastDeps[idx];
        const changed = !prev || !deps || deps.some((d, i) => d !== prev[i]);
        if (changed) {
          lastDeps[idx] = deps ? [...deps] : [];
          effectFns.push(fn);
        }
      },
    };

    const activeExports: any = {};
    new Function("require", "exports", inviteCode)(
      (name: string) => {
        if (name === "react") return mockReact;
        if (name.includes("build-invite")) {
          return {
            buildPlayInvite: (meta: any, ep: any) => ({
              mediaId: meta.id,
              episode: ep,
            }),
          };
        }
        if (name.includes("room-derive")) {
          return { hostSourceMatchesMedia: () => false };
        }
        return {};
      },
      activeExports,
    );

    return {
      run: (params: any) => {
        refIdx = 0;
        effectFns.length = 0;
        const res = activeExports.useRoomInvite(params);
        for (const fn of effectFns) fn();
        return res;
      },
    };
  };

  // Case 1: Guest with roomGuestControl: false cannot invite
  const runner1 = createRunner();
  let invitesSent: any[] = [];
  let hostClaimed = false;
  const res1 = runner1.run({
    meta: { id: "series1", type: "series", name: "Show" },
    episode: { season: 1, episode: 2 },
    inSession: true,
    roomSnapshot: { hostClientId: "host1", participants: [] },
    clientId: "guest1",
    hostSource: null,
    lastInviteProto: 2,
    roomGuestControl: false,
    wasInvitedTo: () => false,
    claimHost: () => { hostClaimed = true; },
    sendInvite: (inv: any) => invitesSent.push(inv),
  });
  assert.equal(res1.canInvite, false);
  assert.equal(invitesSent.length, 0);
  assert.equal(hostClaimed, false);

  // Case 2: Guest with roomGuestControl: true CAN invite and does NOT claim host
  const runner2 = createRunner();
  invitesSent = [];
  hostClaimed = false;
  const res2 = runner2.run({
    meta: { id: "series1", type: "series", name: "Show" },
    episode: { season: 1, episode: 2 },
    inSession: true,
    roomSnapshot: { hostClientId: "host1", participants: [] },
    clientId: "guest1",
    hostSource: null,
    lastInviteProto: 2,
    roomGuestControl: true,
    wasInvitedTo: () => false,
    claimHost: () => { hostClaimed = true; },
    sendInvite: (inv: any) => invitesSent.push(inv),
  });
  assert.equal(res2.canInvite, true);
  assert.equal(invitesSent.length, 1);
  assert.equal(invitesSent[0].episode.episode, 2);
  assert.equal(hostClaimed, false, "Guest must not usurp hostClientId");

  // Case 3: Host following guest invite calls claimHost(true) to reset readiness
  const runner3 = createRunner();
  invitesSent = [];
  let freshHostClaim = false;
  runner3.run({
    meta: { id: "series1", type: "series", name: "Show" },
    episode: { season: 1, episode: 2 },
    inSession: true,
    roomSnapshot: { hostClientId: "host1", participants: [] },
    clientId: "host1",
    hostSource: null,
    lastInviteProto: 2,
    roomGuestControl: true,
    wasInvitedTo: (key: string) => key === "series1|1|2",
    claimHost: (fresh: boolean) => { freshHostClaim = fresh; },
    sendInvite: (inv: any) => invitesSent.push(inv),
  });
  assert.equal(freshHostClaim, true, "Host must claimHost(true) when following guest episode invite");
});

test("useLobbyGate automatically triggers startHost once when everyoneReady and selfFrameReadyRef is true", () => {
  const lobbySource = readFileSync(new URL("../src/views/player/hooks/use-lobby-gate.ts", import.meta.url), "utf8");
  const lobbyCode = ts.transpileModule(lobbySource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;

  const createRunner = () => {
    const refs: any[] = [];
    const states: any[] = [];
    const lastDeps: any[][] = [];
    let refIdx = 0;
    let stateIdx = 0;
    let effectFns: any[] = [];

    const mockReact = {
      useRef: (init: any) => {
        const idx = refIdx++;
        if (refs[idx] === undefined) refs[idx] = { current: init };
        return refs[idx];
      },
      useState: (init: any) => {
        const idx = stateIdx++;
        if (states[idx] === undefined) states[idx] = typeof init === "function" ? init() : init;
        return [states[idx], (v: any) => { states[idx] = typeof v === "function" ? v(states[idx]) : v; }];
      },
      useCallback: (fn: any) => fn,
      useEffect: (fn: any, deps?: any[]) => {
        const idx = effectFns.length;
        const prev = lastDeps[idx];
        const changed = !prev || !deps || deps.some((d, i) => d !== prev[i]);
        if (changed) {
          lastDeps[idx] = deps ? [...deps] : [];
          effectFns.push(fn);
        }
      },
    };

    const activeExports: any = {};
    new Function("require", "exports", lobbyCode)(
      (name: string) => {
        if (name === "react") return mockReact;
        if (name.includes("player-utils")) {
          return { GUEST_ESCAPE_MS: 15000, READY_STALE_MS: 30000 };
        }
        return {};
      },
      activeExports,
    );

    return {
      run: (params: any) => {
        refIdx = 0;
        stateIdx = 0;
        effectFns = [];
        const res = activeExports.useLobbyGate(params);
        for (const fn of effectFns) fn();
        return res;
      },
    };
  };

  let startRoomCalled = 0;
  let hasStartedVal = false;
  const runner = createRunner();

  // Step 1: Not everyone ready (guest is ready: false) -> should NOT startHost
  runner.run({
    inRoom: true,
    isHost: true,
    hasStarted: hasStartedVal,
    setHasStarted: (v: boolean) => { hasStartedVal = v; },
    roomSnapshot: {
      started: false,
      participants: [
        { id: "host1", ready: true },
        { id: "guest1", ready: false },
      ],
    },
    startRoom: () => { startRoomCalled++; },
    suppressOutgoingFor: () => {},
    bridgeRef: { current: { play: async () => {} } },
    initialSyncDoneRef: { current: false },
    selfFrameReadyRef: { current: true },
    mediaKey: "series1|1|2",
  });
  assert.equal(startRoomCalled, 0);
  assert.equal(hasStartedVal, false);

  // Step 2: All participants ready and selfFrameReadyRef is true -> auto-startHost fires!
  runner.run({
    inRoom: true,
    isHost: true,
    hasStarted: hasStartedVal,
    setHasStarted: (v: boolean) => { hasStartedVal = v; },
    roomSnapshot: {
      started: false,
      participants: [
        { id: "host1", ready: true },
        { id: "guest1", ready: true },
      ],
    },
    startRoom: () => { startRoomCalled++; },
    suppressOutgoingFor: () => {},
    bridgeRef: { current: { play: async () => {} } },
    initialSyncDoneRef: { current: false },
    selfFrameReadyRef: { current: true },
    mediaKey: "series1|1|2",
  });
  assert.equal(startRoomCalled, 1, "startRoom must be called once when everyoneReady");
  assert.equal(hasStartedVal, true, "hasStarted must be set to true when everyoneReady");

  // Step 3: Second pass on same mediaKey -> does not call startRoom again
  runner.run({
    inRoom: true,
    isHost: true,
    hasStarted: hasStartedVal,
    setHasStarted: (v: boolean) => { hasStartedVal = v; },
    roomSnapshot: {
      started: true,
      participants: [
        { id: "host1", ready: true },
        { id: "guest1", ready: true },
      ],
    },
    startRoom: () => { startRoomCalled++; },
    suppressOutgoingFor: () => {},
    bridgeRef: { current: { play: async () => {} } },
    initialSyncDoneRef: { current: false },
    selfFrameReadyRef: { current: true },
    mediaKey: "series1|1|2",
  });
  assert.equal(startRoomCalled, 1, "startRoom must not be called repeatedly");
});

test("TogetherClient optimistically resets started, syncState, and participant readiness on episode transitions", () => {
  const clientSource = readFileSync(new URL("../src/lib/together/client.ts", import.meta.url), "utf8")
    .replace(/import\.meta\.env\?\.DEV/g, "false");
  const clientCode = ts.transpileModule(clientSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;

  const clientExports: any = {};
  new Function("require", "exports", clientCode)(
    (name: string) => {
      if (name.includes("protocol")) {
        return { WT_PROTO: 2 };
      }
      if (name.includes("client-types")) {
        return { diagnoseRelayFailure: () => null };
      }
      return {};
    },
    clientExports,
  );
  const { TogetherClient } = clientExports;

  const client = new TogetherClient("wss://pub.harbor.site", "host1", "Host");
  (client as any).room = "ROOM12";
  (client as any).send = () => {};

  // Seed snapshot with active playing state from previous episode
  (client as any).snapshot = {
    state: "joined",
    room: "ROOM12",
    hostClientId: "host1",
    started: true,
    syncState: { mediaId: "tt123", positionSeconds: 1410, playing: true, updatedAt: Date.now(), updatedBy: "host1", speed: 1 },
    participants: [
      { id: "host1", name: "Host", ready: true, joinedAt: 1, pingMs: 10, avatar: null, color: null, location: null },
      { id: "guest1", name: "Guest", ready: true, joinedAt: 2, pingMs: 15, avatar: null, color: null, location: null },
    ],
    lastError: null,
  };

  // 1. sendInvite optimistically resets started, syncState, and readiness
  client.sendInvite({ mediaId: "tt123", mediaType: "series", episode: { season: 1, episode: 2 } });
  let snap = client.getSnapshot();
  assert.equal(snap.started, false);
  assert.equal(snap.syncState, null);
  assert.equal(snap.participants.every((p: any) => p.ready === false), true);

  // Restore active state
  (client as any).snapshot.started = true;
  (client as any).snapshot.syncState = { mediaId: "tt123", positionSeconds: 1410 };
  (client as any).snapshot.participants[0].ready = true;
  (client as any).snapshot.participants[1].ready = true;

  // 2. claimHost(true) optimistically resets started, syncState, and readiness and sets hostClientId
  client.claimHost(true);
  snap = client.getSnapshot();
  assert.equal(snap.started, false);
  assert.equal(snap.syncState, null);
  assert.equal(snap.participants.every((p: any) => p.ready === false), true);
  assert.equal(snap.hostClientId, "host1");

  // claimHost(false) optimistically claims host without resetting room
  client.claimHost(false);
  assert.equal(client.getSnapshot().hostClientId, "host1");

  // Restore active state
  (client as any).snapshot.started = true;
  (client as any).snapshot.syncState = { mediaId: "tt123", positionSeconds: 1410 };
  (client as any).snapshot.participants[0].ready = true;
  (client as any).snapshot.participants[1].ready = true;

  // 3. incoming invite message from peer resets started, syncState, and readiness
  (client as any).handleServer({
    t: "invite",
    from: "guest1",
    name: "Guest",
    invite: { mediaId: "tt123", episode: { season: 1, episode: 2 } },
    at: Date.now(),
  });
  snap = client.getSnapshot();
  assert.equal(snap.started, false);
  assert.equal(snap.syncState, null);
  assert.equal(snap.participants.every((p: any) => p.ready === false), true);
});

test("useRoomSync guards against stale playback position during episode transition and seeds host resume position", () => {
  let livePos = 1410; // stale position from episode 1
  let intervalCb: (() => void) | null = null;
  const publishedStates: any[] = [];
  const readyCalls: boolean[] = [];

  const refs: any[] = [];
  let refIndex = 0;
  const effects: { deps: any[] | undefined; cleanup: any }[] = [];
  let effectIndex = 0;

  const localExports: any = {};
  new Function("require", "exports", "window", syncCode)(
    (name: string) => {
      if (name.includes("player-utils")) return utilsExports;
      if (name.includes("playback-clock")) {
        return {
          getPlaybackPosition: () => livePos,
          getPlaybackBuffered: () => 10,
        };
      }
      return {
        useRef: (init: any) => {
          const index = refIndex++;
          if (refs[index] === undefined) refs[index] = { current: init };
          return refs[index];
        },
        useEffect: (fn: any, deps: any[]) => {
          const index = effectIndex++;
          const prev = effects[index];
          let changed = true;
          if (prev && prev.deps && deps) {
            changed = deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]));
          }
          if (changed) {
            if (prev?.cleanup && typeof prev.cleanup === "function") prev.cleanup();
            effects[index] = { deps, cleanup: fn() };
          }
        },
      };
    },
    localExports,
    {
      setInterval: (cb: any) => { intervalCb = cb; return 1; },
      clearInterval: () => { intervalCb = null; },
      setTimeout: (cb: any) => cb(),
      clearTimeout: () => {},
    },
  );
  const { useRoomSync: hook } = localExports;

  const selfFrameReadyRef = { current: false };
  let currentHasStarted = false;
  const setHasStarted = (v: boolean) => { currentHasStarted = v; };

  const render = (opts: {
    hasStarted: boolean;
    resumeReady: boolean;
    resolvedStartSec: number | null;
    episode: { season: number; episode: number };
    durationSec: number;
  }) => {
    refIndex = 0;
    effectIndex = 0;
    return hook({
      inRoom: true,
      isHost: true,
      hasStarted: opts.hasStarted,
      setHasStarted,
      selfFrameReadyRef,
      resumeReady: opts.resumeReady,
      resolvedStartSec: opts.resolvedStartSec,
      roomSnapshot: {
        participants: [{ id: "host", ready: true }, { id: "guest1", ready: false }],
        started: opts.hasStarted,
        hostClientId: "host",
      },
      clientId: "host",
      src: {
        url: `http://127.0.0.1:7000/play/ep${opts.episode.episode}`,
        meta: { id: "tt123", name: "Show" },
        episode: opts.episode,
      },
      snap: {
        status: "paused",
        durationSec: opts.durationSec,
        rate: 1.0,
        buffering: false,
        videoWidth: 1920,
        videoHeight: 1080,
      },
      bridgeRef: { current: null },
      hostSourceRef: { current: null },
      guestPickRef: { current: false },
      publishState: (s: any) => publishedStates.push(s),
      onIncomingState: () => () => {},
      onIncomingCommand: () => () => {},
      markReady: (r: boolean) => readyCalls.push(r),
      suppressOutgoingFor: () => {},
      setForeignNotice: () => {},
    });
  };

  // Phase 1: Episode 1 finishes at 1410s
  render({
    hasStarted: true,
    resumeReady: true,
    resolvedStartSec: 0,
    episode: { season: 1, episode: 1 },
    durationSec: 1500,
  });

  // Phase 2: Episode switches to S1E2, but resume is NOT ready yet (resumeReady: false)
  // livePos still returns 1410 (stale mpv position of previous episode)
  livePos = 1410;
  publishedStates.length = 0;
  readyCalls.length = 0;
  const api2 = render({
    hasStarted: false,
    resumeReady: false,
    resolvedStartSec: null,
    episode: { season: 1, episode: 2 },
    durationSec: 1500,
  });

  // Heartbeat should not run because hasStarted is false and resumeReady is false
  assert.equal(intervalCb, null, "Heartbeat interval should not be running during lobby load");

  // publishHostStateNow called during lobby with resumeReady false must NOT publish stale 1410
  api2.notifyHostPlayPause(false);
  const lobbyPublish = publishedStates[publishedStates.length - 1];
  assert.ok(lobbyPublish.positionSeconds !== 1410, "Must not broadcast stale 1410s position");
  assert.equal(lobbyPublish.positionSeconds, 0, "Defaults to 0 before resume is resolved");

  // markReady should not have marked host ready while resumeReady is false
  assert.equal(readyCalls.includes(true), false, "Host must not mark ready before resumeReady is true");

  // Phase 3: Resume finishes resolving for S1E2: Host has history at 420s (e.g. 7 minutes in)
  publishedStates.length = 0;
  livePos = 420; // player sought to 420s
  render({
    hasStarted: false,
    resumeReady: true,
    resolvedStartSec: 420,
    episode: { season: 1, episode: 2 },
    durationSec: 1500,
  });

  // Now lobby seed should have broadcast positionSeconds: 420
  const seeded = publishedStates.find((s) => s.positionSeconds === 420);
  assert.ok(seeded, "Lobby seed should publish Host's resolved history timestamp (420s)");
  assert.equal(seeded.playing, false);

  // Ready should be marked
  assert.ok(readyCalls.includes(true), "Host should mark ready once resumeReady is true");

  // Phase 4: Room starts (hasStarted: true, playing: true)
  publishedStates.length = 0;
  render({
    hasStarted: true,
    resumeReady: true,
    resolvedStartSec: 420,
    episode: { season: 1, episode: 2 },
    durationSec: 1500,
  });

  // Heartbeat interval runs and ticks with position around 420
  assert.ok(intervalCb !== null, "Heartbeat interval runs when started");
  intervalCb!();
  const heartbeatState = publishedStates[publishedStates.length - 1];
  assert.equal(heartbeatState.positionSeconds, 420);
});

test("useRoomSync seeds 0 when Host has no playback history for episode", () => {
  let livePos = 0;
  const publishedStates: any[] = [];
  const refs: any[] = [];
  let refIndex = 0;
  const effects: { deps: any[] | undefined; cleanup: any }[] = [];
  let effectIndex = 0;

  const localExports: any = {};
  new Function("require", "exports", "window", syncCode)(
    (name: string) => {
      if (name.includes("player-utils")) return utilsExports;
      if (name.includes("playback-clock")) {
        return {
          getPlaybackPosition: () => livePos,
          getPlaybackBuffered: () => 10,
        };
      }
      return {
        useRef: (init: any) => {
          const index = refIndex++;
          if (refs[index] === undefined) refs[index] = { current: init };
          return refs[index];
        },
        useEffect: (fn: any, deps: any[]) => {
          const index = effectIndex++;
          const prev = effects[index];
          let changed = true;
          if (prev && prev.deps && deps) {
            changed = deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]));
          }
          if (changed) {
            if (prev?.cleanup && typeof prev.cleanup === "function") prev.cleanup();
            effects[index] = { deps, cleanup: fn() };
          }
        },
      };
    },
    localExports,
    {
      setInterval: () => 1,
      clearInterval: () => {},
      setTimeout: (cb: any) => cb(),
      clearTimeout: () => {},
    },
  );
  const { useRoomSync: hook } = localExports;

  refIndex = 0;
  effectIndex = 0;
  hook({
    inRoom: true,
    isHost: true,
    hasStarted: false,
    setHasStarted: () => {},
    selfFrameReadyRef: { current: false },
    resumeReady: true,
    resolvedStartSec: 0,
    roomSnapshot: {
      participants: [{ id: "host", ready: true }, { id: "guest1", ready: false }],
      started: false,
      hostClientId: "host",
    },
    clientId: "host",
    src: {
      url: "http://127.0.0.1:7000/play/ep2",
      meta: { id: "tt123", name: "Show" },
      episode: { season: 1, episode: 2 },
    },
    snap: {
      status: "paused",
      durationSec: 1500,
      rate: 1.0,
      buffering: false,
      videoWidth: 1920,
      videoHeight: 1080,
    },
    bridgeRef: { current: null },
    hostSourceRef: { current: null },
    guestPickRef: { current: false },
    publishState: (s: any) => publishedStates.push(s),
    onIncomingState: () => () => {},
    onIncomingCommand: () => () => {},
    markReady: () => {},
    suppressOutgoingFor: () => {},
    setForeignNotice: () => {},
  });

  const seeded = publishedStates.find((s) => s.positionSeconds === 0);
  assert.ok(seeded, "Lobby seed should publish 0s when host has no history");
});

test("Regression Test: Guest Episode 1 useRoomSync does not re-assert markReady(true) on episode reset and calls markReady(false) on unmount", () => {
  const localExports: any = {};
  const refs: any[] = [];
  const effects: any[] = [];
  let refIndex = 0;
  let effectIndex = 0;

  new Function("require", "exports", "window", syncCode)(
    (name: string) => {
      if (name.includes("player-utils")) return utilsExports;
      if (name === "react") {
        return {
          useRef: (init: any) => {
            const index = refIndex++;
            if (!refs[index]) refs[index] = { current: init };
            return refs[index];
          },
          useEffect: (fn: any, deps: any[]) => {
            const index = effectIndex++;
            const prev = effects[index];
            let changed = true;
            if (prev && prev.deps && deps) {
              changed = deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]));
            }
            if (changed) {
              if (prev?.cleanup && typeof prev.cleanup === "function") prev.cleanup();
              effects[index] = { deps, cleanup: fn() };
            }
          },
        };
      }
      return {
        getPlaybackPosition: () => 0,
        usePlaybackFlag: () => false,
        useSettings: () => ({ settings: {} }),
        isDifferentMedia: (a: any, b: any) => {
          if (!a || !b) return true;
          if (a.mediaId !== b.meta?.id) return true;
          const aSeason = a.episode?.season ?? null;
          const bSeason = b.episode?.season ?? null;
          const aEp = a.episode?.episode ?? null;
          const bEp = b.episode?.episode ?? null;
          return aSeason !== bSeason || aEp !== bEp;
        },
      };
    },
    localExports,
    {
      setInterval: () => 1,
      clearInterval: () => {},
      setTimeout: (cb: any) => cb(),
      clearTimeout: () => {},
    },
  );
  const { useRoomSync: hook } = localExports;

  const markReadyCalls: boolean[] = [];
  const markReady = (ready: boolean) => markReadyCalls.push(ready);
  const selfFrameReadyRef = { current: true };

  // Step 1: Guest is playing Episode 1 (hasStarted: true, selfFrameReady: true)
  refIndex = 0;
  effectIndex = 0;
  hook({
    inRoom: true,
    isHost: false,
    hasStarted: true,
    setHasStarted: () => {},
    selfFrameReadyRef,
    resumeReady: true,
    resolvedStartSec: 0,
    roomSnapshot: {
      participants: [{ id: "host", ready: true }, { id: "guest1", ready: true }],
      started: true,
      hostClientId: "host",
      syncState: {
        mediaId: "tt123",
        episode: { season: 1, episode: 1 },
      },
    },
    clientId: "guest1",
    src: {
      url: "http://127.0.0.1:7000/play/ep1",
      meta: { id: "tt123", name: "Show" },
      episode: { season: 1, episode: 1 },
    },
    snap: {
      status: "playing",
      durationSec: 1500,
      rate: 1.0,
      buffering: false,
      videoWidth: 1920,
      videoHeight: 1080,
    },
    bridgeRef: { current: null },
    hostSourceRef: { current: null },
    guestPickRef: { current: false },
    publishState: () => {},
    onIncomingState: () => () => {},
    onIncomingCommand: () => () => {},
    markReady,
    suppressOutgoingFor: () => {},
    setForeignNotice: () => {},
  });

  markReadyCalls.length = 0;

  // Step 2: Host advances to Episode 2 -> room reset (started: false, guest1.ready = false)
  // Re-render guest's Episode 1 PlayerView before it gets unmounted
  refIndex = 0;
  effectIndex = 0;
  hook({
    inRoom: true,
    isHost: false,
    hasStarted: true,
    setHasStarted: () => {},
    selfFrameReadyRef,
    resumeReady: true,
    resolvedStartSec: 0,
    roomSnapshot: {
      participants: [{ id: "host", ready: true }, { id: "guest1", ready: false }],
      started: false,
      hostClientId: "host",
      syncState: null,
    },
    clientId: "guest1",
    src: {
      url: "http://127.0.0.1:7000/play/ep1",
      meta: { id: "tt123", name: "Show" },
      episode: { season: 1, episode: 1 },
    },
    snap: {
      status: "playing",
      durationSec: 1500,
      rate: 1.0,
      buffering: false,
      videoWidth: 1920,
      videoHeight: 1080,
    },
    bridgeRef: { current: null },
    hostSourceRef: { current: null },
    guestPickRef: { current: false },
    publishState: () => {},
    onIncomingState: () => () => {},
    onIncomingCommand: () => () => {},
    markReady,
    suppressOutgoingFor: () => {},
    setForeignNotice: () => {},
  });

  // Verify: guest Episode 1 should NOT call markReady(true)
  assert.equal(
    markReadyCalls.includes(true),
    false,
    "Guest Episode 1 PlayerView must not re-assert markReady(true) when room resets readiness",
  );

  // Step 3: PlayerView unmounts -> run all effect cleanups
  markReadyCalls.length = 0;
  for (const eff of effects) {
    if (eff?.cleanup && typeof eff.cleanup === "function") {
      eff.cleanup();
    }
  }

  // Verify: unmount must call markReady(false)
  assert.ok(
    markReadyCalls.includes(false),
    "Guest PlayerView unmount must call markReady(false)",
  );

  // Step 4: Mid-play joining guest on Episode 2 (hasStarted: true, selfFrameReadyRef.current: false)
  // must still emit markReady(true) once the first frame decodes.
  markReadyCalls.length = 0;
  effects.length = 0;
  const ep2FrameReadyRef = { current: false };
  refIndex = 0;
  effectIndex = 0;
  hook({
    inRoom: true,
    isHost: false,
    hasStarted: true,
    setHasStarted: () => {},
    selfFrameReadyRef: ep2FrameReadyRef,
    resumeReady: true,
    resolvedStartSec: 0,
    roomSnapshot: {
      participants: [{ id: "host", ready: true }, { id: "guest1", ready: false }],
      started: true,
      hostClientId: "host",
      syncState: {
        mediaId: "tt123",
        episode: { season: 1, episode: 2 },
      },
    },
    clientId: "guest1",
    src: {
      url: "http://127.0.0.1:7000/play/ep2",
      meta: { id: "tt123", name: "Show" },
      episode: { season: 1, episode: 2 },
    },
    snap: {
      status: "paused",
      durationSec: 1500,
      rate: 1.0,
      buffering: false,
      videoWidth: 1920,
      videoHeight: 1080,
      firstFrameReady: true,
    },
    bridgeRef: { current: null },
    hostSourceRef: { current: null },
    guestPickRef: { current: false },
    publishState: () => {},
    onIncomingState: () => () => {},
    onIncomingCommand: () => () => {},
    markReady,
    suppressOutgoingFor: () => {},
    setForeignNotice: () => {},
  });

  assert.equal(ep2FrameReadyRef.current, true, "Mid-play joining guest must set selfFrameReadyRef.current = true on first frame");
  assert.ok(
    markReadyCalls.includes(true),
    "Mid-play joining guest must call markReady(true) once first frame is ready",
  );
});

test("worker Room handleInvite resets started, syncState, and peer readiness", () => {
  const storageMap = new Map();
  const mockStorage = {
    get: async () => new Map(),
    put: (k: string, v: any) => storageMap.set(k, v),
    delete: (k: string) => storageMap.delete(k),
  };
  const mockState = {
    storage: mockStorage,
    getWebSockets: () => [],
    blockConcurrencyWhile: (fn: any) => fn(),
    acceptWebSocket: () => {},
  };
  const room = new Room(mockState);
  room.started = true;
  room.syncState = { mediaId: "tt123", positionSeconds: 100, playing: true };
  const s1: any = { send: () => {}, close: () => {}, serializeAttachment: () => {} };
  const s2: any = { send: () => {}, close: () => {}, serializeAttachment: () => {} };
  const p1 = { clientId: "host", name: "Host", ready: true, socket: s1 };
  const p2 = { clientId: "guest", name: "Guest", ready: true, socket: s2 };
  room.peers.set(s1, p1);
  room.peers.set(s2, p2);

  const broadcasts: any[] = [];
  room.broadcast = (msg: any) => broadcasts.push(msg);

  room.handleInvite(s1, {
    invite: {
      mediaId: "tt123",
      mediaType: "series",
      episode: { season: 1, episode: 2 },
    },
  });

  assert.equal(room.started, false, "Room.started must be reset to false on invite");
  assert.equal(room.syncState, null, "Room.syncState must be cleared on invite");
  assert.equal(p1.ready, false, "Host peer.ready must be reset to false");
  assert.equal(p2.ready, false, "Guest peer.ready must be reset to false");
  assert.ok(
    broadcasts.some((b) => b.t === "started" && b.started === false),
    "Must broadcast started: false on invite",
  );
  assert.ok(
    broadcasts.some((b) => b.t === "participant-ready" && b.clientId === "guest" && b.ready === false),
    "Must broadcast guest readiness reset on invite",
  );
});

test("AvatarDock does not keep dock surfaced or dim avatars when hasStarted is true and guest ready is false", () => {
  const dockSource = readFileSync(new URL("../src/components/player/avatar-dock.tsx", import.meta.url), "utf8");
  const dockCode = ts.transpileModule(dockSource, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.React,
    },
  }).outputText;

  const mockReact = {
    createElement: (type: any, props: any, ...children: any[]) => ({ type, props: { ...props, children } }),
    useState: (v: any) => [v, () => {}],
    useEffect: () => {},
  };

  const dockExports: any = {};
  new Function("require", "exports", "React", dockCode)(
    (name: string) => {
      if (name === "react") return mockReact;
      if (name === "lucide-react") return { Crown: "Crown", DoorOpen: "DoorOpen", Pause: "Pause", WifiOff: "WifiOff" };
      if (name.includes("colors")) return { nameColor: () => "#ff0000" };
      if (name.includes("use-self-identity")) return { useSelfIdentity: () => ({ avatar: null, color: null }) };
      if (name.includes("i18n")) return { useT: () => (s: string) => s };
      return {};
    },
    dockExports,
    mockReact,
  );

  const { AvatarDock } = dockExports;

  const participants = [
    { id: "host", name: "Host", joinedAt: 1000, ready: true },
    { id: "guest", name: "Guest", joinedAt: 1000, ready: false },
  ];
  const presenceMap = new Map([["guest", Date.now()]]);
  const participantLocations = new Map([["guest", { kind: "player" }]]);

  // Case 1: Active playback (hasStarted: true, visible: false, guest ready: false)
  // For the Host (selfId: "host"):
  const renderedPlaying = AvatarDock({
    participants,
    selfId: "host",
    hostId: "host",
    syncState: { playing: true, updatedBy: "host" },
    visible: false,
    presenceMap,
    participantLocations,
    now: Date.now(),
    hasStarted: true,
  });

  assert.ok(
    renderedPlaying.props.className.includes("opacity-0"),
    "AvatarDock must hide (opacity-0) during active playback even if guest ready is false",
  );
  assert.equal(
    renderedPlaying.props.className.includes("opacity-100"),
    false,
    "AvatarDock must not be forced to opacity-100 during active playback",
  );

  // Case 2: Pre-roll Lobby (hasStarted: false, visible: false, guest ready: false)
  // For the Host (selfId: "host"):
  const renderedLobby = AvatarDock({
    participants,
    selfId: "host",
    hostId: "host",
    syncState: { playing: false, updatedBy: "host" },
    visible: false,
    presenceMap,
    participantLocations,
    now: Date.now(),
    hasStarted: false,
  });

  assert.ok(
    renderedLobby.props.className.includes("opacity-100"),
    "AvatarDock must surface (opacity-100) in lobby when guest is not ready",
  );
});

test("useRoomSync re-asserts markReady(true) during active playback on same media when self.ready is false", () => {
  const localExports: any = {};
  const refs: any[] = [];
  const effects: any[] = [];
  let refIndex = 0;
  let effectIndex = 0;

  new Function("require", "exports", "window", syncCode)(
    (name: string) => {
      if (name.includes("player-utils")) return utilsExports;
      if (name === "react") {
        return {
          useRef: (init: any) => {
            const index = refIndex++;
            if (!refs[index]) refs[index] = { current: init };
            return refs[index];
          },
          useEffect: (fn: any, deps: any[]) => {
            const index = effectIndex++;
            const prev = effects[index];
            let changed = true;
            if (prev && prev.deps && deps) {
              changed = deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]));
            }
            if (changed) {
              if (prev?.cleanup && typeof prev.cleanup === "function") prev.cleanup();
              effects[index] = { deps, cleanup: fn() };
            }
          },
        };
      }
      return {
        getPlaybackPosition: () => 100,
        usePlaybackFlag: () => false,
        useSettings: () => ({ settings: {} }),
        isDifferentMedia: (a: any, b: any) => {
          if (!a || !b) return true;
          if (a.mediaId !== b.meta?.id) return true;
          const aSeason = a.episode?.season ?? null;
          const bSeason = b.episode?.season ?? null;
          const aEp = a.episode?.episode ?? null;
          const bEp = b.episode?.episode ?? null;
          return aSeason !== bSeason || aEp !== bEp;
        },
      };
    },
    localExports,
    {
      setInterval: () => 1,
      clearInterval: () => {},
      setTimeout: (cb: any) => cb(),
      clearTimeout: () => {},
    },
  );
  const { useRoomSync: hook } = localExports;

  const markReadyCalls: boolean[] = [];
  const markReady = (ready: boolean) => markReadyCalls.push(ready);
  const selfFrameReadyRef = { current: true };

  // Guest is already playing on Episode 1 (hasStarted: true, selfFrameReady: true)
  // But due to reconnect or host claim, snapshot shows guest1.ready === false
  refIndex = 0;
  effectIndex = 0;
  hook({
    inRoom: true,
    isHost: false,
    hasStarted: true,
    setHasStarted: () => {},
    selfFrameReadyRef,
    resumeReady: true,
    resolvedStartSec: 0,
    roomSnapshot: {
      participants: [{ id: "host", ready: true }, { id: "guest1", ready: false }],
      started: true,
      hostClientId: "host",
      syncState: {
        mediaId: "tt123",
        episode: { season: 1, episode: 1 },
      },
    },
    clientId: "guest1",
    src: {
      url: "http://127.0.0.1:7000/play/ep1",
      meta: { id: "tt123", name: "Show" },
      episode: { season: 1, episode: 1 },
    },
    snap: {
      status: "playing",
      durationSec: 1500,
      rate: 1.0,
      buffering: false,
      videoWidth: 1920,
      videoHeight: 1080,
    },
    bridgeRef: { current: null },
    hostSourceRef: { current: null },
    guestPickRef: { current: false },
    publishState: () => {},
    onIncomingState: () => () => {},
    onIncomingCommand: () => () => {},
    markReady,
    suppressOutgoingFor: () => {},
    setForeignNotice: () => {},
  });

  assert.ok(
    markReadyCalls.includes(true),
    "Guest must re-assert markReady(true) during active playback on matching media if self.ready is false",
  );
});

test("Issue 2: Host explicit seek to 0 clears resolvedStartSec fallback across lobby seed, play, and guest command", () => {
  let livePos = 454;
  let resumeReady = true;
  let resolvedStartSec = 454;
  let snapPos = 454;
  const publishedStates: any[] = [];
  const hostSeekCalls: number[] = [];
  let incomingCmdCb: ((from: string, cmd: any) => void) | null = null;
  const refs: any[] = [];
  const effects: { deps: any[] | undefined; cleanup: any }[] = [];
  let refIndex = 0;
  let effectIndex = 0;

  const localExports: any = {};
  new Function("require", "exports", "window", syncCode)(
    (name: string) => {
      if (name.includes("player-utils")) return utilsExports;
      if (name.includes("playback-clock")) {
        return {
          getPlaybackPosition: () => livePos,
          getPlaybackBuffered: () => 10,
        };
      }
      return {
        useRef: (init: any) => refs[refIndex++] ?? (refs[refIndex - 1] = { current: init }),
        useEffect: (fn: any, deps?: any[]) => {
          const index = effectIndex++;
          const prev = effects[index];
          const changed =
            !prev ||
            !deps ||
            !prev.deps ||
            deps.length !== prev.deps.length ||
            deps.some((d, i) => !Object.is(d, prev.deps[i]));
          if (changed) {
            if (typeof prev?.cleanup === "function") prev.cleanup();
            effects[index] = { deps, cleanup: fn() };
          }
        },
      };
    },
    localExports,
    {
      setInterval: () => 1,
      clearInterval: () => {},
      setTimeout: (cb: any) => cb(),
      clearTimeout: () => {},
    },
  );
  const { useRoomSync: hook } = localExports;

  const mockBridge = {
    seek: (p: number) => {
      hostSeekCalls.push(p);
      livePos = p;
      snapPos = p;
    },
    setRate: () => {},
    play: async () => {},
    pause: () => {},
  };

  let explicitSeekCallbackCount = 0;
  const render = (hasStarted: boolean) => {
    refIndex = 0;
    effectIndex = 0;
    return hook({
      inRoom: true,
      isHost: true,
      hasStarted,
      setHasStarted: () => {},
      selfFrameReadyRef: { current: true },
      resumeReady,
      resolvedStartSec,
      roomSnapshot: {
        participants: [{ id: "host", ready: true }, { id: "guest1", ready: true }],
        started: hasStarted,
        hostClientId: "host",
      },
      clientId: "host",
      src: { url: "http://127.0.0.1:7000/play/ep4", meta: { id: "tt123" }, episode: { season: 1, episode: 4 } },
      snap: {
        status: "paused",
        durationSec: 2800,
        positionSec: snapPos,
        rate: 1.0,
        buffering: false,
        firstFrameReady: true,
      },
      bridgeRef: { current: mockBridge },
      hostSourceRef: { current: null },
      guestPickRef: { current: false },
      publishState: (s: any) => publishedStates.push(s),
      onIncomingState: () => () => {},
      onIncomingCommand: (cb: any) => { incomingCmdCb = cb; return () => {}; },
      markReady: () => {},
      suppressOutgoingFor: () => {},
      setForeignNotice: () => {},
      onHostExplicitSeek: () => {
        explicitSeekCallbackCount++;
        resolvedStartSec = 0;
      },
    });
  };

  // Lobby seeds initial resume timestamp 454
  const api = render(false);
  assert.equal(publishedStates.at(-1)?.positionSeconds, 454);

  // Host explicitly seeks to 0 while paused in lobby
  publishedStates.length = 0;
  livePos = 0;
  snapPos = 0;
  api.notifyHostSeek(0);
  assert.equal(explicitSeekCallbackCount, 1);
  assert.equal(publishedStates.at(-1)?.positionSeconds, 0);

  // Re-render lobby effect with snap.positionSec === 0 and even stale resolvedStartSec
  publishedStates.length = 0;
  resolvedStartSec = 454;
  render(false);
  assert.ok(
    publishedStates.every((s) => s.positionSeconds === 0),
    `Lobby seed must not snap back to 454 after explicit seek to 0 (got ${JSON.stringify(publishedStates)})`,
  );

  // Host starts playback from 0 (publishHostStateNow with no explicit positionSeconds)
  publishedStates.length = 0;
  api.notifyHostPlayPause(true);
  assert.equal(publishedStates.at(-1)?.positionSeconds, 0);

  // Guest command seek to 0 on Host clears fallback too
  resolvedStartSec = 454;
  livePos = 454;
  snapPos = 454;
  incomingCmdCb!("guest1", { action: "seek", positionSeconds: 0, seq: 2 });
  assert.equal(hostSeekCalls.at(-1), 0);
  assert.equal(resolvedStartSec, 0);
  assert.equal(publishedStates.at(-1)?.positionSeconds, 0);
});

test("Issue 2: Duplicate guest seeks for the same target within 300ms are collapsed", () => {
  const seekCalls: number[] = [];
  let incomingCb: ((s: any) => void) | null = null;
  const refs: any[] = [];
  const effects: { deps: any[] | undefined; cleanup: any }[] = [];
  let refIndex = 0;
  let effectIndex = 0;

  const localExports: any = {};
  new Function("require", "exports", "window", syncCode)(
    (name: string) => {
      if (name.includes("player-utils")) return utilsExports;
      if (name.includes("playback-clock")) {
        return { getPlaybackPosition: () => 0, getPlaybackBuffered: () => 10 };
      }
      return {
        useRef: (init: any) => refs[refIndex++] ?? (refs[refIndex - 1] = { current: init }),
        useEffect: (fn: any, deps?: any[]) => {
          const index = effectIndex++;
          const prev = effects[index];
          const changed =
            !prev ||
            !deps ||
            !prev.deps ||
            deps.length !== prev.deps.length ||
            deps.some((d, i) => !Object.is(d, prev.deps[i]));
          if (changed) {
            if (typeof prev?.cleanup === "function") prev.cleanup();
            effects[index] = { deps, cleanup: fn() };
          }
        },
      };
    },
    localExports,
    { setInterval: () => 1, clearInterval: () => {}, setTimeout: (cb: any) => cb(), clearTimeout: () => {} },
  );
  const { useRoomSync: hook } = localExports;

  const mockBridge = {
    seek: (p: number) => seekCalls.push(p),
    setRate: () => {},
    play: async () => {},
    pause: () => {},
  };

  hook({
    inRoom: true,
    isHost: false,
    hasStarted: false,
    setHasStarted: () => {},
    selfFrameReadyRef: { current: true },
    roomSnapshot: {
      participants: [{ id: "host", ready: true }, { id: "guest1", ready: true }],
      started: false,
      hostClientId: "host",
      syncState: {
        mediaId: "tt123",
        positionSeconds: 140.417,
        playing: false,
        updatedAt: Date.now(),
        updatedBy: "host",
      },
    },
    clientId: "guest1",
    src: { url: "http://127.0.0.1:7000/play/ep3", meta: { id: "tt123" } },
    snap: { status: "paused", durationSec: 2800, rate: 1.0, buffering: false, firstFrameReady: true },
    bridgeRef: { current: mockBridge },
    hostSourceRef: { current: null },
    guestPickRef: { current: false },
    publishState: () => {},
    onIncomingState: (cb: any) => { incomingCb = cb; return () => {}; },
    onIncomingCommand: () => () => {},
    markReady: () => {},
    suppressOutgoingFor: () => {},
    setForeignNotice: () => {},
  });

  // Lobby effect already issued one seek to 140.417; an immediate duplicate incoming-state must collapse.
  incomingCb!({
    mediaId: "tt123",
    positionSeconds: 140.417,
    playing: false,
    updatedAt: Date.now(),
    updatedBy: "host",
    doSeek: true,
  });
  assert.deepEqual(seekCalls, [140.417]);
});

test("Regression: 10s stall burst of stale frames coalesces within 80ms without rewinding or slowing", () => {
  let livePos = 110.0;
  let incomingCb: ((s: any) => void) | null = null;
  const seekCalls: number[] = [];
  const rateCalls: number[] = [];
  const speedFeedbacks: Array<{ rate: number; reason?: string }> = [];
  const timers = new Map<number, () => void>();
  let nextTimerId = 1;

  const mockBridge = {
    seek: (p: number) => seekCalls.push(p),
    setRate: (r: number) => rateCalls.push(r),
    play: async () => {},
    pause: () => {},
  };

  let refIndex = 0;
  const refs: any[] = [];
  const localExports: any = {};
  const origNow = Date.now;
  let mockNow = 500_000;
  Date.now = () => mockNow;
  try {
    new Function("require", "exports", "window", syncCode)(
      (name: string) => {
        if (name.includes("player-utils")) return utilsExports;
        if (name.includes("playback-clock")) {
          return {
            getPlaybackPosition: () => livePos,
            getPlaybackBuffered: () => 20,
          };
        }
        return {
          useRef: (init: any) => refs[refIndex++] ?? (refs[refIndex - 1] = { current: init }),
          useEffect: (fn: any) => fn(),
        };
      },
      localExports,
      {
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: (cb: () => void) => {
          const id = nextTimerId++;
          timers.set(id, cb);
          return id;
        },
        clearTimeout: (id: number) => {
          timers.delete(id);
        },
      },
    );

    const { useRoomSync: hook } = localExports;
    hook({
      inRoom: true,
      isHost: false,
      hasStarted: true,
      setHasStarted: () => {},
      selfFrameReadyRef: { current: true },
      roomSnapshot: {
        participants: [{ id: "host" }, { id: "guest" }],
        started: true,
        hostClientId: "host",
        syncState: {
          mediaId: "tt123",
          positionSeconds: 109.6,
          playing: true,
          updatedAt: mockNow,
          updatedBy: "host",
          speed: 1,
        },
      },
      clientId: "guest",
      src: { meta: { id: "tt123" } },
      snap: { status: "playing", durationSec: 5000, rate: 1.0, buffering: false, firstFrameReady: true },
      bridgeRef: { current: mockBridge },
      hostSourceRef: { current: null },
      guestPickRef: { current: false },
      publishState: () => {},
      onIncomingState: (cb: any) => {
        incomingCb = cb;
        return () => {};
      },
      onIncomingCommand: () => () => {},
      markReady: () => {},
      suppressOutgoingFor: () => {},
      setForeignNotice: () => {},
      onSpeedFeedback: (rate: number, reason?: string) => speedFeedbacks.push({ rate, reason }),
      syncSettings: { togetherSlowOnDesync: true, togetherRewindThresholdSec: 4.0 },
    });

    // Clear initial sync seek
    seekCalls.length = 0;
    rateCalls.length = 0;
    livePos = 110.0;

    // Simulate a 10s stall where 5 frames (100.7s .. 110.0s) arrive in a 12ms burst with uncalibrated updatedAt
    const burst = [100.7, 102.7, 105.0, 107.5, 110.0];
    burst.forEach((pos, idx) => {
      mockNow += 3;
      incomingCb!({
        mediaId: "tt123",
        positionSeconds: pos,
        playing: true,
        updatedAt: mockNow,
        updatedBy: "host",
        speed: 1,
      });
      assert.equal(seekCalls.length, 0, `burst frame ${idx} must coalesce without seeking`);
    });

    // Flush the single coalesced 80ms timer
    mockNow += 80;
    const pending = Array.from(timers.values());
    timers.clear();
    for (const cb of pending) {
      cb();
    }

    assert.equal(seekCalls.length, 0, "TCP stall burst must not trigger rewind or forward seeks");
    assert.equal(rateCalls.length, 0, "TCP stall burst must not trigger slowdown");
    assert.equal(speedFeedbacks.length, 0, "No speed HUD popup during sync");
  } finally {
    Date.now = origNow;
  }
});

test("Regression: transient 2s spike is ignored, sustained 3s ahead drift uses 0.98x pure resample silently, and 1.25x preserves pitch with manual popup", () => {
  let livePos = 100.0;
  let incomingCb: ((s: any) => void) | null = null;
  const rateCalls: Array<{ rate: number; opts?: any }> = [];
  const speedFeedbacks: Array<{ rate: number; reason?: string }> = [];
  const snapObj = { status: "playing", durationSec: 5000, rate: 1.0, buffering: false, firstFrameReady: true };
  let rateRefInstance: { current: any } | null = null;

  const mockBridge = {
    seek: () => {},
    setRate: (r: number, opts?: any) => {
      rateCalls.push({ rate: r, opts });
      snapObj.rate = r;
      if (rateRefInstance) rateRefInstance.current = r;
    },
    play: async () => {},
    pause: () => {},
  };

  let refIndex = 0;
  const refs: any[] = [];
  const localExports: any = {};
  const origNow = Date.now;
  let mockNow = 600_000;
  Date.now = () => mockNow;
  try {
    new Function("require", "exports", "window", syncCode)(
      (name: string) => {
        if (name.includes("player-utils")) return utilsExports;
        if (name.includes("playback-clock")) {
          return { getPlaybackPosition: () => livePos, getPlaybackBuffered: () => 20 };
        }
        return {
          useRef: (init: any) => {
            if (!refs[refIndex]) {
              const r = { current: init };
              if (init === 1.0 && !rateRefInstance) rateRefInstance = r;
              refs[refIndex] = r;
            }
            return refs[refIndex++];
          },
          useEffect: (fn: any) => fn(),
        };
      },
      localExports,
      {
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: (cb: () => void) => {
          cb();
          return 1;
        },
        clearTimeout: () => {},
      },
    );

    const { useRoomSync: hook } = localExports;
    hook({
      inRoom: true,
      isHost: false,
      hasStarted: true,
      setHasStarted: () => {},
      selfFrameReadyRef: { current: true },
      roomSnapshot: {
        participants: [{ id: "host" }, { id: "guest" }],
        started: true,
        hostClientId: "host",
        syncState: {
          mediaId: "tt123",
          positionSeconds: 99.6,
          playing: true,
          updatedAt: mockNow,
          updatedBy: "host",
          speed: 1,
        },
      },
      clientId: "guest",
      src: { meta: { id: "tt123" } },
      snap: snapObj,
      bridgeRef: { current: mockBridge },
      hostSourceRef: { current: null },
      guestPickRef: { current: false },
      publishState: () => {},
      onIncomingState: (cb: any) => {
        incomingCb = cb;
        return () => {};
      },
      onIncomingCommand: () => () => {},
      markReady: () => {},
      suppressOutgoingFor: () => {},
      setForeignNotice: () => {},
      onSpeedFeedback: (rate: number, reason?: string) => speedFeedbacks.push({ rate, reason }),
      syncSettings: { togetherSlowOnDesync: true, togetherRewindThresholdSec: 4.0 },
    });

    // Clear initial-sync call before asserting drift-driven rate changes
    rateCalls.length = 0;
    speedFeedbacks.length = 0;

    // 1. Transient 2.2s spike followed by return to 0.2s -> ignored
    livePos = 102.2;
    mockNow += 1000;
    incomingCb!({
      mediaId: "tt123",
      positionSeconds: 100.0,
      playing: true,
      updatedAt: mockNow,
      updatedBy: "host",
      speed: 1,
    });
    assert.equal(rateCalls.length, 0);

    livePos = 101.2;
    mockNow += 1000;
    incomingCb!({
      mediaId: "tt123",
      positionSeconds: 101.0,
      playing: true,
      updatedAt: mockNow,
      updatedBy: "host",
      speed: 1,
    });
    assert.equal(rateCalls.length, 0);

    // 2. Sustained 2.2s ahead drift across >= 3000ms
    livePos = 104.2;
    mockNow += 1000;
    incomingCb!({
      mediaId: "tt123",
      positionSeconds: 102.0,
      playing: true,
      updatedAt: mockNow,
      updatedBy: "host",
      speed: 1,
    });
    assert.equal(rateCalls.length, 0);

    mockNow += 1500;
    livePos = 105.7;
    incomingCb!({
      mediaId: "tt123",
      positionSeconds: 103.5,
      playing: true,
      updatedAt: mockNow,
      updatedBy: "host",
      speed: 1,
    });
    assert.equal(rateCalls.length, 0);

    mockNow += 1600;
    livePos = 107.3;
    incomingCb!({
      mediaId: "tt123",
      positionSeconds: 105.1,
      playing: true,
      updatedAt: mockNow,
      updatedBy: "host",
      speed: 1,
    });
    assert.equal(rateCalls.length, 1);
    assert.equal(Math.round(rateCalls[0].rate * 100) / 100, 0.98);
    assert.deepEqual(rateCalls[0].opts, { preservePitch: false });
    assert.equal(speedFeedbacks.length, 0, "Auto sync slowdown must NOT trigger speed HUD popup");

    // 3. Converges back -> restores 1.0x with preservePitch: true silently
    mockNow += 1000;
    livePos = 106.1;
    incomingCb!({
      mediaId: "tt123",
      positionSeconds: 106.1,
      playing: true,
      updatedAt: mockNow,
      updatedBy: "host",
      speed: 1,
    });
    assert.equal(rateCalls.length, 2);
    assert.equal(rateCalls[1].rate, 1);
    assert.deepEqual(rateCalls[1].opts, { preservePitch: true });
    assert.equal(speedFeedbacks.length, 0, "Auto sync restore must NOT trigger speed HUD popup");

    // 4. Host manually changes room speed to 1.25x -> triggers "manual" popup and preserves pitch on slowdown
    mockNow += 1000;
    livePos = 107.1;
    incomingCb!({
      mediaId: "tt123",
      positionSeconds: 107.1,
      playing: true,
      updatedAt: mockNow,
      updatedBy: "host",
      speed: 1.25,
    });
    assert.equal(rateCalls.length, 3);
    assert.equal(rateCalls[2].rate, 1.25);
    assert.deepEqual(rateCalls[2].opts, { preservePitch: true });
    assert.deepEqual(speedFeedbacks, [{ rate: 1.25, reason: "manual" }]);

    // Sustained ahead drift while room base speed is 1.25x -> slows to 1.25 * 0.98 while keeping preservePitch: true
    livePos = 110.5;
    mockNow += 1000;
    incomingCb!({
      mediaId: "tt123",
      positionSeconds: 108.3,
      playing: true,
      updatedAt: mockNow,
      updatedBy: "host",
      speed: 1.25,
    });
    mockNow += 3100;
    livePos = 114.375;
    incomingCb!({
      mediaId: "tt123",
      positionSeconds: 112.175,
      playing: true,
      updatedAt: mockNow,
      updatedBy: "host",
      speed: 1.25,
    });
    assert.equal(rateCalls.length, 4);
    assert.ok(Math.abs(rateCalls[3].rate - 1.225) < 0.001);
    assert.deepEqual(rateCalls[3].opts, { preservePitch: true });
  } finally {
    Date.now = origNow;
  }
});

test("Regression: TogetherClient min-delay localizeStateClock restores 9.3s stale burst age and recordPong rejects outlier RTT and preserves lastRtt", () => {
  const clientSource = readFileSync(
    new URL("../src/lib/together/client.ts", import.meta.url),
    "utf8",
  ).replace(/import\.meta\.env\?\.DEV/g, "false");
  const clientCode = ts.transpileModule(clientSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;

  const clientExports: any = {};
  const origNow = Date.now;
  let mockNow = 1_000_000;
  Date.now = () => mockNow;
  try {
    new Function("require", "exports", "Date", clientCode)(
      (name: string) => {
        if (name.includes("protocol")) return { WT_PROTO: 2 };
        if (name.includes("client-types")) return { diagnoseRelayFailure: () => null };
        return {};
      },
      clientExports,
      { now: () => mockNow },
    );
    const { TogetherClient } = clientExports;
    const client = new TogetherClient("wss://pub.harbor.site", "guest1", "Guest");

    // 1. Calibrate RTT at 200ms -> relayOffset = +1000ms, lastRtt = 200ms
    (client as any).pingSentAt = mockNow - 200;
    (client as any).recordPong(mockNow - 100 + 1000);
    assert.equal((client as any).relayOffset, 1000);
    assert.equal((client as any).lastRtt, 200);

    // 2. Outlier 5000ms RTT pong with 3s shifted server clock must NOT overwrite relayOffset OR lastRtt
    mockNow += 15_000;
    (client as any).pingSentAt = mockNow - 5000;
    (client as any).recordPong(mockNow - 2500 + 4000);
    assert.equal((client as any).relayOffset, 1000, "5000ms RTT outlier must not pollute relayOffset");
    assert.equal((client as any).lastRtt, 200, "5000ms RTT outlier must not overwrite lastRtt");

    // 3. Normal host heartbeat establishes minHostOffset
    const hostBase = 2_000_000;
    const state1: any = {
      mediaId: "tt123",
      positionSeconds: 100,
      playing: true,
      updatedAt: hostBase,
      updatedBy: "host1",
      speed: 1,
    };
    (client as any).localizeStateClock(state1, mockNow + 1000, true);
    assert.equal(state1.updatedAt, mockNow);

    // 4. 9.3s later, a queued stale packet arrives with fresh srvAt = mockNow + 9300 + 1000
    mockNow += 9300;
    const staleState: any = {
      mediaId: "tt123",
      positionSeconds: 101,
      playing: true,
      updatedAt: hostBase + 1000,
      updatedBy: "host1",
      speed: 1,
    };
    (client as any).localizeStateClock(staleState, mockNow + 1000, true);
    const recoveredAge = mockNow - staleState.updatedAt;
    assert.ok(
      recoveredAge >= 8200 && recoveredAge <= 8400,
      `expected ~8300ms age, got ${recoveredAge}`,
    );
  } finally {
    Date.now = origNow;
  }
});

test("Regression: worker Room handleState separates raw host clock window from baseline RTT compensation", () => {
  const storageMap = new Map();
  const mockStorage = {
    get: async () => new Map(),
    put: (k: string, v: any) => storageMap.set(k, v),
    delete: (k: string) => storageMap.delete(k),
  };
  const mockState = {
    storage: mockStorage,
    getWebSockets: () => [],
    blockConcurrencyWhile: (fn: any) => fn(),
    acceptWebSocket: () => {},
  };

  const origNow = Date.now;
  let mockNow = 2_000_000;
  Date.now = () => mockNow;
  try {
    const room = new Room(mockState);
    const s1: any = { send: () => {}, close: () => {}, serializeAttachment: () => {} };
    room.handleHello(s1, { clientId: "peer1", name: "HostUser" });

    // Normal state at mockNow = 2_000_000, rtt = 200ms -> srvAt = mockNow - 100
    const hostTs0 = 5_000_000;
    room.handleState(s1, {
      t: "state",
      state: { mediaId: "tt123", positionSeconds: 100, playing: true, updatedAt: hostTs0, updatedBy: "peer1" },
      rtt: 200,
    });
    assert.equal(room.syncState.srvAt, mockNow - 100);
    assert.equal(room.syncState.updatedAt, hostTs0);

    // Outlier rtt=5000ms arrives on a normal packet 1s later -> minRtt remains 200ms, no -900ms poisoning
    mockNow += 1000;
    room.handleState(s1, {
      t: "state",
      state: { mediaId: "tt123", positionSeconds: 101, playing: true, updatedAt: hostTs0 + 1000, updatedBy: "peer1" },
      rtt: 5000,
    });
    assert.equal(room.syncState.srvAt, mockNow - 100, "Outlier rtt must not poison hostClockWindow");

    // 8s later, a queued burst frame from hostTs0 + 2000 arrives
    mockNow += 8000;
    room.handleState(s1, {
      t: "state",
      state: { mediaId: "tt123", positionSeconds: 102, playing: true, updatedAt: hostTs0 + 2000, updatedBy: "peer1" },
      rtt: 200,
    });
    assert.equal(room.syncState.updatedAt, hostTs0 + 2000, "Original host updatedAt must remain intact");
    assert.equal(mockNow - room.syncState.srvAt, 7100, "Burst frame srvAt must reflect 7.1s queuing age");
  } finally {
    Date.now = origNow;
  }
});

test("Regression: mpv rate controller serializes rapid changes, restores speed=1 before pitch-correction on reset, and parses custom mpv pitch options", async () => {
  const { createMpvRateController, hasCustomAudioPitchCorrection } = await import("../src/lib/player/mpv-rate.ts");
  assert.equal(hasCustomAudioPitchCorrection("audio-pitch-correction=no"), true);
  assert.equal(hasCustomAudioPitchCorrection("  audio-pitch-correction   no  "), true);
  assert.equal(hasCustomAudioPitchCorrection("--audio-pitch-correction"), true);
  assert.equal(hasCustomAudioPitchCorrection("# audio-pitch-correction=no\n// audio-pitch-correction=yes"), false);

  const ops: Array<{ name: string; value: unknown }> = [];
  const ctrl = createMpvRateController(async (name, value) => {
    await new Promise((r) => setTimeout(r, 4));
    ops.push({ name, value });
  });

  // Rapid fire: 0.98 pure resample -> 1.0 restore -> 0.98 pure resample -> 1.0 restore
  await Promise.all([
    ctrl.setRate(0.98, { preservePitch: false }),
    ctrl.setRate(1, { preservePitch: true }),
    ctrl.setRate(0.98, { preservePitch: false }),
    ctrl.setRate(1, { preservePitch: true }),
  ]);
  assert.deepEqual(ops, [
    { name: "audio-pitch-correction", value: false },
    { name: "speed", value: 0.98 },
    { name: "speed", value: 1 },
    { name: "audio-pitch-correction", value: true },
  ]);

  // Reset from active 0.98x pure resample restores speed=1 BEFORE audio-pitch-correction=true
  ops.length = 0;
  await ctrl.setRate(0.98, { preservePitch: false });
  ops.length = 0;
  const speedWasReset = await ctrl.reset({ restoreNative: true, resetSpeedToOne: true });
  assert.equal(speedWasReset, true);
  assert.deepEqual(ops, [
    { name: "speed", value: 1 },
    { name: "audio-pitch-correction", value: true },
  ]);

  // Failed pitch restoration keeps pitchSuppressed intact so subsequent reset retries
  let failPitchRestore = true;
  const retryOps: Array<{ name: string; value: unknown }> = [];
  const retryCtrl = createMpvRateController(async (name, value) => {
    if (failPitchRestore && name === "audio-pitch-correction" && value === true) {
      throw new Error("ipc busy");
    }
    retryOps.push({ name, value });
  });
  await retryCtrl.setRate(0.98, { preservePitch: false });
  retryOps.length = 0;
  await retryCtrl.reset({ restoreNative: true, resetSpeedToOne: true });
  assert.deepEqual(retryOps, [{ name: "speed", value: 1 }]);
  failPitchRestore = false;
  retryOps.length = 0;
  await retryCtrl.reset({ restoreNative: true, resetSpeedToOne: true });
  assert.deepEqual(retryOps, [
    { name: "speed", value: 1 },
    { name: "audio-pitch-correction", value: true },
  ]);
});

test("Regression: host slowdown requires >= 2 fresh guest reports and does not advance on 1 stale report across multiple ticks", () => {
  let livePos = 102.2;
  let intervalCb: (() => void) | null = null;
  let incomingCmdCb: ((from: string, cmd: any) => void) | null = null;
  const rateCalls: number[] = [];
  const snapObj = { status: "playing", durationSec: 1000, rate: 1.0, buffering: false };

  const origNow = Date.now;
  let mockNow = 300_000;
  Date.now = () => mockNow;
  try {
    const localExports: any = {};
    new Function("require", "exports", "window", syncCode)(
      (name: string) => {
        if (name.includes("player-utils")) return utilsExports;
        if (name.includes("playback-clock")) {
          return { getPlaybackPosition: () => livePos, getPlaybackBuffered: () => 10 };
        }
        return {
          useRef: (init: any) => ({ current: init }),
          useEffect: (fn: any) => fn(),
        };
      },
      localExports,
      {
        setInterval: (cb: any) => { intervalCb = cb; return 1; },
        clearInterval: () => {},
        setTimeout: (cb: any) => cb(),
        clearTimeout: () => {},
      },
    );

    localExports.useRoomSync({
      inRoom: true,
      isHost: true,
      hasStarted: true,
      setHasStarted: () => {},
      selfFrameReadyRef: { current: true },
      roomSnapshot: {
        participants: [{ id: "host" }, { id: "guest1" }],
        started: true,
      },
      clientId: "host",
      src: { meta: { id: "tt123" } },
      snap: snapObj,
      bridgeRef: {
        current: {
          seek: () => {},
          setRate: (r: number) => rateCalls.push(r),
          play: async () => {},
          pause: () => {},
        },
      },
      hostSourceRef: { current: null },
      guestPickRef: { current: false },
      publishState: () => {},
      onIncomingState: () => () => {},
      onIncomingCommand: (cb: any) => { incomingCmdCb = cb; return () => {}; },
      markReady: () => {},
      suppressOutgoingFor: () => {},
      setForeignNotice: () => {},
      syncSettings: { togetherSlowOnDesync: true, togetherRewindThresholdSec: 4.0 },
    });

    // Only ONE guest report arrives at t=0 (2.2s behind)
    incomingCmdCb!("guest1", {
      action: "report",
      positionSeconds: 100.0,
      playing: true,
      buffering: false,
      mediaId: "tt123",
      updatedAt: mockNow,
    });
    for (let i = 0; i < 4; i++) {
      mockNow += 1000;
      livePos += 1.0;
      intervalCb!();
    }
    assert.equal(rateCalls.length, 0, "Single stale guest report must never trigger host slowdown across ticks");
  } finally {
    Date.now = origNow;
  }
});

test("Regression: host manual speed change during guest slowdown hysteresis fires manual popup and recalculates rate immediately", () => {
  let livePos = 100.5;
  let incomingCb: ((s: any) => void) | null = null;
  const rateCalls: Array<{ rate: number; opts?: any }> = [];
  const speedFeedbacks: Array<{ rate: number; reason?: string }> = [];
  const snapObj = { status: "playing", durationSec: 5000, rate: 1.0, buffering: false, firstFrameReady: true };
  let rateRefInstance: { current: any } | null = null;

  const mockBridge = {
    seek: () => {},
    setRate: (r: number, opts?: any) => {
      rateCalls.push({ rate: r, opts });
      snapObj.rate = r;
      if (rateRefInstance) rateRefInstance.current = r;
    },
    play: async () => {},
    pause: () => {},
  };

  let refIndex = 0;
  const refs: any[] = [];
  const localExports: any = {};
  const origNow = Date.now;
  let mockNow = 700_000;
  Date.now = () => mockNow;
  try {
    new Function("require", "exports", "window", syncCode)(
      (name: string) => {
        if (name.includes("player-utils")) return utilsExports;
        if (name.includes("playback-clock")) {
          return { getPlaybackPosition: () => livePos, getPlaybackBuffered: () => 20 };
        }
        return {
          useRef: (init: any) => {
            if (!refs[refIndex]) {
              const r = { current: init };
              if (init === 1.0 && !rateRefInstance) rateRefInstance = r;
              refs[refIndex] = r;
            }
            return refs[refIndex++];
          },
          useEffect: (fn: any) => fn(),
        };
      },
      localExports,
      {
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: (cb: () => void) => { cb(); return 1; },
        clearTimeout: () => {},
      },
    );

    localExports.useRoomSync({
      inRoom: true,
      isHost: false,
      hasStarted: true,
      setHasStarted: () => {},
      selfFrameReadyRef: { current: true },
      roomSnapshot: {
        participants: [{ id: "host" }, { id: "guest" }],
        started: true,
        hostClientId: "host",
        syncState: {
          mediaId: "tt123",
          positionSeconds: 99.6,
          playing: true,
          updatedAt: mockNow,
          updatedBy: "host",
          speed: 1,
        },
      },
      clientId: "guest",
      src: { meta: { id: "tt123" } },
      snap: snapObj,
      bridgeRef: { current: mockBridge },
      hostSourceRef: { current: null },
      guestPickRef: { current: false },
      publishState: () => {},
      onIncomingState: (cb: any) => { incomingCb = cb; return () => {}; },
      onIncomingCommand: () => () => {},
      markReady: () => {},
      suppressOutgoingFor: () => {},
      setForeignNotice: () => {},
      onSpeedFeedback: (rate: number, reason?: string) => speedFeedbacks.push({ rate, reason }),
      syncSettings: { togetherSlowOnDesync: true, togetherRewindThresholdSec: 4.0 },
    });

    rateCalls.length = 0;
    speedFeedbacks.length = 0;

    // Enter 0.98x slowdown via sustained +2.0s ahead drift
    livePos = 102.0;
    mockNow += 1000;
    incomingCb!({ mediaId: "tt123", positionSeconds: 100.0, playing: true, updatedAt: mockNow, updatedBy: "host", speed: 1 });
    livePos = 105.1;
    mockNow += 3100;
    incomingCb!({ mediaId: "tt123", positionSeconds: 103.1, playing: true, updatedAt: mockNow, updatedBy: "host", speed: 1 });
    assert.equal(rateCalls.length, 1);
    assert.equal(Math.round(rateCalls[0].rate * 100) / 100, 0.98);

    // Drift narrows into the 0.15s..1.5s hysteresis band (+0.8s ahead), while host switches room speed to 1.25x
    mockNow += 1000;
    livePos = 104.9;
    incomingCb!({ mediaId: "tt123", positionSeconds: 104.1, playing: true, updatedAt: mockNow, updatedBy: "host", speed: 1.25 });
    assert.equal(rateCalls.length, 2);
    assert.ok(Math.abs(rateCalls[1].rate - 1.225) < 0.001, "Slowdown rate updates immediately to 1.25 * 0.98");
    assert.deepEqual(rateCalls[1].opts, { preservePitch: true });
    assert.deepEqual(speedFeedbacks, [{ rate: 1.25, reason: "manual" }]);
  } finally {
    Date.now = origNow;
  }
});

test("Regression: paused guest with missed doSeek hard-seeks after sustained drift and leaving room restores base rate", () => {
  let livePos = 50.0;
  let incomingCb: ((s: any) => void) | null = null;
  const seekCalls: number[] = [];
  const rateCalls: number[] = [];
  let rateRefInstance: { current: any } | null = null;
  const snapObj = { status: "paused", durationSec: 5000, rate: 1.0, buffering: false, firstFrameReady: true };
  const mockBridge = {
    seek: (p: number) => {
      seekCalls.push(p);
      livePos = p;
    },
    setRate: (r: number) => {
      rateCalls.push(r);
      snapObj.rate = r;
      if (rateRefInstance) rateRefInstance.current = r;
    },
    play: async () => {},
    pause: () => {},
  };

  let refIndex = 0;
  const refs: any[] = [];
  const effects: Array<{ deps: any[]; cleanup: any }> = [];
  let effectIndex = 0;
  const localExports: any = {};
  const origNow = Date.now;
  let mockNow = 800_000;
  Date.now = () => mockNow;
  try {
    new Function("require", "exports", "window", syncCode)(
      (name: string) => {
        if (name.includes("player-utils")) return utilsExports;
        if (name.includes("playback-clock")) {
          return { getPlaybackPosition: () => livePos, getPlaybackBuffered: () => 20 };
        }
        return {
          useRef: (init: any) => {
            if (!refs[refIndex]) {
              const r = { current: init };
              if (init === 1.0 && !rateRefInstance) rateRefInstance = r;
              refs[refIndex] = r;
            }
            return refs[refIndex++];
          },
          useEffect: (fn: any, deps: any[] = []) => {
            const idx = effectIndex++;
            const prev = effects[idx];
            const changed = !prev || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]));
            if (changed) {
              if (typeof prev?.cleanup === "function") prev.cleanup();
              effects[idx] = { deps, cleanup: fn() };
            }
          },
        };
      },
      localExports,
      {
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: (cb: () => void) => { cb(); return 1; },
        clearTimeout: () => {},
      },
    );

    const render = (inRoom: boolean, status: "paused" | "playing") => {
      snapObj.status = status;
      refIndex = 0;
      effectIndex = 0;
      localExports.useRoomSync({
        inRoom,
        isHost: false,
        hasStarted: true,
        setHasStarted: () => {},
        selfFrameReadyRef: { current: true },
        roomSnapshot: {
          participants: [{ id: "host" }, { id: "guest" }],
          started: true,
          hostClientId: "host",
          syncState: { mediaId: "tt123", positionSeconds: 50.0, playing: false, updatedAt: mockNow, updatedBy: "host", speed: 1 },
        },
        clientId: "guest",
        src: { url: "http://127.0.0.1:7000/play/ep1", meta: { id: "tt123" } },
        snap: snapObj,
        bridgeRef: { current: mockBridge },
        hostSourceRef: { current: null },
        guestPickRef: { current: false },
        publishState: () => {},
        onIncomingState: (cb: any) => { incomingCb = cb; return () => {}; },
        onIncomingCommand: () => () => {},
        markReady: () => {},
        suppressOutgoingFor: () => {},
        setForeignNotice: () => {},
        syncSettings: { togetherSlowOnDesync: true, togetherRewindThresholdSec: 4.0 },
      });
    };

    render(true, "paused");
    seekCalls.length = 0;
    // Wait out initial syncCatchUp 6s window while paused, then host sends non-doSeek paused heartbeats 20s away
    mockNow += 6500;
    incomingCb!({ mediaId: "tt123", positionSeconds: 70.0, playing: false, updatedAt: mockNow, updatedBy: "host", speed: 1 });
    assert.equal(seekCalls.length, 0);
    mockNow += 3100;
    incomingCb!({ mediaId: "tt123", positionSeconds: 70.0, playing: false, updatedAt: mockNow, updatedBy: "host", speed: 1 });
    assert.deepEqual(seekCalls, [70.0], "Paused guest must recover after sustained drift even without doSeek");

    // Enter playing slowdown (0.98x) after the 3s post-seek cooldown, then leave room -> must restore 1.0x
    render(true, "playing");
    rateCalls.length = 0;
    mockNow += 3500;
    livePos = 72.0;
    incomingCb!({ mediaId: "tt123", positionSeconds: 70.0, playing: true, updatedAt: mockNow, updatedBy: "host", speed: 1 });
    mockNow += 3100;
    livePos = 75.1;
    incomingCb!({ mediaId: "tt123", positionSeconds: 73.1, playing: true, updatedAt: mockNow, updatedBy: "host", speed: 1 });
    assert.equal(Math.round(rateCalls[0] * 100) / 100, 0.98);

    rateCalls.length = 0;
    render(false, "playing");
    assert.equal(rateCalls[rateCalls.length - 1], 1.0, "Leaving room during slowdown must restore base rate");
  } finally {
    Date.now = origNow;
  }
});

test("Regression: Dead Host (status ended) never broadcasts frozen position or accepts guest commands, and lobby seek to 0 does not re-broadcast stale pre-seek position", () => {
  const utilsSource = readFileSync(new URL("../src/views/player/player-utils.ts", import.meta.url), "utf8");
  const utilsCode = ts.transpileModule(utilsSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const utilsExports: any = {};
  new Function("require", "exports", utilsCode)(() => ({}), utilsExports);

  const syncSource = readFileSync(new URL("../src/views/player/hooks/use-room-sync.ts", import.meta.url), "utf8");
  const syncCode = ts.transpileModule(syncSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;

  const origNow = Date.now;
  let mockNow = 100_000;
  Date.now = () => mockNow;
  try {
    let livePos = 42.83;
    const published: any[] = [];
    const seekCalls: number[] = [];
    const playCalls: number[] = [];
    let incomingCmdCb: ((from: string, cmd: any) => void) | null = null;
    const mockBridge = {
      seek: (s: number) => {
        seekCalls.push(s);
      },
      play: () => {
        playCalls.push(1);
      },
      pause: () => {},
      setRate: () => {},
    };

    const refs: any[] = [];
    let refIndex = 0;
    const effects: Array<{ deps: any[]; cleanup?: any }> = [];
    let effectIndex = 0;
    const localExports: any = {};
    new Function("require", "exports", "window", syncCode)(
      (name: string) => {
        if (name.includes("player-utils")) return utilsExports;
        if (name.includes("playback-clock")) {
          return { getPlaybackPosition: () => livePos, getPlaybackBuffered: () => 20 };
        }
        return {
          useRef: (init: any) => {
            if (!refs[refIndex]) refs[refIndex] = { current: init };
            return refs[refIndex++];
          },
          useEffect: (fn: any, deps: any[] = []) => {
            const idx = effectIndex++;
            const prev = effects[idx];
            const changed = !prev || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]));
            if (changed) {
              if (typeof prev?.cleanup === "function") prev.cleanup();
              effects[idx] = { deps, cleanup: fn() };
            }
          },
        };
      },
      localExports,
      {
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: (cb: () => void) => {
          cb();
          return 1;
        },
        clearTimeout: () => {},
      },
    );

    const renderHost = (started: boolean, status: string, resolvedStartSec: number) => {
      refIndex = 0;
      effectIndex = 0;
      const snapObj: any = {
        status,
        positionSec: livePos,
        durationSec: 6996,
        playbackRate: 1,
        audioTracks: [],
        subtitleTracks: [],
      };
      return localExports.useRoomSync({
        inRoom: true,
        isHost: true,
        hasStarted: started,
        setHasStarted: () => {},
        selfFrameReadyRef: { current: true },
        roomSnapshot: {
          code: "ROOM01",
          participants: [{ id: "host" }, { id: "guest" }],
          started,
          hostClientId: "host",
          syncState: null,
        },
        clientId: "host",
        src: { url: "http://127.0.0.1:7000/play/movie", meta: { id: "tt39602215" } },
        snap: snapObj,
        bridgeRef: { current: mockBridge },
        hostSourceRef: { current: null },
        guestPickRef: { current: false },
        publishState: (state: any) => published.push(state),
        onIncomingState: () => () => {},
        onIncomingCommand: (cb: any) => {
          incomingCmdCb = cb;
          return () => {};
        },
        markReady: () => {},
        suppressOutgoingFor: () => {},
        setForeignNotice: () => {},
        resolvedStartSec,
      });
    };

    // 1. Lobby: Host has resume position 42.83s, then seeks to 0s and clears resolvedStartSec while mpv still reports 42.83s.
    const api1 = renderHost(false, "paused", 42.83);
    published.length = 0;
    api1.notifyHostSeek(0);
    assert.equal(published.length, 1);
    assert.equal(published[0].positionSeconds, 0);

    // Re-render with resolvedStartSec cleared to 0 while getPlaybackPosition() is still 42.83s.
    renderHost(false, "paused", 0);
    assert.equal(
      published.some((p) => p.positionSeconds > 1),
      false,
      "Lobby seed effect must not re-broadcast stale 42.83s after Host sought to 0s",
    );

    // 2. Active playback: Host enters status 'ended' at frozen 7.99s.
    livePos = 7.99;
    published.length = 0;
    const apiDead = renderHost(true, "ended", 0);
    apiDead.notifyHostPlayPause(true);
    assert.equal(published.length, 0, "Dead Host must not broadcast state");

    // Incoming guest seek/play commands while Host is 'ended' must be ignored.
    incomingCmdCb!("guest", { action: "seek", positionSeconds: 120 });
    incomingCmdCb!("guest", { action: "play", positionSeconds: 120 });
    assert.equal(seekCalls.length, 0, "Dead Host must ignore incoming guest seek commands");
    assert.equal(playCalls.length, 0, "Dead Host must ignore incoming guest play commands");
    assert.equal(published.length, 0, "Dead Host must not publish frozen position in response to commands");
  } finally {
    Date.now = origNow;
  }
});

test("Regression: useHostSource publishes initial lobby state when snap.status transitions from idle to paused", () => {
  const hostSourceCode = ts.transpileModule(
    readFileSync(new URL("../src/views/player/hooks/use-host-source.ts", import.meta.url), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
  ).outputText;

  const refs: any[] = [];
  let refIndex = 0;
  const effects: Array<{ deps: any[]; cleanup?: any }> = [];
  let effectIndex = 0;
  const localExports: any = {};
  new Function("require", "exports", hostSourceCode)(
    (name: string) => {
      if (name === "react") {
        return {
          useState: (init: any) => [typeof init === "function" ? init() : init, () => {}],
          useRef: (init: any) => {
            if (!refs[refIndex]) refs[refIndex] = { current: init };
            return refs[refIndex++];
          },
          useEffect: (fn: any, deps: any[] = []) => {
            const idx = effectIndex++;
            const prev = effects[idx];
            const changed = !prev || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]));
            if (changed) {
              if (typeof prev?.cleanup === "function") prev.cleanup();
              effects[idx] = { deps, cleanup: fn() };
            }
          },
        };
      }
      if (name.includes("playback-clock")) {
        return { getPlaybackPosition: () => 0 };
      }
      if (name.includes("source-descriptor")) {
        return {
          descriptorsEqual: (a: any, b: any) => JSON.stringify(a) === JSON.stringify(b),
          buildSourceDescriptor: () => ({ kind: "http", url: "http://example.test/movie.mkv" }),
        };
      }
      return {};
    },
    localExports,
  );

  const published: any[] = [];
  const render = (status: string) => {
    refIndex = 0;
    effectIndex = 0;
    localExports.useHostSource({
      inRoom: true,
      isHost: true,
      hasStarted: false,
      resumeReady: true,
      resolvedStartSec: 42,
      src: { url: "http://example.test/movie.mkv", meta: { id: "tt39602215", name: "Movie" } },
      snap: { status, durationSec: 6996, rate: 1 },
      guestPickRef: { current: false },
      publishState: (s: any) => published.push(s),
    });
  };

  render("idle");
  assert.equal(published.length, 0, "must not publish while status is idle");
  render("paused");
  assert.equal(published.length, 1, "must publish once status transitions from idle to paused");
  assert.equal(published[0].positionSeconds, 42);
});




