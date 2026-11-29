import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAuth } from "@/lib/auth";
import { useSettings } from "@/lib/settings";
import { type Meta } from "@/lib/cinemeta";
import {
  normalizeMediaId,
  pickPreferredPoster,
  preferCanonicalId,
  resolveLibraryIdentity,
  type LibraryIdBridgeContext,
} from "@/lib/library-id";
import { library, libraryMetaType, removeStremioBookmark, type LibraryItem } from "@/lib/stremio";
import { fetchWatchlist } from "@/lib/trakt/watchlist";
import { useTrakt } from "@/lib/trakt/provider";
import { traktItemToMeta } from "@/lib/trakt/to-meta";
import type { TraktItem } from "@/lib/trakt/types";
import { stremioIdToTraktTarget } from "@/lib/trakt/ids";
import { removeFromWatchlist as removeTraktWatchlist } from "@/lib/trakt/watchlist";
import { resolveSimklTarget } from "@/lib/simkl/ids";
import {
  getLocalCache,
  hydrateLocalCache,
  subscribeSimklCache,
  type SimklCache,
} from "@/lib/simkl/activities";
import { useSimkl, useSimklSyncState } from "@/lib/simkl/provider";
import {
  buildSimklWatchlistFromCache,
  fetchSimklLibraryItems,
  fetchWatchlist as fetchSimklWatchlist,
  removeFromWatchlist as removeSimklWatchlist,
} from "@/lib/simkl/watchlist";
import type { WatchlistStatus } from "@/lib/simkl/list-status";
import { isAuthenticated as simklConnected } from "@/lib/simkl/session";
import type { SimklItem } from "@/lib/simkl/types";
import {
  evictWatchlistAggregate,
  readLocalEntries,
  removeFromWatchlist,
  subscribeWatchlist,
  toggleWatchlist,
  type LocalEntry,
} from "@/lib/watchlist";
import { setStremioAggregate, refreshWatchlistAggregates } from "@/lib/watchlist-sync";
import { useT } from "@/lib/i18n";
import {
  applyFilter,
  countByType,
  EmptyWatchlist,
  FilterBar,
  GroupedGrid,
  groupByDate,
  parseTs,
  RefreshButton,
  SortControl,
  sortedGroups,
  type TypeKey,
  type WatchlistMerged,
} from "./shared";
import { useReportFeatured } from "./featured-context";
import { useLibraryIdBridge, type BridgeCandidate } from "./use-library-id-bridge";

function maxTs(a: number | null, b: number | null): number | null {
  if (a == null) return b;
  if (b == null) return a;
  return Math.max(a, b);
}

