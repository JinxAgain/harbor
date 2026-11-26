import { useEffect, useState } from "react";
import { getLocalCache, hydrateLocalCache, subscribeSimklCache } from "@/lib/simkl/activities";
import {
  buildSimklProgressFromCache,
  loadSimklProgress,
  simklWatchedForId,
  statusForId,
  type WatchlistStatus,
} from "@/lib/simkl/list-status";
import { fetchWatchedKeySet } from "@/lib/trakt/history";

export function useWatchedSets({
  traktConnected,
  simklConnected,
  imdbId,
  metaId,
}: {
  traktConnected: boolean;
  simklConnected: boolean;
  imdbId: string | null;
  metaId: string;
}): {
  traktWatched: Set<string>;
  simklWatched: Set<string>;
  simklStatus: WatchlistStatus | null;
} {
  const [traktWatched, setTraktWatched] = useState<Set<string>>(() => new Set());
  const [simklWatched, setSimklWatched] = useState<Set<string>>(() => new Set());
  const [simklStatus, setSimklStatus] = useState<WatchlistStatus | null>(null);

  useEffect(() => {
    if (!traktConnected) {
      setTraktWatched(new Set());
      return;
    }
    let cancelled = false;
    fetchWatchedKeySet()
      .then((set) => {
        if (!cancelled) setTraktWatched(set);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [traktConnected]);

  useEffect(() => {
    if (!simklConnected) {
      setSimklWatched(new Set());
      setSimklStatus(null);
      return;
    }
    let cancelled = false;
    const applyFromMemory = () => {
      if (cancelled) return false;
      const cached = getLocalCache();
      if (!cached) return false;
      const progress = buildSimklProgressFromCache(cached);
      setSimklWatched(simklWatchedForId(progress.watched, imdbId, metaId));
      const st =
        (imdbId ? statusForId(progress.statuses, imdbId) : null) ??
        statusForId(progress.statuses, metaId);
      setSimklStatus(st);
      return true;
    };

    if (!applyFromMemory()) {
      void hydrateLocalCache()
        .then((hydrated) => {
          if (cancelled || !hydrated) return;
          applyFromMemory();
        })
        .catch(() => {});
    }

    // Trigger at most one sync on mount/id change; subscriber updates only read memory.
    void loadSimklProgress()
      .then((progress) => {
        if (cancelled) return;
        setSimklWatched(simklWatchedForId(progress.watched, imdbId, metaId));
        const st =
          (imdbId ? statusForId(progress.statuses, imdbId) : null) ??
          statusForId(progress.statuses, metaId);
        setSimklStatus(st);
      })
      .catch(() => {});

    const unsub = subscribeSimklCache(() => {
      if (cancelled) return;
      const progress = buildSimklProgressFromCache(getLocalCache());
      setSimklWatched(simklWatchedForId(progress.watched, imdbId, metaId));
      const st =
        (imdbId ? statusForId(progress.statuses, imdbId) : null) ??
        statusForId(progress.statuses, metaId);
      setSimklStatus(st);
    });
    return () => {
      cancelled = true;
      unsub();
    };
  }, [simklConnected, imdbId, metaId]);

  return { traktWatched, simklWatched, simklStatus };
}
