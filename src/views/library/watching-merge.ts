import type { Meta } from "@/lib/cinemeta";
import type { LocalCwEntry } from "@/lib/local-cw";
import {
  computeSimklItemBadge,
  simklItemAliasKeys,
  simklItemIsMovie,
  simklItemPrimaryId,
  type SimklCache,
} from "@/lib/simkl/activities";
import { isCwMember, type LibraryItem } from "@/lib/stremio";
import { isWatchedFlagged } from "@/lib/watched-flag";
import { parseTs, type WatchlistMerged } from "./shared";

export type WatchingBuckets = {
  unwatched: WatchlistMerged[];
  caughtUp: WatchlistMerged[];
};

/**
 * Split currently watched shows/anime into two buckets:
 * 1) `unwatched`: titles with aired episodes remaining to watch (Simkl watching with
 *    next_to_watch or local/Stremio series in progress not superseded by Simkl).
 * 2) `caughtUp`: ongoing Simkl watching titles where all aired episodes have been watched.
 */
export function buildWatchingBuckets(
  cache: SimklCache | null,
  stremioItems: LibraryItem[],
  localCw: LocalCwEntry[],
  manualItems: LibraryItem[],
): WatchingBuckets {
  const unwatched: WatchlistMerged[] = [];
  const caughtUp: WatchlistMerged[] = [];
  const seenAliases = new Set<string>();
  const excludedAliases = new Set<string>();

  if (cache) {
    for (const item of Object.values(cache.items)) {
      if (simklItemIsMovie(item)) continue;
      const aliases = simklItemAliasKeys(item, cache);
      if (item.status === "completed" || item.status === "hold" || item.status === "dropped") {
        for (const a of aliases) excludedAliases.add(a);
        continue;
      }
      if (item.status !== "watching") continue;

      const badge = computeSimklItemBadge(item);
      if (!badge || badge.kind === "completed") continue;

      const primaryId = simklItemPrimaryId(item, item.type === "anime");
      const meta: Meta = {
        id: primaryId,
        type: "series",
        name: item.title || primaryId,
        releaseInfo: item.year ? String(item.year) : undefined,
        poster: item.poster ? `https://simkl.in/posters/${item.poster}_m.jpg` : undefined,
      };
      const entry: WatchlistMerged = {
        key: `simkl-${item.simklId}`,
        meta,
        date: parseTs(item.lastWatchedAt ?? item.watchedAt ?? item.addedAt),
      };

      for (const a of aliases) seenAliases.add(a);
      seenAliases.add(primaryId);

      if (badge.kind === "caught_up") {
        caughtUp.push(entry);
      } else {
        unwatched.push(entry);
      }
    }
  }

  const pushLocal = (
    id: string,
    name: string | undefined,
    poster: string | undefined,
    background: string | undefined,
    ts: number | null,
    stremioId?: string,
  ) => {
    if (!id || seenAliases.has(id) || excludedAliases.has(id) || isWatchedFlagged(id)) return;
    seenAliases.add(id);
    unwatched.push({
      key: `watching-local-${id}`,
      meta: {
        id,
        type: "series",
        name: name || id,
        poster,
        background,
      },
      date: ts,
      stremioId,
    });
  };

  for (const item of stremioItems) {
    if (
      (item.removed && !item.temp) ||
      (item.type !== "series" && item.type !== "anime") ||
      !isCwMember(item)
    ) {
      continue;
    }
    pushLocal(
      item._id,
      item.name,
      item.poster,
      item.background,
      parseTs(item.state?.lastWatched ?? item._mtime),
      item._id,
    );
  }

  for (const cw of localCw) {
    if (cw.type !== "series") continue;
    pushLocal(cw.id, cw.name, cw.poster, cw.background, cw.t || null);
  }

  for (const m of manualItems) {
    if (m.type !== "series") continue;
    pushLocal(m._id, m.name, m.poster, m.background, parseTs(m.state?.lastWatched ?? m._mtime));
  }

  const byRecentDesc = (a: WatchlistMerged, b: WatchlistMerged) => {
    if (a.date == null && b.date == null) return 0;
    if (a.date == null) return 1;
    if (b.date == null) return -1;
    return b.date - a.date;
  };
  unwatched.sort(byRecentDesc);
  caughtUp.sort(byRecentDesc);

  return { unwatched, caughtUp };
}