export function WatchlistTab({
  mode,
  scrollRef,
}: {
  mode: "library" | "watchlist";
  scrollRef?: React.RefObject<HTMLElement | null>;
}) {
  const tr = useT();
  const { authKey } = useAuth();
  const { settings } = useSettings();
  const { isConnected: traktConnected } = useTrakt();
  const { isConnected: simklConnectedState, syncNow: syncSimklNow } = useSimkl();
  const simklSyncState = useSimklSyncState();
  const [stremio, setStremio] = useState<LibraryItem[]>([]);
  const [rawCount, setRawCount] = useState(0);
  const [trakt, setTrakt] = useState<TraktItem[]>([]);
  const [simkl, setSimkl] = useState<SimklItem[]>([]);
  const [simklCache, setSimklCache] = useState<SimklCache | null>(() =>
    simklConnectedState ? getLocalCache() : null,
  );
  const [localEntries, setLocalEntries] = useState<LocalEntry[]>(() => readLocalEntries());
  const [traktStatus, setTraktStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [simklStatus, setSimklStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  // Bumped on every removal. Fetch completions capture the value at start and
  // revalidate instead of applying when a removal landed mid-flight, so a
  // stale response can never resurrect a just-removed card for a beat.
  const guardSeq = useRef(0);
  const pendingRemovals = useRef(0);
  const [refreshSeq, setRefreshSeq] = useState(0);

  const refresh = useCallback(() => {
    setRefreshSeq((value) => value + 1);
    if (simklConnectedState) void syncSimklNow().catch(() => {});
  }, [simklConnectedState, syncSimklNow]);

  useEffect(() => {
    let cancelled = false;
    const loadStremio = () => {
      if (!authKey || cancelled || pendingRemovals.current > 0) return;
      const mySeq = guardSeq.current;
      library(authKey)
        .then((items) => {
          if (cancelled) return;
          if (guardSeq.current !== mySeq) {
            loadStremio();
            return;
          }
          setRawCount(items.filter((i) => !i.removed).length);
          setStremio(filterLibrary(items, settings.libraryBookmarkedOnly, mode));
          const agg = new Set<string>();
          for (const item of items) {
            if (item.removed || item.temp) continue;
            if (!/^(?:tmdb|tvdb):\d+(?::\d+:\d+)?$/i.test(item._id)) agg.add(item._id);
            const norm = normalizeMediaId(item._id, item.type);
            if (norm) agg.add(norm);
          }
          setStremioAggregate(Array.from(agg));
        })
        .catch(() => {});
    };
    loadStremio();
    // Re-read the Stremio library on any watchlist change (e.g. removal from
    // a detail page), otherwise its card lingers until the next app restart.
    const onChange = () => {
      setLocalEntries(readLocalEntries());
      loadStremio();
    };
    window.addEventListener("storage", onChange);
    const unsub = subscribeWatchlist(onChange);
    return () => {
      cancelled = true;
      window.removeEventListener("storage", onChange);
      unsub();
    };
  }, [authKey, settings.libraryBookmarkedOnly, mode, refreshSeq]);

  useEffect(() => {
    if (!traktConnected) {
      setTrakt([]);
      setTraktStatus("idle");
      return;
    }
    let cancelled = false;
    setTraktStatus("loading");
    const loadTrakt = () => {
      if (cancelled || pendingRemovals.current > 0) return;
      const mySeq = guardSeq.current;
      fetchWatchlist()
        .then((items) => {
          if (cancelled) return;
          if (guardSeq.current !== mySeq) {
            loadTrakt();
            return;
          }
          setTrakt(items);
          setTraktStatus("ready");
        })
        .catch(() => {
          if (!cancelled) setTraktStatus("error");
        });
    };
    loadTrakt();
    return () => {
      cancelled = true;
    };
  }, [traktConnected, refreshSeq]);

  useEffect(() => {
    if (!simklConnectedState) {
      setSimkl([]);
      setSimklCache(null);
      setSimklStatus("idle");
      return;
    }
    let cancelled = false;
    const statuses =
      mode === "watchlist"
        ? new Set<WatchlistStatus>(["plantowatch"])
        : new Set<WatchlistStatus>(["plantowatch", "watching", "hold"]);

    const syncFromMemory = () => {
      if (cancelled || pendingRemovals.current > 0) return false;
      const cached = getLocalCache();
      setSimklCache(cached);
      if (!cached) return false;
      setSimkl(buildSimklWatchlistFromCache(cached, statuses));
      setSimklStatus("ready");
      return true;
    };

    const hydratedFromMemory = syncFromMemory();
    if (!hydratedFromMemory) {
      setSimklStatus("loading");
      void hydrateLocalCache()
        .then((hydrated) => {
          if (cancelled || !hydrated || pendingRemovals.current > 0) return;
          setSimklCache(hydrated);
          setSimkl(buildSimklWatchlistFromCache(hydrated, statuses));
          setSimklStatus("ready");
        })
        .catch(() => {});
    }

    const loadSimkl = () => {
      if (cancelled || pendingRemovals.current > 0) return;
      const mySeq = guardSeq.current;
      const fetcher = mode === "watchlist" ? fetchSimklWatchlist : fetchSimklLibraryItems;
      fetcher()
        .then((items) => {
          if (cancelled) return;
          if (guardSeq.current !== mySeq) {
            loadSimkl();
            return;
          }
          setSimkl(items);
          setSimklStatus("ready");
        })
        .catch(() => {
          if (!cancelled && !getLocalCache()) setSimklStatus("error");
        });
    };
    const cachedAtMount = getLocalCache();
    if (!cachedAtMount?.lastSync || refreshSeq > 0) {
      loadSimkl();
    }
    const unsub = subscribeSimklCache(() => {
      if (cancelled || pendingRemovals.current > 0) return;
      const cached = getLocalCache();
      setSimklCache(cached);
      setSimkl(cached ? buildSimklWatchlistFromCache(cached, statuses) : []);
      if (cached) setSimklStatus("ready");
    });
    return () => {
      cancelled = true;
      unsub();
    };
  }, [simklConnectedState, mode, refreshSeq]);

  const bridgeCandidates = useMemo<BridgeCandidate[]>(() => {
    const out: BridgeCandidate[] = [];
    for (const item of stremio) {
      out.push({ id: item._id, type: item.type === "movie" ? "movie" : "series" });
    }
    for (const entry of localEntries) {
      out.push({ id: entry.id, type: entry.type });
    }
    for (const t of trakt) {
      if (!t.ids.imdb && t.ids.tmdb != null) {
        out.push({
          id: traktTmdbForm(t.type, t.ids.tmdb)!,
          type: t.type === "movie" ? "movie" : "series",
        });
      }
    }
    return out;
  }, [stremio, localEntries, trakt]);

  const idBridge = useLibraryIdBridge(bridgeCandidates, simklCache, settings.tmdbKey);

  const merged = useMemo(
    () => mergeWatchlist(localEntries, stremio, trakt, simkl, idBridge),
    [localEntries, stremio, trakt, simkl, idBridge],
  );

  const handleRemove = useCallback(
    async (stremioId: string) => {
      if (!authKey) return;
      guardSeq.current += 1;
      pendingRemovals.current += 1;
      const allLocals = readLocalEntries();
      const matchedMerged = merged.find(
        (entry) => entry.stremioId === stremioId || entry.stremioIds?.includes(stremioId),
      );
      const prelimStremio = stremio.find((i) => i._id === stremioId);
      const inferredKind: "movie" | "series" =
        matchedMerged?.meta.type === "movie" ||
        prelimStremio?.type === "movie" ||
        stremioId.startsWith("tmdb:movie:") ||
        stremioId.startsWith("tvdb:movie:")
          ? "movie"
          : "series";
      const bridgedIdentity = resolveLibraryIdentity(stremioId, inferredKind, idBridge);
      const closure = filmClosure(
        [
          stremioId,
          ...(matchedMerged?.stremioIds ?? []),
          ...(matchedMerged?.meta.id ? [matchedMerged.meta.id] : []),
          ...bridgedIdentity.aliases,
        ],
        allLocals,
        trakt,
        simkl,
        inferredKind,
      );
      const matchedStremio = stremio.find(
        (i) => closure.has(i._id) || closure.has(normalizeMediaId(i._id, i.type)),
      );
      const matchedLocal = allLocals.find((l) => closure.has(l.id));
      const matchedTrakt = trakt.find((t) => {
        const tk = traktTmdbForm(t.type, t.ids.tmdb);
        return (t.ids.imdb && closure.has(t.ids.imdb)) || (tk && closure.has(tk));
      });
      const matchedSimkl = simkl.find((s) => simklItemAliases(s).some((k) => closure.has(k)));
      const mediaType: "movie" | "series" =
        matchedStremio?.type === "movie" ||
        matchedLocal?.type === "movie" ||
        matchedTrakt?.type === "movie" ||
        matchedSimkl?.type === "movie" ||
        matchedMerged?.meta.type === "movie" ||
        stremioId.startsWith("tmdb:movie:") ||
        stremioId.startsWith("tvdb:movie:")
          ? "movie"
          : "series";
      const idsToRemove = Array.from(
        new Set([
          stremioId,
          ...(matchedMerged?.stremioIds ?? []),
          ...stremio
            .filter(
              (item) => closure.has(item._id) || closure.has(normalizeMediaId(item._id, item.type)),
            )
            .map((item) => item._id),
        ]),
      );
      const removeSet = new Set(idsToRemove);
      let canonicalTargetId = normalizeMediaId(stremioId, mediaType) || stremioId;
      for (const candidate of [matchedMerged?.meta.id, ...closure]) {
        if (!candidate) continue;
        const norm = normalizeMediaId(candidate, mediaType) || candidate;
        canonicalTargetId = preferCanonicalId(canonicalTargetId, norm);
      }
      evictWatchlistAggregate(closure);
      const twins = allLocals.filter((l) => closure.has(l.id));
      setStremio((prev) =>
        prev.filter(
          (i) =>
            !removeSet.has(i._id) &&
            !closure.has(i._id) &&
            !closure.has(normalizeMediaId(i._id, i.type)),
        ),
      );
      setLocalEntries((prev) => prev.filter((e) => !closure.has(e.id)));
      setTrakt((prev) =>
        prev.filter((t) => {
          const tk = traktTmdbForm(t.type, t.ids.tmdb);
          return !((t.ids.imdb && closure.has(t.ids.imdb)) || (tk && closure.has(tk)));
        }),
      );
      setSimkl((prev) => prev.filter((s) => !simklItemAliases(s).some((k) => closure.has(k))));
      setRawCount((c) => Math.max(0, c - idsToRemove.length));
      try {
        const tr = stremioIdToTraktTarget(canonicalTargetId);
        const simklTarget = simklConnected()
          ? await resolveSimklTarget(canonicalTargetId, mediaType)
          : null;
        const results = await Promise.allSettled([
          ...idsToRemove.map((id) => removeStremioBookmark(authKey, id)),
          ...(tr.ok ? [removeTraktWatchlist(tr.target).catch(() => false)] : []),
          ...(simklTarget ? [removeSimklWatchlist(simklTarget).catch(() => false)] : []),
        ]);
        if (results.some((result) => result.status === "rejected"))
          throw new Error("Watchlist removal failed");
        for (const l of twins) removeFromWatchlist(l.id);
      } catch {
        setLocalEntries(readLocalEntries());
      } finally {
        pendingRemovals.current -= 1;
        guardSeq.current += 1;
        setRefreshSeq((value) => value + 1);
      }
      const revalidate = () => {
        const s = guardSeq.current;
        const isCurrent = () => guardSeq.current === s && pendingRemovals.current === 0;
        void refreshWatchlistAggregates(authKey, traktConnected, simklConnected(), isCurrent)
          .then((items) => {
            if (!isCurrent()) return;
            setTrakt(items);
          })
          .catch(() => {});
      };
      revalidate();
    },
    [
      authKey,
      settings.libraryBookmarkedOnly,
      mode,
      stremio,
      trakt,
      simkl,
      traktConnected,
      merged,
      idBridge,
    ],
  );

  const handleRemoveLocal = useCallback(
    (localId: string) => {
      const all = readLocalEntries();
      const e = all.find((x) => x.id === localId);
      if (!e) return;
      guardSeq.current += 1;
      const resolved = resolveLibraryIdentity(e.id, e.type, idBridge);
      const seedIds = Array.from(
        new Set([...resolved.aliases, e.id, ...(e.imdbId ? [e.imdbId] : [])]),
      );
      const closure = filmClosure(seedIds, all, trakt, simkl, e.type);
      evictWatchlistAggregate(closure);
      setLocalEntries((prev) => prev.filter((x) => !closure.has(x.id)));
      setStremio((prev) =>
        prev.filter((i) => !closure.has(i._id) && !closure.has(normalizeMediaId(i._id, i.type))),
      );
      setTrakt((prev) =>
        prev.filter((t) => {
          const tk = traktTmdbForm(t.type, t.ids.tmdb);
          return !((t.ids.imdb && closure.has(t.ids.imdb)) || (tk && closure.has(tk)));
        }),
      );
      setSimkl((prev) => prev.filter((s) => !simklItemAliases(s).some((k) => closure.has(k))));
      const imdbId = e.imdbId ?? resolved.aliases.find((a) => /^tt\d+$/.test(a)) ?? null;
      toggleWatchlist({
        id: resolved.canonicalId || e.id,
        type: e.type,
        name: e.name,
        poster: e.poster,
        imdbId,
      });
    },
    [trakt, simkl, idBridge],
  );

  const [type, setType] = useState<TypeKey>("all");
  const [query, setQuery] = useState("");
  const [flat, setFlat] = useState(() => localStorage.getItem("harbor.watchlist.flat") === "1");
  useEffect(() => {
    try {
      localStorage.setItem("harbor.watchlist.flat", flat ? "1" : "0");
    } catch {}
  }, [flat]);
  const toggleFlat = useCallback(() => {
    setFlat((v) => !v);
  }, []);
  const counts = useMemo(() => countByType(merged), [merged]);
  const visible = useMemo(() => applyFilter(merged, type, query), [merged, type, query]);
  useReportFeatured(useMemo(() => visible.map((v) => v.meta), [visible]));

  const anySyncing =
    traktStatus === "loading" ||
    simklStatus === "loading" ||
    (simklConnectedState && simklSyncState.syncing);

  const subtitle = (() => {
    const parts: string[] = [];
    if (traktConnected)
      parts.push(
        traktStatus === "loading" ? tr("Syncing Trakt…") : tr("{n} on Trakt", { n: trakt.length }),
      );
    else if (!simklConnectedState) parts.push(tr("Connect Trakt in Settings to sync"));
    if (simklConnectedState)
      parts.push(
        simklStatus === "loading" ? tr("Syncing Simkl…") : tr("{n} on Simkl", { n: simkl.length }),
      );
    parts.push(tr("{n} saved on this device", { n: localEntries.length }));
    if (authKey && rawCount > 0) parts.push(tr("{n} in your Stremio library", { n: rawCount }));
    return parts.join(" · ");
  })();

  return (
    <section className="flex flex-col gap-4">
      {merged.length > 0 && (
        <FilterBar
          type={type}
          setType={setType}
          query={query}
          setQuery={setQuery}
          counts={counts}
          trailing={
            <>
              <SortControl />
              {settings.librarySort === "recent" && (
                <ViewModeToggle flat={flat} onToggle={toggleFlat} />
              )}
            </>
          }
        />
      )}
      <div className="flex items-center justify-between">
        <span className="text-[12px] text-ink-muted">{subtitle}</span>
        <RefreshButton onClick={refresh} spinning={anySyncing} />
      </div>
      {merged.length === 0 ? (
        simklConnectedState && simklStatus === "loading" ? (
          <p className="rounded-2xl border border-dashed border-edge-soft bg-canvas/30 px-6 py-10 text-center text-[13px] text-ink-muted">
            {tr("Syncing Simkl…")}
          </p>
        ) : (
          <EmptyWatchlist connected={traktConnected || simklConnectedState} />
        )
      ) : visible.length === 0 ? (
        <p className="rounded-2xl border border-dashed border-edge-soft bg-canvas/30 px-6 py-10 text-center text-[13px] text-ink-muted">
          {tr("No matches for these filters.")}
        </p>
      ) : settings.librarySort !== "recent" ? (
        <GroupedGrid
          groups={sortedGroups(visible, settings.librarySort)}
          onRemove={handleRemove}
          onRemoveLocal={handleRemoveLocal}
          scrollRef={scrollRef}
        />
      ) : flat ? (
        <GroupedGrid
          groups={[
            {
              label: "Everything",
              items: [...visible].sort((a, b) => {
                if (a.date == null && b.date == null) return 0;
                if (a.date == null) return 1;
                if (b.date == null) return -1;
                return b.date - a.date;
              }),
            },
          ]}
          onRemove={handleRemove}
          onRemoveLocal={handleRemoveLocal}
          scrollRef={scrollRef}
        />
      ) : (
        <GroupedGrid
          groups={groupByDate(visible)}
          onRemove={handleRemove}
          onRemoveLocal={handleRemoveLocal}
          scrollRef={scrollRef}
        />
      )}
    </section>
  );
}

function ViewModeToggle({ flat, onToggle }: { flat: boolean; onToggle: () => void }) {
  const t = useT();
  return (
    <div className="flex items-center gap-1 rounded-full bg-elevated/40 p-0.5 ring-1 ring-edge-soft/60">
      <button
        onClick={() => flat && onToggle()}
        className={`rounded-full px-3.5 py-1.5 text-[12.5px] font-semibold transition-colors ${
          !flat ? "bg-ink text-canvas" : "text-ink-muted hover:bg-raised hover:text-ink"
        }`}
      >
        {t("Grouped")}
      </button>
      <button
        onClick={() => !flat && onToggle()}
        className={`rounded-full px-3.5 py-1.5 text-[12.5px] font-semibold transition-colors ${
          flat ? "bg-ink text-canvas" : "text-ink-muted hover:bg-raised hover:text-ink"
        }`}
      >
        {t("One list")}
      </button>
    </div>
  );
}

function traktTmdbForm(type: string, tmdb: number | undefined): string | null {
  return tmdb != null ? `tmdb:${type === "movie" ? "movie" : "tv"}:${tmdb}` : null;
}

function simklItemAliases(s: SimklItem): string[] {
  const { imdb, tmdb, tvdb, kitsu, mal, anilist, anidb, simkl } = s.ids;
  const keys: string[] = [];
  if (imdb) keys.push(imdb);
  if (tmdb != null) keys.push(`tmdb:${s.type === "movie" ? "movie" : "tv"}:${tmdb}`);
  if (tvdb != null) {
    keys.push(`tvdb:${s.type === "movie" ? "movie" : "series"}:${tvdb}`);
  }
  if (kitsu != null) keys.push(`kitsu:${kitsu}`);
  if (mal != null) keys.push(`mal:${mal}`);
  if (anilist != null) keys.push(`anilist:${anilist}`);
  if (anidb != null) keys.push(`anidb:${anidb}`);
  if (simkl != null) keys.push(`simkl:${simkl}`);
  return keys;
}

function filmClosure(
  seed: Iterable<string>,
  locals: LocalEntry[],
  traktItems: TraktItem[],
  simklItems: SimklItem[] = [],
  mediaType?: "movie" | "series",
): Set<string> {
  const closure = new Set<string>();
  const take = (v: string | null | undefined): boolean => {
    if (!v) return false;
    let grew = false;
    if (!closure.has(v)) {
      closure.add(v);
      grew = true;
    }
    if (mediaType) {
      const typed = normalizeMediaId(v, mediaType);
      if (typed && !closure.has(typed)) {
        closure.add(typed);
        grew = true;
      }
    } else {
      const normMovie = normalizeMediaId(v, "movie");
      const normSeries = normalizeMediaId(v, "series");
      if (normMovie && normMovie === normSeries && !closure.has(normMovie)) {
        closure.add(normMovie);
        grew = true;
      }
    }
    return grew;
  };
  for (const s of seed) take(s);
  for (let pass = 0; pass < 3; pass++) {
    let grew = false;
    for (const l of locals) {
      if (closure.has(l.id) || (l.imdbId != null && closure.has(l.imdbId))) {
        if (take(l.id)) grew = true;
        if (take(l.imdbId)) grew = true;
      }
    }
    for (const t of traktItems) {
      const tk = traktTmdbForm(t.type, t.ids.tmdb);
      if ((t.ids.imdb && closure.has(t.ids.imdb)) || (tk && closure.has(tk))) {
        if (take(t.ids.imdb ?? null)) grew = true;
        if (take(tk)) grew = true;
      }
    }
    for (const s of simklItems) {
      const keys = simklItemAliases(s);
      if (keys.some((k) => closure.has(k) || closure.has(normalizeMediaId(k, s.type)))) {
        for (const k of keys) {
          if (take(k)) grew = true;
        }
      }
    }
    if (!grew) break;
  }
  return closure;
}

export function filterLibrary(
  items: LibraryItem[],
  bookmarkedOnly: boolean,
  mode: "library" | "watchlist",
): LibraryItem[] {
  return items.filter((i) => {
    if (i.removed) return false;
    // Hide temp entries (auto-added just by opening a details page) in BOTH modes
    // when bookmarked-only is on. It defaults on, so the Library tab must honour it
    // instead of short-circuiting past it and showing everything you merely viewed.
    if (bookmarkedOnly && i.temp) return false;
    if (mode === "library") return true;
    if ((i.state?.flaggedWatched ?? 0) > 0 || (i.state?.timesWatched ?? 0) > 0) return false;
    if ((i.state?.timeOffset ?? 0) > 0) return false;
    return true;
  });
}

function simklItemToMeta(it: SimklItem): Meta | null {
  const { imdb, tmdb, kitsu, mal, anilist, anidb, simkl } = it.ids;
  const mediaType = it.type === "movie" ? "movie" : "series";
  const preferNativeAnime = it.category === "anime" && it.type !== "movie";
  const nativeId =
    kitsu != null
      ? `kitsu:${kitsu}`
      : mal != null
        ? `mal:${mal}`
        : anilist != null
          ? `anilist:${anilist}`
          : anidb != null
            ? `anidb:${anidb}`
            : null;
  const id =
    preferNativeAnime && nativeId
      ? nativeId
      : imdb
        ? imdb
        : tmdb != null
          ? `tmdb:${it.type === "movie" ? "movie" : "tv"}:${tmdb}`
          : nativeId
            ? nativeId
            : simkl != null
              ? `simkl:${simkl}`
              : null;
  if (!id) return null;
  return {
    id,
    type: mediaType,
    name: it.title || id,
    releaseInfo: it.year ? String(it.year) : undefined,
    poster: it.poster ? `https://simkl.in/posters/${it.poster}_m.jpg` : undefined,
  };
}

function combineWatchlistEntries(
  existing: WatchlistMerged,
  incoming: WatchlistMerged,
  preferAnimeNative: boolean,
): WatchlistMerged {
  const nextId = preferCanonicalId(existing.meta.id, incoming.meta.id, preferAnimeNative);
  const stremioIds = Array.from(
    new Set([
      ...(existing.stremioIds ?? (existing.stremioId ? [existing.stremioId] : [])),
      ...(incoming.stremioIds ?? (incoming.stremioId ? [incoming.stremioId] : [])),
    ]),
  );
  const preferIncomingMeta = nextId === incoming.meta.id && nextId !== existing.meta.id;
  const poster = preferIncomingMeta
    ? pickPreferredPoster(incoming.meta.poster, existing.meta.poster, nextId)
    : pickPreferredPoster(existing.meta.poster, incoming.meta.poster, nextId);
  const name =
    existing.meta.name && existing.meta.name !== existing.meta.id
      ? existing.meta.name
      : incoming.meta.name || nextId;

  return {
    key: existing.key,
    meta: {
      ...existing.meta,
      ...incoming.meta,
      id: nextId,
      name,
      poster,
      background: existing.meta.background ?? incoming.meta.background,
      releaseInfo: existing.meta.releaseInfo ?? incoming.meta.releaseInfo,
      addonOrigin: existing.meta.addonOrigin ?? incoming.meta.addonOrigin,
      videos: existing.meta.videos ?? incoming.meta.videos,
    },
    date: maxTs(existing.date, incoming.date),
    stremioId: existing.stremioId ?? incoming.stremioId,
    ...(stremioIds.length > 0 ? { stremioIds } : {}),
    localId: existing.localId ?? incoming.localId,
  };
}

export function mergeWatchlist(
  localEntries: LocalEntry[],
  stremio: LibraryItem[],
  trakt: TraktItem[],
  simkl: SimklItem[] = [],
  bridge?: LibraryIdBridgeContext,
): WatchlistMerged[] {
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "")
      .trim();
  const byKey = new Map<string, WatchlistMerged>();
  const seenIds = new Set<string>();
  // Year is only known for Trakt/Simkl items. Local entries and Stremio
  // library items carry no year, so they get a per-entry unique key and are
  // never collapsed into another card by name alone.
  const dedupKey = (type: string, name: string, year: string | null, id: string) =>
    `${type}:${norm(name)}:${year ?? `unknown:${id}`}`;
  const setOrUpgrade = (
    key: string,
    entry: WatchlistMerged,
    year: string | null,
    preferAnimeNative: boolean,
  ): boolean => {
    if (seenIds.has(entry.meta.id)) return false;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, entry);
      seenIds.add(entry.meta.id);
      return true;
    }
    // Same type+name+year: merge entries without losing localId, stremioIds, poster, or
    // newer timestamps, unless two distinct IMDb tt IDs collide.
    const existingTt = existing.meta.id.startsWith("tt");
    const incomingTt = entry.meta.id.startsWith("tt");
    if (year !== null && !(existingTt && incomingTt && existing.meta.id !== entry.meta.id)) {
      byKey.set(key, combineWatchlistEntries(existing, entry, preferAnimeNative));
      seenIds.add(entry.meta.id);
      return true;
    }
    return false;
  };
  // Identity index: every placed id/imdbId -> its card slot, so the same film
  // kept as tt… in one source and tmdb:… in another lands on one card.
  const filmSlot = new Map<string, string>();
  const identityKeys = (id: string, imdb: string | null, extraAliases: string[] = []): string[] => {
    const keys = [id];
    if (imdb && imdb.startsWith("tt") && imdb !== id) keys.push(imdb);
    for (const a of extraAliases) {
      if (a && !keys.includes(a)) keys.push(a);
    }
    return keys;
  };
  const place = (
    entry: WatchlistMerged,
    year: string | null,
    imdb: string | null,
    typeForKey: string,
    nameForKey: string,
    extraAliases: string[] = [],
    preferAnimeNative = false,
  ) => {
    const keys = identityKeys(entry.meta.id, imdb, extraAliases);
    const slots = new Set(
      keys.map((key) => filmSlot.get(key)).filter((slot) => slot !== undefined),
    );
    const slot = slots.values().next().value;
    if (slot !== undefined) {
      let merged = entry;
      for (const matchedSlot of slots) {
        const existing = byKey.get(matchedSlot);
        if (!existing) continue;
        merged = combineWatchlistEntries(existing, merged, preferAnimeNative);
        byKey.delete(matchedSlot);
      }
      byKey.set(slot, merged);
      // A newly learned IMDb/TMDB pair can connect two cards already placed.
      // Redirect every alias of both cards to the single retained slot.
      if (slots.size > 1) {
        for (const [id, previousSlot] of filmSlot) {
          if (slots.has(previousSlot)) filmSlot.set(id, slot);
        }
      }
      seenIds.add(entry.meta.id);
      seenIds.add(merged.meta.id);
      for (const key of keys) filmSlot.set(key, slot);
      return;
    }
    const key = dedupKey(typeForKey, nameForKey, year, entry.meta.id);
    if (setOrUpgrade(key, entry, year, preferAnimeNative)) {
      for (const k of keys) filmSlot.set(k, key);
    } else {
      for (const k of keys) filmSlot.set(k, key);
    }
  };
  for (const item of stremio) {
    const metaType = libraryMetaType(item.type);
    const mediaKind = metaType === "movie" ? "movie" : "series";
    const identity = resolveLibraryIdentity(item._id, mediaKind, bridge);
    const canonicalId = identity.canonicalId || item._id;
    const meta: Meta = {
      id: canonicalId,
      type: metaType,
      name: item.name,
      poster: pickPreferredPoster(identity.cleanPoster, item.poster, canonicalId),
      background: item.background,
      releaseInfo: identity.year,
    };
    place(
      {
        key: canonicalId,
        meta,
        date: parseTs(item._mtime),
        stremioId: item._id,
        stremioIds: [item._id],
      },
      identity.year ?? null,
      identity.aliases.find((a) => a.startsWith("tt")) ?? null,
      mediaKind,
      item.name ?? "",
      identity.aliases,
    );
  }
  for (const t of trakt) {
    const m = traktItemToMeta(t);
    if (!m) continue;
    const year = t.year ? String(t.year) : null;
    const identity = resolveLibraryIdentity(m.id, m.type === "movie" ? "movie" : "series", bridge);
    const canonicalId = t.ids.imdb
      ? preferCanonicalId(identity.canonicalId, t.ids.imdb)
      : identity.canonicalId;
    const aliases = Array.from(new Set([...identity.aliases, ...(t.ids.imdb ? [t.ids.imdb] : [])]));
    place(
      {
        key: canonicalId,
        meta: {
          ...m,
          id: canonicalId,
          poster: pickPreferredPoster(identity.cleanPoster, m.poster, canonicalId),
        },
        date: parseTs(t.contextDate),
      },
      year,
      t.ids.imdb ?? null,
      m.type,
      m.name ?? "",
      aliases,
    );
  }
  for (const s of simkl) {
    const m = simklItemToMeta(s);
    if (!m) continue;
    const year = s.year ? String(s.year) : null;
    const { imdb, tmdb, tvdb, kitsu, mal, anilist, anidb, simkl: simklNum } = s.ids;
    const isNativeAnimeSeason =
      s.category === "anime" && s.type !== "movie" && /^(kitsu|mal|anilist|anidb):/.test(m.id);
    const aliases: string[] = [];
    // Do not link distinct anime seasons via shared franchise IMDb/TMDB/TVDB aliases.
    if (!isNativeAnimeSeason) {
      if (imdb) aliases.push(imdb);
      if (tmdb != null) aliases.push(`tmdb:${s.type === "movie" ? "movie" : "tv"}:${tmdb}`);
      if (tvdb != null) {
        aliases.push(`tvdb:${s.type === "movie" ? "movie" : "series"}:${tvdb}`);
      }
    }
    if (kitsu != null) aliases.push(`kitsu:${kitsu}`);
    if (mal != null) aliases.push(`mal:${mal}`);
    if (anilist != null) aliases.push(`anilist:${anilist}`);
    if (anidb != null) aliases.push(`anidb:${anidb}`);
    if (simklNum != null) aliases.push(`simkl:${simklNum}`);
    place(
      { key: `simkl-${s.ids.simkl ?? m.id}`, meta: m, date: parseTs(s.watchedAt) },
      year,
      isNativeAnimeSeason ? null : (s.ids.imdb ?? null),
      m.type,
      m.name ?? "",
      aliases,
      isNativeAnimeSeason,
    );
  }
  for (const e of localEntries) {
    const identity = resolveLibraryIdentity(e.id, e.type, bridge);
    const canonicalId = identity.canonicalId || e.id;
    place(
      {
        key: canonicalId,
        meta: {
          id: canonicalId,
          type: e.type,
          name: e.name || canonicalId,
          poster: pickPreferredPoster(identity.cleanPoster, e.poster, canonicalId),
          releaseInfo: identity.year,
          addonOrigin: e.addonOrigin,
          videos: e.videos,
        },
        date: e.addedAt || null,
        localId: e.id,
      },
      identity.year ?? null,
      e.imdbId ?? identity.aliases.find((a) => a.startsWith("tt")) ?? null,
      e.type,
      e.name,
      identity.aliases,
    );
  }
  return Array.from(byKey.values());
}
