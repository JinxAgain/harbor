import type { Meta } from "@/lib/cinemeta";
import {
  normalizeMediaId,
  pickCleanPoster,
  pickPreferredPoster,
  preferCanonicalId,
  resolveLibraryIdentity,
  type LibraryIdBridgeContext,
} from "@/lib/library-id";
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

function mergeTs(a: number | null, b: number | null): number | null {
  if (a == null) return b;
  if (b == null) return a;
  return Math.max(a, b);
}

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
  bridge?: LibraryIdBridgeContext,
): WatchingBuckets {
  const unwatched: WatchlistMerged[] = [];
  const caughtUp: WatchlistMerged[] = [];
  const seenAliases = new Set<string>();
  const excludedAliases = new Set<string>();
  const localSlots = new Map<string, number>();

  const registerAliases = (
    target: Set<string>,
    aliases: Iterable<string>,
    resolvedMap?: LibraryIdBridgeContext["resolved"],
  ) => {
    for (const a of aliases) {
      if (!a) continue;
      target.add(a);
      const norm = normalizeMediaId(a, "series");
      if (norm) target.add(norm);
      const bridged = resolvedMap?.get(a) ?? (norm ? resolvedMap?.get(norm) : undefined);
      if (bridged?.imdbId) target.add(bridged.imdbId);
      if (bridged?.tmdbId) target.add(bridged.tmdbId);
      if (bridged?.tvdbId) target.add(bridged.tvdbId);
    }
  };

  if (cache) {
    for (const item of Object.values(cache.items)) {
      if (simklItemIsMovie(item)) continue;
      const aliases = simklItemAliasKeys(item, cache);
      if (item.status === "completed" || item.status === "hold" || item.status === "dropped") {
        // For non-movie anime, only exclude season-native anime IDs so completing one
        // season does not hide a multi-season franchise entry tracked via IMDb/TMDB/TVDB.
        const exclusionKeys =
          item.type === "anime"
            ? aliases.filter((a) => /^(kitsu|mal|anilist|anidb|simkl):/.test(a))
            : aliases;
        registerAliases(excludedAliases, exclusionKeys, bridge?.resolved);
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

      registerAliases(seenAliases, [...aliases, primaryId], bridge?.resolved);

      if (badge.kind === "caught_up") {
        caughtUp.push(entry);
      } else {
        unwatched.push(entry);
      }
    }
  }

  const ctx: LibraryIdBridgeContext = bridge ?? { simklCache: cache };

  const pushLocal = (
    rawId: string,
    name: string | undefined,
    poster: string | undefined,
    background: string | undefined,
    ts: number | null,
    stremioId?: string,
  ) => {
    if (!rawId) return;
    const identity = resolveLibraryIdentity(rawId, "series", ctx);
    const allAliases = identity.aliases;

    if (
      allAliases.some((a) => seenAliases.has(a) || excludedAliases.has(a) || isWatchedFlagged(a))
    ) {
      return;
    }

    const existingIdx = allAliases
      .map((a) => localSlots.get(a))
      .find((idx): idx is number => idx !== undefined);

    if (existingIdx !== undefined) {
      const existing = unwatched[existingIdx];
      const nextId = preferCanonicalId(existing.meta.id, identity.canonicalId);
      const nextIds = new Set<string>(
        existing.stremioIds ?? (existing.stremioId ? [existing.stremioId] : []),
      );
      if (stremioId) nextIds.add(stremioId);
      const stremioIds = nextIds.size > 0 ? Array.from(nextIds) : undefined;
      unwatched[existingIdx] = {
        ...existing,
        meta: {
          ...existing.meta,
          id: nextId,
          name:
            existing.meta.name && existing.meta.name !== existing.meta.id
              ? existing.meta.name
              : name || nextId,
          poster: pickPreferredPoster(
            identity.cleanPoster,
            pickCleanPoster(existing.meta.poster, poster) ?? existing.meta.poster ?? poster,
            nextId,
          ),
          background: existing.meta.background ?? background,
          releaseInfo: existing.meta.releaseInfo ?? identity.year,
        },
        date: mergeTs(existing.date, ts),
        stremioId: existing.stremioId ?? stremioId,
        stremioIds,
      };
      for (const a of allAliases) localSlots.set(a, existingIdx);
      return;
    }

    const idx = unwatched.length;
    const canonicalId = identity.canonicalId || rawId;
    unwatched.push({
      key: `watching-local-${canonicalId}`,
      meta: {
        id: canonicalId,
        type: "series",
        name: name || canonicalId,
        releaseInfo: identity.year,
        poster: pickPreferredPoster(identity.cleanPoster, poster, canonicalId),
        background,
      },
      date: ts,
      stremioId,
      stremioIds: stremioId ? [stremioId] : undefined,
    });
    for (const a of allAliases) localSlots.set(a, idx);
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
