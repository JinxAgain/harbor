import { franchiseDedupKey } from "@/lib/providers/jikan";
import { episodeFromVideoId, isAnimeCwItem, type LibraryItem } from "@/lib/stremio";

const ANIME_ID_RE = /^(kitsu|mal|anilist|anidb):/;
const IMDB_ID_RE = /^tt\d+$/;
const ECHO_WINDOW_MS = 60_000;

function episodeCoords(i: LibraryItem): { season: number; episode: number } | null {
  const s = i.state?.season;
  const e = i.state?.episode;
  if (s != null && e != null && s > 0 && e > 0) return { season: s, episode: e };
  const vid = i.state?.video_id ?? "";
  if (ANIME_ID_RE.test(i._id) && vid.split(":").length === 3) {
    const ep = Number(vid.split(":")[2]);
    if (Number.isInteger(ep) && ep > 0) return { season: 1, episode: ep };
  }
  const parsed = episodeFromVideoId(vid);
  return parsed && parsed.episode > 0 ? parsed : null;
}

function sameTarget(a: LibraryItem, b: LibraryItem): boolean {
  if (a.type === "movie" && b.type === "movie") return true;
  const ea = episodeCoords(a);
  const eb = episodeCoords(b);
  return ea != null && eb != null && ea.season === eb.season && ea.episode === eb.episode;
}

function inheritArt(winner: LibraryItem, loser: LibraryItem): LibraryItem {
  const poster = winner.poster ?? loser.poster;
  const background = winner.background ?? loser.background;
  if (poster === winner.poster && background === winner.background) return winner;
  return { ...winner, poster, background };
}

function cwNameKey(i: LibraryItem): string | null {
  const nm = franchiseDedupKey(i.name ?? "");
  return nm ? `${i.type}:${nm}` : null;
}

export function reconcileCwItem(
  existing: LibraryItem,
  candidate: LibraryItem,
  lastWatchedOf: (i: LibraryItem) => number,
): LibraryItem {
  const tExisting = lastWatchedOf(existing);
  const tCandidate = lastWatchedOf(candidate);
  const candidateIsExternal = candidate.external != null;
  const existingIsExternal = existing.external != null;

  if (candidateIsExternal !== existingIsExternal) {
    const ext = candidateIsExternal ? candidate : existing;
    const nonExt = candidateIsExternal ? existing : candidate;
    const tExt = candidateIsExternal ? tCandidate : tExisting;
    const tNonExt = candidateIsExternal ? tExisting : tCandidate;
    const same = sameTarget(ext, nonExt);

    // Echo window: if external scrobble timestamp is within 60s of non-external local pause
    // on the same movie/episode, the local/non-external session wins.
    if (same ? tExt <= tNonExt + ECHO_WINDOW_MS : tExt <= tNonExt) {
      return nonExt;
    }

    // External genuinely newer on the same movie/episode: scale external progress onto nonExt's real duration
    const nonExtDur = same ? (nonExt.state?.duration ?? 0) : 0;
    if (nonExtDur > 0) {
      const extDur = ext.state?.duration ?? 0;
      const extOff = ext.state?.timeOffset ?? 0;
      const ratio = extDur > 0 ? extOff / extDur : 0;
      return {
        ...nonExt,
        state: {
          ...nonExt.state,
          duration: nonExtDur,
          timeOffset: Math.round(ratio * nonExtDur),
          flaggedWatched: ext.state?.flaggedWatched ?? 0,
          lastWatched: ext.state?.lastWatched ?? nonExt.state?.lastWatched,
          season: ext.state?.season ?? nonExt.state?.season,
          episode: ext.state?.episode ?? nonExt.state?.episode,
          video_id: ext.state?.video_id ?? nonExt.state?.video_id,
        },
        _mtime: ext._mtime ?? nonExt._mtime,
      };
    }
    return ext;
  }

  if (tCandidate > tExisting || (candidate.local && !existing.local && tCandidate >= tExisting)) {
    return candidate;
  }
  return existing;
}

function canonicalScore(i: LibraryItem): number {
  if (isAnimeCwItem(i)) {
    if (ANIME_ID_RE.test(i._id)) return 3;
    if (IMDB_ID_RE.test(i._id)) return 2;
    return 1;
  }
  if (IMDB_ID_RE.test(i._id)) return 3;
  if (i._id.startsWith("tmdb:")) return 2;
  return 1;
}

