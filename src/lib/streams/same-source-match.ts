import type { PlaybackEntry } from "../playback-history";
import type { DynamicRangeKind } from "../settings/types";
import type { HdrFormat } from "./types";

export const DEFAULT_DYNAMIC_RANGE_PRIORITY: readonly DynamicRangeKind[] = ["dv", "hdr", "sdr"];

const VALID_DYNAMIC_RANGES = new Set<DynamicRangeKind>(["sdr", "hdr", "dv"]);

export type SameSourcePolicy = {
  dynamicRangePriority: readonly DynamicRangeKind[];
  matchPreviousDynamicRange: boolean;
};

export const DEFAULT_SAME_SOURCE_POLICY: SameSourcePolicy = {
  dynamicRangePriority: DEFAULT_DYNAMIC_RANGE_PRIORITY,
  matchPreviousDynamicRange: true,
};

export type SameSourceCandidate = {
  infoHash?: string | null;
  addonId?: string | null;
  addonUrl?: string | null;
  resolution?: string | null;
  hdrFormat?: HdrFormat | string | null;
  source?: string | null;
  releaseGroupNormalized?: string | null;
  behaviorHints?: { bingeGroup?: string };
  score?: number;
};

export type SameSourceMatchKind = "exact" | "lineage";

export type SameSourceSelection<T> = {
  best: T | null;
  bestCached: T | null;
  bestUncached: T | null;
  cachedMatches: T[];
  uncachedMatches: T[];
  matchKind: SameSourceMatchKind | null;
};

export function normalizeDynamicRangePriority(raw: unknown): DynamicRangeKind[] {
  const seen = new Set<DynamicRangeKind>();
  const out: DynamicRangeKind[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string" && VALID_DYNAMIC_RANGES.has(item as DynamicRangeKind)) {
        const kind = item as DynamicRangeKind;
        if (!seen.has(kind)) {
          seen.add(kind);
          out.push(kind);
        }
      }
    }
  }
  for (const fallback of DEFAULT_DYNAMIC_RANGE_PRIORITY) {
    if (!seen.has(fallback)) {
      seen.add(fallback);
      out.push(fallback);
    }
  }
  return out;
}

export function dynamicRangeOf(hdrFormat: string | null | undefined): DynamicRangeKind {
  if (!hdrFormat) return "sdr";
  if (hdrFormat === "DV" || hdrFormat === "DV+HDR10") return "dv";
  return "hdr";
}

export function isHybridDvHdr(hdrFormat: string | null | undefined): boolean {
  return hdrFormat === "DV+HDR10";
}

export function dynamicRangeRank(
  candHdr: string | null | undefined,
  prevHdr: string | null | undefined,
  policy: SameSourcePolicy,
): [number, number] {
  const priority = normalizeDynamicRangePriority(policy.dynamicRangePriority);
  const candBucket = dynamicRangeOf(candHdr);
  // `null` means SDR was explicitly recorded; `undefined` means a legacy entry with no HDR info.
  const hasPrevHdr = prevHdr !== undefined;
  const prevBucket = hasPrevHdr ? dynamicRangeOf(prevHdr) : null;

  const primary =
    policy.matchPreviousDynamicRange && prevBucket != null
      ? candBucket === prevBucket
        ? 0
        : 1 + priority.indexOf(candBucket)
      : priority.indexOf(candBucket);

  let secondary = 0;
  if (policy.matchPreviousDynamicRange && hasPrevHdr && (candHdr ?? null) === prevHdr) {
    secondary = 0;
  } else if (policy.matchPreviousDynamicRange && prevBucket != null && candBucket === prevBucket) {
    secondary = 1;
  } else if (candBucket === "dv") {
    const hdrPreferredOverDv =
      (policy.matchPreviousDynamicRange && prevBucket === "hdr") ||
      priority.indexOf("hdr") < priority.indexOf("dv");
    secondary = hdrPreferredOverDv ? (isHybridDvHdr(candHdr) ? 0 : 1) : 0;
  }

  return [primary, secondary];
}

type ClassifiedMatch<T> = {
  stream: T;
  index: number;
  matchTier: 0 | 1;
  matchKind: SameSourceMatchKind;
};

function addonAffinityRank(s: SameSourceCandidate, entry: PlaybackEntry): number {
  if (entry.addonUrl && s.addonUrl && s.addonUrl === entry.addonUrl) return 0;
  if (entry.addonId && s.addonId === entry.addonId) return 1;
  return 2;
}

