import { useEffect, useMemo, useState, type RefObject } from "react";
import { useSettings } from "@/lib/settings";
import { useT } from "@/lib/i18n";
import {
  getLocalCache,
  getSimklCacheCounts,
  hydrateLocalCache,
  simklItemIsMovie,
  simklItemPrimaryId,
  subscribeSimklCache,
  syncWatchlistCache,
  type SimklCacheItem,
  type SimklCache,
} from "@/lib/simkl/activities";
import { useSimkl, useSimklSyncState } from "@/lib/simkl/provider";
import {
  groupAnimeByFranchise,
  enhanceGroupsWithRelations,
  type AnimeFranchise,
  formatYearRange,
} from "@/lib/simkl/anime-grouping";
import type { Meta } from "@/lib/cinemeta";
import {
  FilterBar,
  GroupedGrid,
  parseTs,
  RefreshButton,
  SortControl,
  sortedGroups,
  type TypeKey,
  type WatchlistMerged,
  countByType,
  applyFilter,
} from "./shared";
import { useReportFeatured } from "./featured-context";

const STATUS_LABELS: Record<string, string> = {
  watching: "Watching",
  plantowatch: "Plan to Watch",
  completed: "Completed",
  hold: "On Hold",
  dropped: "Dropped",
};

function isAnimeLikeItem(item: SimklCacheItem): boolean {
  if (item.type === "anime") return true;
  if (item.type === "movie") {
    return (
      item.ids?.mal != null ||
      item.ids?.kitsu != null ||
      item.ids?.anilist != null ||
      item.ids?.anidb != null
    );
  }
  return false;
}

function cacheItemToMeta(item: SimklCacheItem): Meta {
  return {
    id: simklItemPrimaryId(item),
    type: simklItemIsMovie(item) ? "movie" : "series",
    name: item.title || "Unknown Title",
    releaseInfo: item.year ? String(item.year) : undefined,
    poster: item.poster ? `https://simkl.in/posters/${item.poster}_m.jpg` : undefined,
  };
}