function projectStateOntoCanonical(
  preferred: LibraryItem,
  other: LibraryItem,
  stateWinner: LibraryItem,
): LibraryItem {
  const base = inheritArt(preferred, other);
  if (stateWinner._id === preferred._id) {
    return {
      ...base,
      state: stateWinner.state,
      _mtime: stateWinner._mtime,
      external: stateWinner.external,
      local: stateWinner.local,
    };
  }
  const ep = episodeCoords(stateWinner) ?? episodeCoords(preferred);
  const rawVid = stateWinner.state?.video_id;
  const preferredVid =
    preferred.state?.video_id ??
    (ep && preferred.type !== "movie" ? `${preferred._id}:${ep.season}:${ep.episode}` : undefined);
  const videoId =
    rawVid && rawVid.startsWith(`${stateWinner._id}:`)
      ? `${preferred._id}${rawVid.slice(stateWinner._id.length)}`
      : (preferredVid ?? rawVid);
  return {
    ...base,
    state: stateWinner.state
      ? {
          ...stateWinner.state,
          video_id: videoId,
        }
      : base.state,
    _mtime: stateWinner._mtime,
    external: stateWinner.external,
    local: stateWinner.local,
  };
}

function reconcileCrossId(
  held: LibraryItem,
  candidate: LibraryItem,
  lastWatchedOf: (i: LibraryItem) => number,
): LibraryItem {
  const tHeld = lastWatchedOf(held);
  const tCand = lastWatchedOf(candidate);
  const stateWinner = reconcileCwItem(held, candidate, lastWatchedOf);
  if (sameTarget(held, candidate) && Math.abs(tHeld - tCand) <= ECHO_WINDOW_MS) {
    const sHeld = canonicalScore(held);
    const sCand = canonicalScore(candidate);
    if (sHeld !== sCand) {
      const preferred = sCand > sHeld ? candidate : held;
      const other = sCand > sHeld ? held : candidate;
      return projectStateOntoCanonical(preferred, other, stateWinner);
    }
  }
  const loser = stateWinner === held ? candidate : held;
  return inheritArt(stateWinner, loser);
}

export function dedupeCwItems(
  items: LibraryItem[],
  lastWatchedOf: (i: LibraryItem) => number,
): LibraryItem[] {
  const result: Array<LibraryItem | null> = [];
  const idToIdx = new Map<string, number>();
  const nameToIdx = new Map<string, number>();

  for (const i of items) {
    const existingIdx = idToIdx.get(i._id);
    if (existingIdx !== undefined) {
      const existing = result[existingIdx]!;
      const rawWinner = reconcileCwItem(existing, i, lastWatchedOf);
      const loser = rawWinner === existing ? i : existing;
      const winner = inheritArt(rawWinner, loser);
      const oldKey = cwNameKey(existing);
      const newKey = cwNameKey(winner);
      if (oldKey && oldKey !== newKey && nameToIdx.get(oldKey) === existingIdx) {
        nameToIdx.delete(oldKey);
      }
      result[existingIdx] = winner;
      if (newKey) {
        const otherIdx = nameToIdx.get(newKey);
        if (otherIdx !== undefined && otherIdx !== existingIdx) {
          const other = result[otherIdx]!;
          const merged = reconcileCrossId(other, winner, lastWatchedOf);
          const keepIdx = Math.min(existingIdx, otherIdx);
          const dropIdx = Math.max(existingIdx, otherIdx);
          const droppedId = merged._id === other._id ? winner._id : other._id;
          result[dropIdx] = null;
          idToIdx.delete(droppedId);
          result[keepIdx] = merged;
          idToIdx.set(merged._id, keepIdx);
          nameToIdx.set(newKey, keepIdx);
        } else {
          nameToIdx.set(newKey, existingIdx);
        }
      }
      continue;
    }

    const key = cwNameKey(i);
    if (key) {
      const heldIdx = nameToIdx.get(key);
      if (heldIdx !== undefined) {
        const held = result[heldIdx]!;
        const winner = reconcileCrossId(held, i, lastWatchedOf);
        if (winner._id !== held._id) {
          idToIdx.delete(held._id);
        }
        result[heldIdx] = winner;
        idToIdx.set(winner._id, heldIdx);
        nameToIdx.set(key, heldIdx);
        continue;
      }
    }

    const idx = result.length;
    result.push(i);
    idToIdx.set(i._id, idx);
    if (key) nameToIdx.set(key, idx);
  }

  return result.filter((x): x is LibraryItem => x !== null);
}

export function collectCrossIdDismissSiblings(
  item: LibraryItem,
  pool: LibraryItem[],
  candidateIds: Set<string>,
): LibraryItem[] {
  const dedupKey = cwNameKey(item);
  const seen = new Set<string>([item._id]);
  const siblings: LibraryItem[] = [];
  for (const s of pool) {
    if (s === item || seen.has(s._id)) continue;
    const sKey = cwNameKey(s);
    if (candidateIds.has(s._id) || (dedupKey != null && sKey != null && dedupKey === sKey)) {
      seen.add(s._id);
      candidateIds.add(s._id);
      siblings.push(s);
    }
  }
  return siblings;
}
