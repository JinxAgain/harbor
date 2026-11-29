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
  const [batchSeq, setBatchSeq] = useState(0);
  const attemptedRef = useRef<Set<string>>(new Set());
  const inflightRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);
  const lastTmdbKeyRef = useRef<string | undefined>(tmdbKey);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  if (lastTmdbKeyRef.current !== tmdbKey) {
    lastTmdbKeyRef.current = tmdbKey;
    attemptedRef.current.clear();
    inflightRef.current.clear();
  }

  const missing = useMemo(() => {
    const out: Array<{ normId: string; type: LibraryMediaKind }> = [];
    const seen = new Set<string>();
    for (const c of candidates) {
      const norm = normalizeMediaId(c.id, c.type);
      if (!norm || seen.has(norm)) continue;
      if (attemptedRef.current.has(norm) || inflightRef.current.has(norm) || resolved.has(norm)) {
        continue;
      }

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
  }, [candidates, resolved, simklCache, batchSeq]);

  const missingRef = useRef(missing);
  missingRef.current = missing;
  const missingSig = useMemo(() => missing.map((m) => m.normId).join("|"), [missing]);

  useEffect(() => {
    const batch = missingRef.current;
    if (!tmdbKey || batch.length === 0) return;
    let cancelled = false;

    void runLanes(batch, BRIDGE_CONCURRENCY, async (item) => {
      if (
        cancelled ||
        attemptedRef.current.has(item.normId) ||
        inflightRef.current.has(item.normId)
      ) {
        return;
      }
      inflightRef.current.add(item.normId);
      try {
        if (item.normId.startsWith("tvdb:")) {
          await tmdbResolveTvdb(tmdbKey, item.normId, item.type).catch(() => null);
          if (tvdbResolvedCached(item.normId, item.type) !== undefined) {
            attemptedRef.current.add(item.normId);
          }
        } else {
          await tmdbImdbId(tmdbKey, item.normId, item.type).catch(() => null);
          if (tmdbImdbCached(item.normId, item.type) !== undefined) {
            attemptedRef.current.add(item.normId);
          }
        }
      } finally {
        inflightRef.current.delete(item.normId);
      }
    }).then(() => {
      if (!mountedRef.current) return;
      const next = readCachedIdBridge();
      setResolved((prev) => (bridgeMapsEqual(prev, next) ? prev : next));
      if (!cancelled && batch.length >= MAX_BACKGROUND_RESOLVES) {
        setBatchSeq((s) => s + 1);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [tmdbKey, missingSig]);

  return useMemo(() => ({ simklCache, resolved }), [simklCache, resolved]);
}