export function SimklTab({ scrollRef }: { scrollRef?: RefObject<HTMLElement | null> }) {
  const tr = useT();
  const { settings } = useSettings();
  const { syncNow } = useSimkl();
  const syncState = useSimklSyncState();
  const [cache, setCache] = useState<SimklCache | null>(() => getLocalCache());
  const [status, setStatus] = useState<"loading" | "ready" | "error">(() =>
    getLocalCache() ? "ready" : "loading",
  );
  const [subTab, setSubTab] = useState<"movies" | "shows" | "anime">("movies");
  const [enhancedFranchises, setEnhancedFranchises] = useState<AnimeFranchise[]>([]);

  const syncFranchises = useMemo(() => {
    if (!cache || subTab !== "anime") return [];
    return groupAnimeByFranchise(Object.values(cache.items).filter(isAnimeLikeItem));
  }, [cache, subTab]);

  useEffect(() => {
    if (subTab !== "anime" || syncFranchises.length === 0) {
      setEnhancedFranchises([]);
      return;
    }

    setEnhancedFranchises(syncFranchises);

    let cancelled = false;
    enhanceGroupsWithRelations(syncFranchises)
      .then((enhanced) => {
        if (cancelled) return;
        setEnhancedFranchises(enhanced);
      })
      .catch((err) => {
        console.error("Failed to enhance groups with relations:", err);
      });

    return () => {
      cancelled = true;
    };
  }, [subTab, syncFranchises]);

  useEffect(() => {
    let cancelled = false;

    const refreshFromMemory = () => {
      if (cancelled) return;
      const latest = getLocalCache();
      setCache(latest);
      if (latest) setStatus("ready");
    };

    const initial = getLocalCache();
    if (initial) {
      setCache(initial);
      setStatus("ready");
    } else {
      setStatus("loading");
      void hydrateLocalCache().then((hydrated) => {
        if (cancelled || !hydrated) return;
        setCache(hydrated);
        setStatus("ready");
      });
    }

    const unsub = subscribeSimklCache(refreshFromMemory);

    if (!initial?.lastSync) {
      syncWatchlistCache()
        .then((updated) => {
          if (cancelled) return;
          setCache(updated);
          setStatus("ready");
        })
        .catch(() => {
          if (!cancelled && !getLocalCache()) setStatus("error");
        });
    }

    return () => {
      cancelled = true;
      unsub();
    };
  }, []);

  const allowedStatuses = useMemo(() => {
    if (subTab === "movies") {
      return ["plantowatch", "completed", "dropped"] as const;
    }
    return ["watching", "plantowatch", "completed", "hold", "dropped"] as const;
  }, [subTab]);

  const [statusFilter, setStatusFilter] = useState<string>("plantowatch");

  useEffect(() => {
    if (!(allowedStatuses as readonly string[]).includes(statusFilter)) {
      setStatusFilter(allowedStatuses[0]);
    }
  }, [subTab, allowedStatuses, statusFilter]);

  useEffect(() => {
    scrollRef?.current?.scrollTo({ top: 0 });
  }, [subTab, statusFilter, scrollRef]);

  const activeFranchises = enhancedFranchises.length > 0 ? enhancedFranchises : syncFranchises;

  const statusCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    if (!cache) return counts;

    if (subTab === "anime") {
      for (const franchise of activeFranchises) {
        const statuses = new Set(franchise.items.map((i) => i.status));
        for (const st of statuses) {
          counts[st] = (counts[st] ?? 0) + 1;
        }
      }
      return counts;
    }

    if (subTab === "movies") {
      for (const item of Object.values(cache.items)) {
        if (item.type !== "movie" || isAnimeLikeItem(item)) continue;
        counts[item.status] = (counts[item.status] ?? 0) + 1;
      }
      return counts;
    }

    for (const item of Object.values(cache.items)) {
      if (item.type !== "show") continue;
      counts[item.status] = (counts[item.status] ?? 0) + 1;
    }
    return counts;
  }, [cache, subTab, activeFranchises]);

  const [type, setType] = useState<TypeKey>("all");
  const [query, setQuery] = useState("");

  const filteredItems = useMemo<WatchlistMerged[]>(() => {
    if (!cache) return [];

    if (subTab === "anime") {
      return activeFranchises
        .filter((franchise) => franchise.items.some((item) => item.status === statusFilter))
        .map((franchise) => {
          const matching = franchise.items.filter((item) => item.status === statusFilter);
          const representativeItem = (() => {
            const pool = matching.length > 0 ? matching : franchise.items;
            const sorted = [...pool].sort((a, b) => {
              const tA = a.watchedAt ? Date.parse(a.watchedAt) : 0;
              const tB = b.watchedAt ? Date.parse(b.watchedAt) : 0;
              return (Number.isFinite(tB) ? tB : 0) - (Number.isFinite(tA) ? tA : 0);
            });
            return sorted[0];
          })();

          if (!representativeItem) return null;
          const meta = cacheItemToMeta(representativeItem);
          meta.name = franchise.name;
          if (franchise.yearStart != null) {
            meta.releaseInfo = formatYearRange(franchise.yearStart, franchise.yearEnd);
          }

          if (!meta.poster) {
            const fallbackItem = franchise.items.find((it) => Boolean(it.poster));
            if (fallbackItem?.poster) {
              meta.poster = `https://simkl.in/posters/${fallbackItem.poster}_m.jpg`;
            }
          }

          const dates = franchise.items
            .map((i) => i.watchedAt)
            .filter((d): d is string => d != null)
            .sort((a, b) => b.localeCompare(a));

          return {
            key: `simkl-franchise-${franchise.key}`,
            meta,
            date: dates.length > 0 ? parseTs(dates[0]) : null,
          };
        })
        .filter((x): x is WatchlistMerged => x !== null);
    }

    if (subTab === "movies") {
      return Object.values(cache.items)
        .filter(
          (item) => item.type === "movie" && item.status === statusFilter && !isAnimeLikeItem(item),
        )
        .map((item) => ({
          key: `simkl-${item.simklId}`,
          meta: cacheItemToMeta(item),
          date: item.watchedAt ? parseTs(item.watchedAt) : null,
        }));
    }

    return Object.values(cache.items)
      .filter((item) => item.type === "show" && item.status === statusFilter)
      .map((item) => ({
        key: `simkl-${item.simklId}`,
        meta: cacheItemToMeta(item),
        date: item.watchedAt ? parseTs(item.watchedAt) : null,
      }));
  }, [cache, subTab, statusFilter, activeFranchises]);

  const counts = useMemo(() => countByType(filteredItems), [filteredItems]);
  const visible = useMemo(
    () => applyFilter(filteredItems, type, query),
    [filteredItems, type, query],
  );
  const groups = useMemo(
    () => sortedGroups(visible, settings.librarySort),
    [visible, settings.librarySort],
  );
  useReportFeatured(useMemo(() => visible.map((v) => v.meta), [visible]));
  const totalCounts = useMemo(() => getSimklCacheCounts(cache), [cache]);

  return (
    <section className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-edge-soft/60 pb-3">
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => setSubTab("movies")}
            className={`rounded-lg px-4 py-2 text-[14px] font-semibold transition-all ${
              subTab === "movies"
                ? "bg-accent/15 text-accent border border-accent/30"
                : "text-ink-muted hover:text-ink border border-transparent hover:bg-canvas/50"
            }`}
          >
            {tr("Movies")}
          </button>
          <button
            type="button"
            onClick={() => setSubTab("shows")}
            className={`rounded-lg px-4 py-2 text-[14px] font-semibold transition-all ${
              subTab === "shows"
                ? "bg-accent/15 text-accent border border-accent/30"
                : "text-ink-muted hover:text-ink border border-transparent hover:bg-canvas/50"
            }`}
          >
            {tr("TV Shows")}
          </button>
          <button
            type="button"
            onClick={() => setSubTab("anime")}
            className={`rounded-lg px-4 py-2 text-[14px] font-semibold transition-all ${
              subTab === "anime"
                ? "bg-accent/15 text-accent border border-accent/30"
                : "text-ink-muted hover:text-ink border border-transparent hover:bg-canvas/50"
            }`}
          >
            {tr("Anime")}
          </button>
        </div>
        <div className="flex items-center gap-3">
          <span className="text-[12px] text-ink-muted">
            {syncState.syncing
              ? tr("Syncing Simkl…")
              : tr("{n} items synced", { n: totalCounts.total })}
          </span>
          <RefreshButton
            onClick={() => void syncNow().catch(() => {})}
            spinning={syncState.syncing}
          />
        </div>
      </div>

      <div className="flex flex-wrap gap-2">
        {allowedStatuses.map((statusKey) => {
          const count = statusCounts[statusKey] ?? 0;
          const isActive = statusFilter === statusKey;

          return (
            <button
              key={statusKey}
              type="button"
              onClick={() => setStatusFilter(statusKey)}
              className={`rounded-full px-4 py-1.5 text-[13px] font-medium transition-all ${
                isActive
                  ? "bg-ink text-canvas font-semibold shadow-[0_2px_8px_rgba(0,0,0,0.15)]"
                  : "bg-canvas/50 border border-edge-soft text-ink-muted hover:border-edge hover:text-ink"
              }`}
            >
              {tr(STATUS_LABELS[statusKey])}
              <span className="ms-1.5 text-[11px] opacity-70">({count})</span>
            </button>
          );
        })}
      </div>

      {filteredItems.length > 0 && (
        <FilterBar
          type={type}
          setType={setType}
          query={query}
          setQuery={setQuery}
          counts={counts}
          trailing={<SortControl />}
          hideTypePills={true}
        />
      )}

      {status === "loading" && <p className="text-[13px] text-ink-muted">{tr("Loading…")}</p>}
      {status === "error" && (
        <p className="rounded-lg bg-danger/15 px-3 py-2 text-[12px] text-danger ring-1 ring-danger/30">
          {tr("Couldn't reach Simkl. Try refreshing.")}
        </p>
      )}

      {status === "ready" && visible.length === 0 && (
        <p className="text-[13px] text-ink-muted">
          {filteredItems.length === 0
            ? tr("No items found in this section.")
            : tr("No matches for these filters.")}
        </p>
      )}

      {visible.length > 0 && <GroupedGrid groups={groups} scrollRef={scrollRef} />}
    </section>
  );
}
