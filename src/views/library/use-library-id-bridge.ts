import { useEffect, useMemo, useRef, useState } from "react";
import {
  normalizeMediaId,
  type LibraryBridgeRecord,
  type LibraryIdBridgeContext,
  type LibraryMediaKind,
} from "@/lib/library-id";
import {
  readCachedIdBridge,
  tmdbImdbCached,
  tmdbImdbId,
  tmdbResolveTvdb,
  tvdbResolvedCached,
} from "@/lib/providers/tmdb";
import { runLanes } from "@/lib/run-lanes";
import type { SimklCache } from "@/lib/simkl/activities";

export type BridgeCandidate = {
  id: string;
  type: LibraryMediaKind;
};

const MAX_BACKGROUND_RESOLVES = 80;
const BRIDGE_CONCURRENCY = 4;

export function bridgeMapsEqual(
  a: ReadonlyMap<string, LibraryBridgeRecord>,
  b: ReadonlyMap<string, LibraryBridgeRecord>,
): boolean {
  if (a.size !== b.size) return false;
  for (const [k, av] of a) {
    const bv = b.get(k);
    if (!bv) return false;
    if (av.imdbId !== bv.imdbId || av.tmdbId !== bv.tmdbId || av.tvdbId !== bv.tvdbId) {
      return false;
    }
  }
  return true;
}

/**
 * Provides synchronous local-cache ID bridging on first render and resolves unbridged
 * `tmdb:` / `tvdb:` library items in bounded background lanes when a TMDB API key is set.
 */
export function useLibraryIdBridge(
  candidates: BridgeCandidate[],
  simklCache: SimklCache | null,
  tmdbKey: string | undefined,
): LibraryIdBridgeContext {
  const [resolved, setResolved] = useState<Map<string, LibraryBridgeRecord>>(() =>
    readCachedIdBridge(),
  );
  const attemptedRef = useRef<Set<string>>(new Set());
  const lastTmdbKeyRef = useRef<string | undefined>(tmdbKey);

  if (lastTmdbKeyRef.current !== tmdbKey) {
    lastTmdbKeyRef.current = tmdbKey;
    attemptedRef.current.clear();
  }

  const missing = useMemo(() => {
    const out: Array<{ normId: string; type: LibraryMediaKind }> = [];
    const seen = new Set<string>();
    for (const c of candidates) {
      const norm = normalizeMediaId(c.id, c.type);
      if (!norm || seen.has(norm)) continue;
      if (attemptedRef.current.has(norm) || resolved.has(norm)) continue;

      if (norm.startsWith("tmdb:")) {
        const m = norm.match(/^tmdb:(movie|tv):(\d+)$/);
        if (!m) continue;
        if (tmdbImdbCached(norm, c.type) !== undefined) continue;
        if (simklCache?.tmdbToSimkl?.[`${m[1]}:${m[2]}`] != null) continue;
        seen.add(norm);
        out.push({ normId: norm, type: c.type });
      } else if (norm.startsWith("tvdb:")) {
        const m = norm.match(/^tvdb:(movie|series):(\d+)$/);
        if (!m) continue;
        if (tvdbResolvedCached(norm, c.type) !== undefined) continue;
        const simklNs = m[1] === "movie" ? "movie" : "tv";
        if (simklCache?.tvdbToSimkl?.[`${simklNs}:${m[2]}`] != null) continue;
        seen.add(norm);
        out.push({ normId: norm, type: c.type });
      }
      if (out.length >= MAX_BACKGROUND_RESOLVES) break;
    }
    return out;
  }, [candidates, resolved, simklCache]);

  const missingRef = useRef(missing);
  missingRef.current = missing;
  const missingSig = useMemo(() => missing.map((m) => m.normId).join("|"), [missing]);

  useEffect(() => {
    const batch = missingRef.current;
    if (!tmdbKey || batch.length === 0) return;
    let cancelled = false;
    for (const item of batch) attemptedRef.current.add(item.normId);

    void runLanes(batch, BRIDGE_CONCURRENCY, async (item) => {
      if (cancelled) return;
      if (item.normId.startsWith("tvdb:")) {
        await tmdbResolveTvdb(tmdbKey, item.normId, item.type).catch(() => null);
      } else {
        await tmdbImdbId(tmdbKey, item.normId, item.type).catch(() => null);
      }
    }).then(() => {
      if (cancelled) return;
      const next = readCachedIdBridge();
      setResolved((prev) => (bridgeMapsEqual(prev, next) ? prev : next));
    });

    return () => {
      cancelled = true;
    };
  }, [tmdbKey, missingSig]);

  return useMemo(() => ({ simklCache, resolved }), [simklCache, resolved]);
}
