import { Play } from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type RefObject } from "react";
import { useAuth } from "@/lib/auth";
import { useT } from "@/lib/i18n";
import { listLocalCw, subscribeLocalCw, type LocalCwEntry } from "@/lib/local-cw";
import { manualWatchedLibraryItems, subscribeManualWatched } from "@/lib/manual-watched";
import { useSettings } from "@/lib/settings";
import {
  getLocalCache,
  hydrateLocalCache,
  subscribeSimklCache,
  type SimklCache,
} from "@/lib/simkl/activities";
import { useSimkl, useSimklSyncState } from "@/lib/simkl/provider";
import { library, subscribeLibraryItemWrites, type LibraryItem } from "@/lib/stremio";
import { subscribeWatchedFlag } from "@/lib/watched-flag";
import { useReportFeatured } from "./featured-context";
import {
  applyFilter,
  FilterBar,
  Grid,
  GroupedGrid,
  RefreshButton,
  SortControl,
  sortedGroups,
  type TypeKey,
  type WatchlistMerged,
} from "./shared";
import { buildWatchingBuckets } from "./watching-merge";

function sortSection(
  items: WatchlistMerged[],
  sort: "recent" | "title" | "year",
): WatchlistMerged[] {
  if (sort === "recent") return items;
  return sortedGroups(items, sort).flatMap((g) => g.items);
}

