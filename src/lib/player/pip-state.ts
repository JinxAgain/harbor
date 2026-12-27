import { useSyncExternalStore } from "react";
import { makeSafeTauriUnlisten } from "@/lib/tauri-unlisten";

export type ActivePipMode = "none" | "resize" | "detached";

export type PipTransitionInfo = {
  title?: string;
  subtitle?: string;
};

type PipTransport = {
  invoke: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
  listen: (event: string, handler: () => void) => Promise<() => void>;
};

// Matches/slightly exceeds PlayPicker's RESOLVE_TIMEOUT_MS (150s) so slow P2P/debrid
// resolutions do not prematurely drop transition continuity.
const TRANSITION_SAFETY_MS = 155_000;

let activeMode: ActivePipMode = "none";
let stateVersion = 0;
let transitioning = false;
let transitionTimer: ReturnType<typeof setTimeout> | null = null;
const subs = new Set<() => void>();
let listenersBound = false;
let syncInFlight: Promise<ActivePipMode> | null = null;
let testTransport: PipTransport | null = null;

function isTauri(): boolean {
  if (testTransport) return true;
  return (
    typeof window !== "undefined" && ("__TAURI__" in window || "__TAURI_INTERNALS__" in window)
  );
}

async function getTransport(): Promise<PipTransport> {
  if (testTransport) return testTransport;
  const [{ invoke }, { listen }] = await Promise.all([
    import("@tauri-apps/api/core"),
    import("@tauri-apps/api/event"),
  ]);
  return {
    invoke: (cmd, args) => invoke(cmd, args),
    listen: (event, handler) => listen(event, () => handler()),
  };
}

function emit(): void {
  for (const fn of subs) fn();
}

function setPipModeInternal(next: ActivePipMode): void {
  stateVersion += 1;
  if (activeMode === next) return;
  activeMode = next;
  emit();
}

function clearTransitionTimer(): void {
  if (transitionTimer !== null) {
    clearTimeout(transitionTimer);
    transitionTimer = null;
  }
}

export function getPipMode(): ActivePipMode {
  return activeMode;
}

export function isPipActive(): boolean {
  return activeMode !== "none";
}

export function isResizePipActive(): boolean {
  return activeMode === "resize";
}

export function isDetachedPipActive(): boolean {
  return activeMode === "detached";
}

export function isPipTransitioning(): boolean {
  return transitioning;
}

export function subscribePipMode(fn: () => void): () => void {
  subs.add(fn);
  return () => {
    subs.delete(fn);
  };
}

export function usePipState(): ActivePipMode {
  return useSyncExternalStore(subscribePipMode, getPipMode, getPipMode);
}

export function beginPipTransition(info?: PipTransitionInfo): ActivePipMode {
  if (activeMode === "none") return "none";
  transitioning = true;
  clearTransitionTimer();
  transitionTimer = setTimeout(() => {
    clearPipTransition();
  }, TRANSITION_SAFETY_MS);
  if (activeMode === "detached" && isTauri()) {
    void getTransport()
      .then((t) =>
        t.invoke("pip_window_set_transition", {
          payload: {
            active: true,
            title: info?.title ?? null,
            subtitle: info?.subtitle ?? null,
          },
        }),
      )
      .catch(() => {});
  }
  return activeMode;
}

export function clearPipTransition(): void {
  const wasTransitioning = transitioning;
  transitioning = false;
  clearTransitionTimer();
  if (wasTransitioning && activeMode === "detached" && isTauri()) {
    void getTransport()
      .then((t) =>
        t.invoke("pip_window_set_transition", {
          payload: { active: false, title: null, subtitle: null },
        }),
      )
      .catch(() => {});
  }
}

