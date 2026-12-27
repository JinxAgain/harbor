import { useSyncExternalStore } from "react";
import { makeSafeTauriUnlisten } from "@/lib/tauri-unlisten";

export type ActivePipMode = "none" | "resize" | "detached";

export type PipTransitionInfo = {
  title?: string;
  subtitle?: string;
};

const TRANSITION_SAFETY_MS = 60_000;

let activeMode: ActivePipMode = "none";
let transitioning = false;
let transitionTimer: ReturnType<typeof setTimeout> | null = null;
const subs = new Set<() => void>();
let listenersBound = false;
let syncInFlight: Promise<ActivePipMode> | null = null;

function isTauri(): boolean {
  return (
    typeof window !== "undefined" && ("__TAURI__" in window || "__TAURI_INTERNALS__" in window)
  );
}

function emit(): void {
  for (const fn of subs) fn();
}

function setPipModeInternal(next: ActivePipMode): void {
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
    transitioning = false;
    transitionTimer = null;
  }, TRANSITION_SAFETY_MS);
  if (activeMode === "detached" && isTauri()) {
    void import("@tauri-apps/api/core")
      .then(({ invoke }) =>
        invoke("pip_window_set_transition", {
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
    void import("@tauri-apps/api/core")
      .then(({ invoke }) =>
        invoke("pip_window_set_transition", {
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
    try {
      const { listen } = await import("@tauri-apps/api/event");
      makeSafeTauriUnlisten(
        await listen("pip://entered", () => {
          setPipModeInternal("resize");
        }),
      );
      makeSafeTauriUnlisten(
        await listen("pip://exited", () => {
          if (activeMode === "resize") {
            clearPipTransition();
            setPipModeInternal("none");
          }
        }),
      );
      makeSafeTauriUnlisten(
        await listen("pip://detached-entered", () => {
          setPipModeInternal("detached");
        }),
      );
      makeSafeTauriUnlisten(
        await listen("pip://detached-exited", () => {
          if (activeMode === "detached") {
            clearPipTransition();
            setPipModeInternal("none");
          }
        }),
      );
    } catch {
      listenersBound = false;
    }
  })();
}

export function syncPipStateFromNative(): Promise<ActivePipMode> {
  if (!isTauri()) return Promise.resolve(activeMode);
  ensurePipListeners();
  if (syncInFlight) return syncInFlight;
  syncInFlight = (async () => {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const [detached, resize] = await Promise.all([
        invoke<boolean>("pip_window_active").catch(() => false),
        invoke<boolean>("window_pip_active").catch(() => false),
      ]);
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
  ensurePipListeners();
  if (typeof document !== "undefined" && document.fullscreenElement) {
    await document.exitFullscreen().catch(() => {});
  }
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("window_pip_enter");
  setPipModeInternal("resize");
}

export async function exitResizePip(): Promise<void> {
  clearPipTransition();
  if (activeMode === "resize") {
    setPipModeInternal("none");
  }
  if (!isTauri()) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("window_pip_exit");
}

export async function enterDetachedPip(): Promise<void> {
  ensurePipListeners();
  if (typeof document !== "undefined" && document.fullscreenElement) {
    await document.exitFullscreen().catch(() => {});
  }
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("pip_window_enter");
  setPipModeInternal("detached");
}

export async function exitDetachedPip(): Promise<void> {
  clearPipTransition();
  if (activeMode === "detached") {
    setPipModeInternal("none");
  }
  if (!isTauri()) return;
  const { invoke } = await import("@tauri-apps/api/core");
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

export function setPipModeForTests(mode: ActivePipMode): void {
  clearTransitionTimer();
  transitioning = false;
  setPipModeInternal(mode);
}

export function resetPipStateForTests(): void {
  clearTransitionTimer();
  transitioning = false;
  activeMode = "none";
  subs.clear();
  listenersBound = false;
  syncInFlight = null;
}