export function WatchingTab({ scrollRef }: { scrollRef?: RefObject<HTMLElement | null> }) {
  const t = useT();
  const { authKey } = useAuth();
  const { settings } = useSettings();
  const { isConnected: simklConnected, syncNow: syncSimklNow } = useSimkl();
  const simklSyncState = useSimklSyncState();
  const [simklCache, setSimklCache] = useState<SimklCache | null>(() =>
    simklConnected ? getLocalCache() : null,
  );
  const [stremio, setStremio] = useState<LibraryItem[]>([]);
  const [localCw, setLocalCw] = useState<LocalCwEntry[]>(() => listLocalCw());
  const [manualItems, setManualItems] = useState<LibraryItem[]>(() => manualWatchedLibraryItems());
  const [watchedFlagVer, setWatchedFlagVer] = useState(0);
  const [stremioLoading, setStremioLoading] = useState(Boolean(authKey));
  const [simklHydrating, setSimklHydrating] = useState(() => simklConnected && !getLocalCache());
  const [reloadKey, setReloadKey] = useState(0);

  const refresh = useCallback(() => {
    setReloadKey((k) => k + 1);
    if (simklConnected) void syncSimklNow().catch(() => {});
  }, [simklConnected, syncSimklNow]);

  useEffect(() => {
    if (!authKey) {
      setStremio([]);
      setStremioLoading(false);
      return;
    }
    let cancelled = false;
    setStremioLoading(true);
    library(authKey)
      .then((items) => {
        if (!cancelled) setStremio(items);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setStremioLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [authKey, reloadKey]);

  useEffect(() => {
    if (!simklConnected) {
      setSimklCache(null);
      setSimklHydrating(false);
      return;
    }
    let cancelled = false;
    const local = getLocalCache();
    setSimklCache(local);
    if (!local) {
      setSimklHydrating(true);
      void hydrateLocalCache()
        .then((hydrated) => {
          if (!cancelled && hydrated) setSimklCache(hydrated);
        })
        .catch(() => {})
        .finally(() => {
          if (!cancelled) setSimklHydrating(false);
        });
    } else {
      setSimklHydrating(false);
    }
    const unsub = subscribeSimklCache(() => {
      if (!cancelled) setSimklCache(getLocalCache());
    });
    return () => {
      cancelled = true;
      unsub();
    };
  }, [simklConnected]);

  useEffect(() => subscribeLocalCw(() => setLocalCw(listLocalCw())), []);
  useEffect(() => subscribeManualWatched(() => setManualItems(manualWatchedLibraryItems())), []);
  useEffect(() => subscribeWatchedFlag(() => setWatchedFlagVer((v) => v + 1)), []);
  useEffect(
    () =>
      subscribeLibraryItemWrites((updated) => {
        setStremio((prev) => {
          const idx = prev.findIndex((i) => i._id === updated._id);
          if (idx === -1) return [updated, ...prev];
          const next = [...prev];
          next[idx] = updated;
          return next;
        });
      }),
    [],
  );

  const buckets = useMemo(() => {
    void watchedFlagVer;
    return buildWatchingBuckets(simklCache, stremio, localCw, manualItems);
  }, [simklCache, stremio, localCw, manualItems, watchedFlagVer]);

  const [type, setType] = useState<TypeKey>("all");
  const [query, setQuery] = useState("");

  const totalCount = buckets.unwatched.length + buckets.caughtUp.length;
  const visibleUnwatched = useMemo(
    () => applyFilter(buckets.unwatched, type, query),
    [buckets.unwatched, type, query],
  );
  const visibleCaughtUp = useMemo(
    () => applyFilter(buckets.caughtUp, type, query),
    [buckets.caughtUp, type, query],
  );

  const featured = useMemo(
    () => [...visibleUnwatched, ...visibleCaughtUp].map((item) => item.meta),
    [visibleUnwatched, visibleCaughtUp],
  );
  useReportFeatured(featured);

  const groups = useMemo(() => {
    const out: Array<{ label: string; items: WatchlistMerged[] }> = [];
    if (visibleUnwatched.length > 0) {
      out.push({
        label: "New episodes",
        items: sortSection(visibleUnwatched, settings.librarySort),
      });
    }
    if (visibleCaughtUp.length > 0) {
      out.push({
        label: "Caught up",
        items: sortSection(visibleCaughtUp, settings.librarySort),
      });
    }
    return out;
  }, [visibleUnwatched, visibleCaughtUp, settings.librarySort]);

  const anySyncing = stremioLoading || simklHydrating || (simklConnected && simklSyncState.syncing);
  const counts = useMemo(() => ({ all: totalCount, movie: 0, series: totalCount }), [totalCount]);

  return (
    <section className="flex flex-col gap-4">
      {totalCount > 0 && (
        <FilterBar
          type={type}
          setType={setType}
          query={query}
          setQuery={setQuery}
          counts={counts}
          hideTypePills={true}
          trailing={<SortControl />}
        />
      )}
      <div className="flex items-center justify-between">
        <span className="text-[12px] text-ink-muted">
          {anySyncing && totalCount === 0
            ? t("Loading…")
            : totalCount === 1
              ? t("{n} show watching", { n: totalCount })
              : t("{n} shows watching", { n: totalCount })}
          {simklConnected && simklSyncState.syncing && totalCount > 0
            ? ` · ${t("Syncing Simkl…")}`
            : ""}
        </span>
        <RefreshButton onClick={refresh} spinning={anySyncing} />
      </div>

      {totalCount === 0 && anySyncing ? (
        <div className="flex flex-col gap-7" aria-hidden>
          <div className="flex flex-col gap-3">
            <div className="harbor-skel h-3 w-28 rounded bg-elevated/25" />
            <Grid>
              {Array.from({ length: 12 }).map((_, i) => (
                <div key={i} className="flex flex-col gap-2">
                  <div className="harbor-skel aspect-[2/3] rounded-xl bg-elevated/30" />
                  <div className="harbor-skel h-2.5 w-3/4 rounded bg-elevated/25" />
                </div>
              ))}
            </Grid>
          </div>
        </div>
      ) : totalCount === 0 && !anySyncing ? (
        <div className="flex flex-col items-center gap-3 rounded-2xl border border-dashed border-edge-soft bg-canvas/30 px-8 py-16 text-center">
          <Play size={28} strokeWidth={1.6} className="text-ink-subtle" />
          <h2 className="text-[16px] font-semibold text-ink">{t("Nothing in progress yet")}</h2>
          <p className="max-w-md text-[13px] leading-relaxed text-ink-muted">
            {t(
              "Shows you start watching on Simkl or in Harbor will show up here, split into new episodes and caught-up shows.",
            )}
          </p>
        </div>
      ) : groups.length === 0 && totalCount > 0 ? (
        <p className="rounded-2xl border border-dashed border-edge-soft bg-canvas/30 px-6 py-10 text-center text-[13px] text-ink-muted">
          {t("No matches for these filters.")}
        </p>
      ) : (
        groups.length > 0 && <GroupedGrid groups={groups} scrollRef={scrollRef} />
      )}
    </section>
  );
}