export function ensurePipListeners(): void {
  if (listenersBound || !isTauri()) return;
  listenersBound = true;
  void (async () => {
    const registered: Array<() => void> = [];
    try {
      const { listen } = await getTransport();
      const bind = async (event: string, handler: () => void) => {
        const off = makeSafeTauriUnlisten(await listen(event, handler));
        registered.push(off);
      };
      await bind("pip://entered", () => {
        setPipModeInternal("resize");
      });
      await bind("pip://exited", () => {
        if (activeMode === "resize") {
          clearPipTransition();
          setPipModeInternal("none");
        } else {
          stateVersion += 1;
        }
      });
      await bind("pip://detached-entered", () => {
        setPipModeInternal("detached");
      });
      await bind("pip://detached-exited", () => {
        if (activeMode === "detached") {
          clearPipTransition();
          setPipModeInternal("none");
        } else {
          stateVersion += 1;
        }
      });
      await bind("pip://detached-stop", () => {
        if (activeMode === "detached") {
          clearPipTransition();
          setPipModeInternal("none");
        } else {
          stateVersion += 1;
        }
      });
    } catch {
      for (const off of registered) off();
      listenersBound = false;
    }
  })();
}

export function syncPipStateFromNative(): Promise<ActivePipMode> {
  if (!isTauri()) return Promise.resolve(activeMode);
  ensurePipListeners();
  if (syncInFlight) return syncInFlight;
  const startedVersion = stateVersion;
  syncInFlight = (async () => {
    try {
      const { invoke } = await getTransport();
      const [detached, resize] = await Promise.all([
        invoke<boolean>("pip_window_active").catch(() => false),
        invoke<boolean>("window_pip_active").catch(() => false),
      ]);
      // Ignore stale sync responses if a local toggle or native event won the race.
      if (stateVersion !== startedVersion) return activeMode;
      const next: ActivePipMode = detached ? "detached" : resize ? "resize" : "none";
      setPipModeInternal(next);
      return next;
    } catch {
      return activeMode;
    } finally {
      syncInFlight = null;
    }
  })();
  return syncInFlight;
}

export async function enterResizePip(): Promise<void> {
  if (!isTauri()) return;
  ensurePipListeners();
  if (typeof document !== "undefined" && document.fullscreenElement) {
    await document.exitFullscreen().catch(() => {});
  }
  const { invoke } = await getTransport();
  await invoke("window_pip_enter");
  setPipModeInternal("resize");
}

export async function exitResizePip(): Promise<void> {
  clearPipTransition();
  if (activeMode === "resize") {
    setPipModeInternal("none");
  } else {
    stateVersion += 1;
  }
  if (!isTauri()) return;
  const { invoke } = await getTransport();
  await invoke("window_pip_exit");
}

export async function enterDetachedPip(): Promise<void> {
  if (!isTauri()) return;
  ensurePipListeners();
  if (typeof document !== "undefined" && document.fullscreenElement) {
    await document.exitFullscreen().catch(() => {});
  }
  const { invoke } = await getTransport();
  await invoke("pip_window_enter");
  setPipModeInternal("detached");
}

export async function exitDetachedPip(): Promise<void> {
  clearPipTransition();
  if (activeMode === "detached") {
    setPipModeInternal("none");
  } else {
    stateVersion += 1;
  }
  if (!isTauri()) return;
  const { invoke } = await getTransport();
  await invoke("pip_window_exit");
}

export async function exitAnyPip(): Promise<void> {
  const mode = activeMode;
  clearPipTransition();
  if (mode === "detached") {
    await exitDetachedPip();
  } else if (mode === "resize") {
    await exitResizePip();
  }
}

/** Shows, unminimizes, and focuses the main Harbor window when exiting detached PiP. */
export async function revealMainWindow(): Promise<void> {
  if (!isTauri()) return;
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    const w = getCurrentWindow();
    await w.show().catch(() => {});
    await w.unminimize().catch(() => {});
    await w.setFocus().catch(() => {});
  } catch {
    // Ignore window reveal failures on non-desktop/test runtimes.
  }
}

export function setPipTransportForTests(transport: PipTransport | null): void {
  testTransport = transport;
}

export function setPipModeForTests(mode: ActivePipMode): void {
  clearTransitionTimer();
  transitioning = false;
  setPipModeInternal(mode);
}

export function resetPipStateForTests(): void {
  clearTransitionTimer();
  transitioning = false;
  activeMode = "none";
  stateVersion = 0;
  subs.clear();
  listenersBound = false;
  syncInFlight = null;
  testTransport = null;
}
