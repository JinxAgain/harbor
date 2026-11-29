import { useEffect } from "react";
import { useAuth } from "@/lib/auth";
import { library } from "@/lib/stremio";
import { fetchWatchlist } from "@/lib/trakt/watchlist";
import type { TraktItem } from "@/lib/trakt/types";
import { useTrakt } from "@/lib/trakt/provider";
import { getLocalCache, hydrateLocalCache, subscribeSimklCache } from "@/lib/simkl/activities";
import type { WatchlistStatus } from "@/lib/simkl/list-status";
import {
  buildSimklWatchlistFromCache,
  fetchWatchlist as fetchSimklWatchlist,
} from "@/lib/simkl/watchlist";
import { useSimkl } from "@/lib/simkl/provider";
import { normalizeMediaId } from "@/lib/library-id";
import { setWatchlistAggregate } from "@/lib/watchlist";

const STORE: { stremio: string[]; trakt: string[]; simkl: string[] } = {
  stremio: [],
  trakt: [],
  simkl: [],
};

function pushAggregate() {
  setWatchlistAggregate([...STORE.stremio, ...STORE.trakt, ...STORE.simkl]);
}

function collectSimklWatchlistIds(
  items: Awaited<ReturnType<typeof fetchSimklWatchlist>>,
): string[] {
  const ids: string[] = [];
  for (const it of items) {
    if (it.ids.imdb) ids.push(it.ids.imdb);
    if (it.ids.tmdb != null) {
      ids.push(it.type === "movie" ? `tmdb:movie:${it.ids.tmdb}` : `tmdb:tv:${it.ids.tmdb}`);
    }
    if (it.ids.tvdb != null) {
      ids.push(it.type === "movie" ? `tvdb:movie:${it.ids.tvdb}` : `tvdb:series:${it.ids.tvdb}`);
    }
    if (it.ids.kitsu != null) ids.push(`kitsu:${it.ids.kitsu}`);
    if (it.ids.mal != null) ids.push(`mal:${it.ids.mal}`);
    if (it.ids.anilist != null) ids.push(`anilist:${it.ids.anilist}`);
    if (it.ids.anidb != null) ids.push(`anidb:${it.ids.anidb}`);
  }
  return ids;
}

export function setStremioAggregate(ids: string[]): void {
  STORE.stremio = ids;
  pushAggregate();
}

export async function refreshWatchlistAggregates(
  authKey: string | null,
  traktConnected: boolean,
  simklConnected: boolean,
  isCurrent: () => boolean = () => true,
): Promise<TraktItem[]> {
  const jobs: Array<Promise<void>> = [];
  const nextStore = { ...STORE };
  if (authKey) {
    jobs.push(
      library(authKey)
        .then((items) => {
          if (!isCurrent()) return;
          const ids = new Set<string>();
          for (const i of items) {
            if (i.removed || i.temp) continue;
            if (!/^(?:tmdb|tvdb):\d+(?::\d+:\d+)?$/i.test(i._id)) ids.add(i._id);
            const norm = normalizeMediaId(i._id, i.type);
            if (norm) ids.add(norm);
          }
          nextStore.stremio = Array.from(ids);
        })
        .catch(() => {}),
    );
  } else {
    nextStore.stremio = [];
  }
  let traktItems: TraktItem[] = [];
  if (traktConnected) {
    jobs.push(
      fetchWatchlist()
        .then((items) => {
          if (!isCurrent()) return;
          traktItems = items;
          const ids: string[] = [];
          for (const t of items) {
            if (t.ids.imdb) ids.push(t.ids.imdb);
            if (t.ids.tmdb) {
              ids.push(t.type === "movie" ? `tmdb:movie:${t.ids.tmdb}` : `tmdb:tv:${t.ids.tmdb}`);
            }
          }
          nextStore.trakt = ids;
        })
        .catch(() => {}),
    );
  } else {
    nextStore.trakt = [];
  }
  if (simklConnected) {
    jobs.push(
      fetchSimklWatchlist()
        .then((items) => {
          if (!isCurrent()) return;
          nextStore.simkl = collectSimklWatchlistIds(items);
        })
        .catch(() => {}),
    );
  } else {
    nextStore.simkl = [];
  }
  await Promise.all(jobs);
  if (isCurrent()) {
    Object.assign(STORE, nextStore);
    pushAggregate();
  }
  return traktItems;
}

export function WatchlistSync() {
  const { authKey } = useAuth();
  const { isConnected: traktConnected } = useTrakt();
  const { isConnected: simklConnected, session: simklSession } = useSimkl();

  useEffect(() => {
    if (!authKey) {
      STORE.stremio = [];
      pushAggregate();
      return;
    }
    let cancelled = false;
    library(authKey)
      .then((items) => {
        if (cancelled) return;
        const ids = new Set<string>();
        for (const it of items) {
          if (it.removed || it.temp) continue;
          if (!/^(?:tmdb|tvdb):\d+(?::\d+:\d+)?$/i.test(it._id)) ids.add(it._id);
          const norm = normalizeMediaId(it._id, it.type);
          if (norm) ids.add(norm);
        }
        STORE.stremio = Array.from(ids);
        pushAggregate();
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [authKey]);

  useEffect(() => {
    if (!traktConnected) {
      STORE.trakt = [];
      pushAggregate();
      return;
    }
    let cancelled = false;
    fetchWatchlist()
      .then((items) => {
        if (cancelled) return;
        const ids: string[] = [];
        for (const t of items) {
          if (t.ids.imdb) ids.push(t.ids.imdb);
          if (t.ids.tmdb) {
            ids.push(t.type === "movie" ? `tmdb:movie:${t.ids.tmdb}` : `tmdb:tv:${t.ids.tmdb}`);
          }
        }
        STORE.trakt = ids;
        pushAggregate();
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [traktConnected]);

  useEffect(() => {
    if (!simklConnected) {
      STORE.simkl = [];
      pushAggregate();
      return;
    }
    let cancelled = false;
    const planStatuses = new Set<WatchlistStatus>(["plantowatch"]);
    const applySimklItems = (items: Awaited<ReturnType<typeof fetchSimklWatchlist>>) => {
      STORE.simkl = collectSimklWatchlistIds(items);
      pushAggregate();
    };

    const cached = getLocalCache();
    if (cached) {
      applySimklItems(buildSimklWatchlistFromCache(cached, planStatuses));
    } else {
      void hydrateLocalCache()
        .then((hydrated) => {
          if (cancelled || !hydrated) return;
          applySimklItems(buildSimklWatchlistFromCache(hydrated, planStatuses));
        })
        .catch(() => {});
    }

    fetchSimklWatchlist()
      .then((items) => {
        if (!cancelled) applySimklItems(items);
      })
      .catch(() => {});

    const unsub = subscribeSimklCache(() => {
      if (cancelled) return;
      const latest = getLocalCache();
      applySimklItems(latest ? buildSimklWatchlistFromCache(latest, planStatuses) : []);
    });

    return () => {
      cancelled = true;
      unsub();
    };
  }, [simklConnected, simklSession]);

  return null;
}
