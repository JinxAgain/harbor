import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAuth } from "@/lib/auth";
import { useSettings } from "@/lib/settings";
import { type Meta } from "@/lib/cinemeta";
import { library, libraryMetaType, removeStremioBookmark, type LibraryItem } from "@/lib/stremio";
import { fetchWatchlist } from "@/lib/trakt/watchlist";
import { useTrakt } from "@/lib/trakt/provider";
import { traktItemToMeta } from "@/lib/trakt/to-meta";
import type { TraktItem } from "@/lib/trakt/types";
import { stremioIdToTraktTarget } from "@/lib/trakt/ids";
import { removeFromWatchlist as removeTraktWatchlist } from "@/lib/trakt/watchlist";
import { resolveSimklTarget } from "@/lib/simkl/ids";
import { getLocalCache, hydrateLocalCache, subscribeSimklCache } from "@/lib/simkl/activities";
import { useSimkl } from "@/lib/simkl/provider";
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
  SortControl,
  sortedGroups,
  type TypeKey,
  type WatchlistMerged,
} from "./shared";
import { useReportFeatured } from "./featured-context";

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
  const { isConnected: simklConnectedState } = useSimkl();
  const [stremio, setStremio] = useState<LibraryItem[]>([]);
  const [rawCount, setRawCount] = useState(0);
  const [trakt, setTrakt] = useState<TraktItem[]>([]);
  const [simkl, setSimkl] = useState<SimklItem[]>([]);
  const [localEntries, setLocalEntries] = useState<LocalEntry[]>(() => readLocalEntries());
  const [traktStatus, setTraktStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [simklStatus, setSimklStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  // Bumped on every removal. Fetch completions capture the value at start and
  // revalidate instead of applying when a removal landed mid-flight, so a
  // stale response can never resurrect a just-removed card for a beat.
  const guardSeq = useRef(0);
  const pendingRemovals = useRef(0);
  const [refreshSeq, setRefreshSeq] = useState(0);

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
          setStremioAggregate(items.filter((i) => !i.removed && !i.temp).map((i) => i._id));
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

  const handleRemove = useCallback(
    async (stremioId: string) => {
      if (!authKey) return;
      guardSeq.current += 1;
      pendingRemovals.current += 1;
      const allLocals = readLocalEntries();
      const closure = filmClosure([stremioId], allLocals, trakt, simkl);
      const matchedStremio = stremio.find((i) => closure.has(i._id));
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
        stremioId.startsWith("tmdb:movie:")
          ? "movie"
          : "series";
      evictWatchlistAggregate(closure);
      const twins = allLocals.filter((l) => closure.has(l.id));
      setStremio((prev) => prev.filter((i) => !closure.has(i._id)));
      setLocalEntries((prev) => prev.filter((e) => !closure.has(e.id)));
      setTrakt((prev) =>
        prev.filter((t) => {
          const tk = traktTmdbForm(t.type, t.ids.tmdb);
          return !((t.ids.imdb && closure.has(t.ids.imdb)) || (tk && closure.has(tk)));
        }),
      );
      setSimkl((prev) => prev.filter((s) => !simklItemAliases(s).some((k) => closure.has(k))));
      setRawCount((c) => Math.max(0, c - 1));
      try {
        const tr = stremioIdToTraktTarget(stremioId);
        const simklTarget = simklConnected()
          ? await resolveSimklTarget(stremioId, mediaType)
          : null;
        const results = await Promise.allSettled([
          ...Array.from(
            new Set([
              stremioId,
              ...stremio.filter((item) => closure.has(item._id)).map((item) => item._id),
            ]),
            (id) => removeStremioBookmark(authKey, id),
          ),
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
    [authKey, settings.libraryBookmarkedOnly, mode, stremio, trakt, simkl, traktConnected],
  );

  const handleRemoveLocal = useCallback(
    (localId: string) => {
      const all = readLocalEntries();
      const e = all.find((x) => x.id === localId);
      if (!e) return;
      guardSeq.current += 1;
      const closure = filmClosure(e.imdbId ? [e.id, e.imdbId] : [e.id], all, trakt, simkl);
      evictWatchlistAggregate(closure);
      setLocalEntries((prev) => prev.filter((x) => !closure.has(x.id)));
      setStremio((prev) => prev.filter((i) => !closure.has(i._id)));
      setTrakt((prev) =>
        prev.filter((t) => {
          const tk = traktTmdbForm(t.type, t.ids.tmdb);
          return !((t.ids.imdb && closure.has(t.ids.imdb)) || (tk && closure.has(tk)));
        }),
      );
      setSimkl((prev) => prev.filter((s) => !simklItemAliases(s).some((k) => closure.has(k))));
      toggleWatchlist({
        id: e.id,
        type: e.type,
        name: e.name,
        poster: e.poster,
        imdbId: e.imdbId ?? null,
      });
    },
    [trakt, simkl],
  );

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
      setSimkl(cached ? buildSimklWatchlistFromCache(cached, statuses) : []);
      if (cached) setSimklStatus("ready");
    });
    return () => {
      cancelled = true;
      unsub();
    };
  }, [simklConnectedState, mode, refreshSeq]);

  const merged = useMemo(
    () => mergeWatchlist(localEntries, stremio, trakt, simkl),
    [localEntries, stremio, trakt, simkl],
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
  const { imdb, tmdb, kitsu, mal, anilist, anidb, simkl } = s.ids;
  const keys: string[] = [];
  if (imdb) keys.push(imdb);
  if (tmdb != null) keys.push(`tmdb:${s.type === "movie" ? "movie" : "tv"}:${tmdb}`);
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
): Set<string> {
  const closure = new Set(seed);
  for (let pass = 0; pass < 3; pass++) {
    let grew = false;
    const take = (v: string | null | undefined) => {
      if (v && !closure.has(v)) {
        closure.add(v);
        grew = true;
      }
    };
    for (const l of locals) {
      if (closure.has(l.id) || (l.imdbId != null && closure.has(l.imdbId))) {
        take(l.id);
        take(l.imdbId);
      }
    }
    for (const t of traktItems) {
      const tk = traktTmdbForm(t.type, t.ids.tmdb);
      if ((t.ids.imdb && closure.has(t.ids.imdb)) || (tk && closure.has(tk))) {
        take(t.ids.imdb ?? null);
        take(tk);
      }
    }
    for (const s of simklItems) {
      const keys = simklItemAliases(s);
      if (keys.some((k) => closure.has(k))) {
        for (const k of keys) take(k);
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

export function mergeWatchlist(
  localEntries: LocalEntry[],
  stremio: LibraryItem[],
  trakt: TraktItem[],
  simkl: SimklItem[] = [],
): WatchlistMerged[] {
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "")
      .trim();
  const byKey = new Map<string, WatchlistMerged>();
  const seenIds = new Set<string>();
  // Year is only known for Trakt items (item.year). Local entries and Stremio
  // library items carry no year, so they get a per-entry unique key and are
  // never collapsed into another card by name alone.
  const dedupKey = (type: string, name: string, year: string | null, id: string) =>
    `${type}:${norm(name)}:${year ?? `unknown:${id}`}`;
  const setOrUpgrade = (key: string, entry: WatchlistMerged, year: string | null): boolean => {
    if (seenIds.has(entry.meta.id)) return false;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, entry);
      seenIds.add(entry.meta.id);
      return true;
    }
    // Same type+name+year: prefer the IMDb (tt) id, but only when the year
    // matches — a tt id must never evict a different-year title.
    const existingTt = existing.meta.id.startsWith("tt");
    const incomingTt = entry.meta.id.startsWith("tt");
    if (year !== null && incomingTt && !existingTt) {
      byKey.set(key, entry);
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
        const kept = !existing.stremioId && merged.stremioId ? merged : existing;
        const dropped = kept === existing ? merged : existing;
        merged = { ...kept, key: existing.key, localId: kept.localId ?? dropped.localId };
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
      for (const key of keys) filmSlot.set(key, slot);
      return;
    }
    const key = dedupKey(typeForKey, nameForKey, year, entry.meta.id);
    if (setOrUpgrade(key, entry, year)) {
      for (const k of keys) filmSlot.set(k, key);
    } else {
      for (const k of keys) filmSlot.set(k, key);
    }
  };
  for (const item of stremio) {
    const meta: Meta = {
      id: item._id,
      type: libraryMetaType(item.type),
      name: item.name,
      poster: item.poster,
      background: item.background,
    };
    place(
      {
        key: item._id,
        meta,
        date: parseTs(item._mtime),
        stremioId: item._id,
      },
      null,
      null,
      item.type,
      item.name ?? "",
    );
  }
  for (const t of trakt) {
    const m = traktItemToMeta(t);
    if (!m) continue;
    const year = t.year ? String(t.year) : null;
    place(
      { key: m.id, meta: m, date: parseTs(t.contextDate) },
      year,
      t.ids.imdb ?? null,
      m.type,
      m.name ?? "",
    );
  }
  for (const s of simkl) {
    const m = simklItemToMeta(s);
    if (!m) continue;
    const year = s.year ? String(s.year) : null;
    const { imdb, tmdb, kitsu, mal, anilist, anidb, simkl: simklNum } = s.ids;
    const isNativeAnimeSeason =
      s.category === "anime" && s.type !== "movie" && /^(kitsu|mal|anilist|anidb):/.test(m.id);
    const aliases: string[] = [];
    // Do not link distinct anime seasons via shared franchise IMDb/TMDB aliases.
    if (!isNativeAnimeSeason) {
      if (imdb) aliases.push(imdb);
      if (tmdb != null) aliases.push(`tmdb:${s.type === "movie" ? "movie" : "tv"}:${tmdb}`);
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
    );
  }
  for (const e of localEntries) {
    place(
      {
        key: e.id,
        meta: {
          id: e.id,
          type: e.type,
          name: e.name || e.id,
          poster: e.poster,
          addonOrigin: e.addonOrigin,
          videos: e.videos,
        },
        date: e.addedAt || null,
        localId: e.id,
      },
      null,
      e.imdbId ?? null,
      e.type,
      e.name,
    );
  }
  return Array.from(byKey.values());
}