export function selectSameSourceMatches<T extends SameSourceCandidate>(
  streams: readonly T[],
  entry: PlaybackEntry | null,
  opts: {
    isCached: (s: T) => boolean;
    isEligible?: (s: T) => boolean;
    policy: SameSourcePolicy;
  },
): SameSourceSelection<T> {
  if (!entry || streams.length === 0) {
    return {
      best: null,
      bestCached: null,
      bestUncached: null,
      cachedMatches: [],
      uncachedMatches: [],
      matchKind: null,
    };
  }

  const cachedClassified: ClassifiedMatch<T>[] = [];
  const uncachedClassified: ClassifiedMatch<T>[] = [];

  for (let index = 0; index < streams.length; index++) {
    const s = streams[index];
    if (opts.isEligible && !opts.isEligible(s)) continue;

    let matchTier: 0 | 1 | null = null;
    let matchKind: SameSourceMatchKind | null = null;

    if (entry.infoHash && s.infoHash && s.infoHash.toLowerCase() === entry.infoHash.toLowerCase()) {
      matchTier = 0;
      matchKind = "exact";
    } else if (
      entry.releaseGroup &&
      s.releaseGroupNormalized &&
      s.releaseGroupNormalized === entry.releaseGroup &&
      entry.resolution === s.resolution
    ) {
      matchTier = 1;
      matchKind = "lineage";
    } else if (
      (!entry.infoHash ||
        !s.infoHash ||
        s.infoHash.toLowerCase() === entry.infoHash.toLowerCase()) &&
      entry.bingeGroup &&
      s.behaviorHints?.bingeGroup === entry.bingeGroup &&
      (!entry.releaseGroup ||
        !s.releaseGroupNormalized ||
        s.releaseGroupNormalized === entry.releaseGroup) &&
      (!entry.resolution || !s.resolution || s.resolution === entry.resolution)
    ) {
      matchTier = 1;
      matchKind = "exact";
    }

    if (matchTier == null || matchKind == null) continue;

    const item: ClassifiedMatch<T> = { stream: s, index, matchTier, matchKind };
    if (opts.isCached(s)) {
      cachedClassified.push(item);
    } else {
      uncachedClassified.push(item);
    }
  }

  const compare = (a: ClassifiedMatch<T>, b: ClassifiedMatch<T>): number => {
    if (a.matchTier !== b.matchTier) return a.matchTier - b.matchTier;

    const drA = dynamicRangeRank(a.stream.hdrFormat, entry.hdrFormat, opts.policy);
    const drB = dynamicRangeRank(b.stream.hdrFormat, entry.hdrFormat, opts.policy);
    if (drA[0] !== drB[0]) return drA[0] - drB[0];
    if (drA[1] !== drB[1]) return drA[1] - drB[1];

    const bgA = entry.bingeGroup && a.stream.behaviorHints?.bingeGroup === entry.bingeGroup ? 0 : 1;
    const bgB = entry.bingeGroup && b.stream.behaviorHints?.bingeGroup === entry.bingeGroup ? 0 : 1;
    if (bgA !== bgB) return bgA - bgB;

    const addonA = addonAffinityRank(a.stream, entry);
    const addonB = addonAffinityRank(b.stream, entry);
    if (addonA !== addonB) return addonA - addonB;

    const srcA = entry.source && a.stream.source === entry.source ? 0 : 1;
    const srcB = entry.source && b.stream.source === entry.source ? 0 : 1;
    if (srcA !== srcB) return srcA - srcB;

    const scoreDiff = (b.stream.score ?? 0) - (a.stream.score ?? 0);
    if (scoreDiff !== 0) return scoreDiff;

    return a.index - b.index;
  };

  cachedClassified.sort(compare);
  uncachedClassified.sort(compare);

  const cachedMatches = cachedClassified.map((m) => m.stream);
  const uncachedMatches = uncachedClassified.map((m) => m.stream);
  const bestItem = cachedClassified[0] ?? uncachedClassified[0] ?? null;

  return {
    best: bestItem?.stream ?? null,
    bestCached: cachedMatches[0] ?? null,
    bestUncached: uncachedMatches[0] ?? null,
    cachedMatches,
    uncachedMatches,
    matchKind: bestItem?.matchKind ?? null,
  };
}
