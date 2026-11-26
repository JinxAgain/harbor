import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { subscribeSecretsReady } from "@/lib/secret-store";
import {
  clearLocalCache,
  getSimklSyncState,
  hydrateLocalCache,
  resetSyncState,
  subscribeSimklSyncState,
  syncWatchlistCache,
  type SimklSyncState,
} from "./activities";
import {
  completeAuthorization,
  pollForToken,
  requestPin,
  type PollHandle,
  type PollResult,
} from "./device-auth";
import { getSession, setSession, subscribeSession } from "./session";
import { stremioIdToSimklTarget } from "./ids";
import { addToHistory } from "./history";
import { armOnlineFlush, flushPendingWatches } from "./pending-sync";
import { recordWatchedFallback } from "./record-watched";
import { simklScrobble } from "./scrobble";
import type { SimklPin, SimklSession, SimklTarget } from "./types";

export type ConnectState =
  | { kind: "idle" }
  | { kind: "starting" }
  | { kind: "awaiting"; pin: SimklPin }
  | { kind: "expired" }
  | { kind: "error"; message: string }
  | { kind: "success"; session: SimklSession };

type WatchArgs = { metaId: string; episode?: { season: number; episode: number } };

type Value = {
  session: SimklSession | null;
  isConnected: boolean;
  username: string | null;
  connectState: ConnectState;
  syncState: SimklSyncState;
  syncNow: () => Promise<void>;
  forceFullResync: () => Promise<void>;
  beginConnect: () => Promise<void>;
  cancelConnect: () => void;
  disconnect: () => void;
  markWatched: (args: WatchArgs) => Promise<void>;
  resolveTarget: (
    metaId: string,
    episode?: { season: number; episode: number },
  ) => SimklTarget | null;
};

const Ctx = createContext<Value | null>(null);
const FOCUS_SYNC_MIN_GAP_MS = 120_000;

export function SimklProvider({ children }: { children: ReactNode }) {
  const [session, setLocalSession] = useState<SimklSession | null>(() => getSession());
  const [connectState, setConnectState] = useState<ConnectState>({ kind: "idle" });
  const syncState = useSyncExternalStore(
    subscribeSimklSyncState,
    getSimklSyncState,
    getSimklSyncState,
  );
  const pollHandleRef = useRef<PollHandle | null>(null);
  const lastBgSyncRef = useRef(0);

  useEffect(() => {
    const syncSession = () => setLocalSession(getSession());
    const unsubscribe = subscribeSession(syncSession);
    // Profile restoration can finish after render but before this subscription.
    syncSession();
    // The persisted store also loads after mount; re-read when it lands.
    const stopSecrets = subscribeSecretsReady(syncSession);
    return () => {
      stopSecrets();
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    return () => {
      pollHandleRef.current?.cancel();
    };
  }, []);

  useEffect(
    () =>
      armOnlineFlush({
        hasSession: () => getSession() != null,
        stopScrobble: (metaId, episode) => simklScrobble("stop", metaId, episode, 100),
        recordWatched: (metaId, episode, imdb) =>
          recordWatchedFallback(metaId, episode, imdb ? { imdb } : undefined),
      }),
    [],
  );

  useEffect(() => {
    if (!session) return;
    void flushPendingWatches().catch(() => {});
    let cancelled = false;
    lastBgSyncRef.current = Date.now();
    void hydrateLocalCache()
      .then(() => {
        if (!cancelled && getSession() === session) {
          return syncWatchlistCache();
        }
      })
      .catch(() => {});

    const onResume = () => {
      if (cancelled || getSession() !== session) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      const now = Date.now();
      if (now - lastBgSyncRef.current < FOCUS_SYNC_MIN_GAP_MS) return;
      lastBgSyncRef.current = now;
      void syncWatchlistCache().catch(() => {});
    };

    if (typeof window !== "undefined") {
      window.addEventListener("focus", onResume);
      document?.addEventListener?.("visibilitychange", onResume);
    }
    return () => {
      cancelled = true;
      if (typeof window !== "undefined") {
        window.removeEventListener("focus", onResume);
        document?.removeEventListener?.("visibilitychange", onResume);
      }
    };
  }, [session]);

  const syncNow = useCallback(async () => {
    if (!getSession()) return;
    lastBgSyncRef.current = Date.now();
    await syncWatchlistCache();
  }, []);

  const forceFullResync = useCallback(async () => {
    if (!getSession()) return;
    lastBgSyncRef.current = Date.now();
    await syncWatchlistCache({ forceFull: true });
  }, []);

  const beginConnect = useCallback(async () => {
    pollHandleRef.current?.cancel();
    setConnectState({ kind: "starting" });
    try {
      const pin = await requestPin();
      setConnectState({ kind: "awaiting", pin });
      const handle = pollForToken(pin, async (result: PollResult) => {
        if (pollHandleRef.current !== handle) return;
        if (result.kind === "authorized") {
          const final = await completeAuthorization(result.session);
          if (pollHandleRef.current !== handle) return;
          setConnectState({ kind: "success", session: final });
        } else if (result.kind === "expired") {
          setConnectState({ kind: "expired" });
        }
      });
      pollHandleRef.current = handle;
    } catch (e) {
      setConnectState({
        kind: "error",
        message: e instanceof Error ? e.message : "Failed to start authorization",
      });
    }
  }, []);

  const cancelConnect = useCallback(() => {
    pollHandleRef.current?.cancel();
    pollHandleRef.current = null;
    setConnectState({ kind: "idle" });
  }, []);

  const disconnect = useCallback(() => {
    pollHandleRef.current?.cancel();
    pollHandleRef.current = null;
    setSession(null);
    resetSyncState();
    clearLocalCache();
    setConnectState({ kind: "idle" });
  }, []);

  const resolveTarget = useCallback(
    (metaId: string, episode?: { season: number; episode: number }) => {
      const r = stremioIdToSimklTarget(metaId, episode);
      return r.ok ? r.target : null;
    },
    [],
  );

  const markWatched = useCallback(
    async (args: WatchArgs) => {
      const target = resolveTarget(args.metaId, args.episode);
      if (!target) return;
      if (!getSession()) return;
      await addToHistory(target, args.metaId);
    },
    [resolveTarget],
  );

  const value = useMemo<Value>(
    () => ({
      session,
      isConnected: !!session,
      username: session?.username ?? null,
      connectState,
      syncState,
      syncNow,
      forceFullResync,
      beginConnect,
      cancelConnect,
      disconnect,
      markWatched,
      resolveTarget,
    }),
    [
      session,
      connectState,
      syncState,
      syncNow,
      forceFullResync,
      beginConnect,
      cancelConnect,
      disconnect,
      markWatched,
      resolveTarget,
    ],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useSimkl(): Value {
  const v = useContext(Ctx);
  if (!v) throw new Error("useSimkl outside SimklProvider");
  return v;
}
