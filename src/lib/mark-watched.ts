import { meta as fetchMeta, narrowMediaType, type Meta } from "@/lib/cinemeta";
import { savePlayback } from "@/lib/playback-history";
import { pushWatched } from "@/lib/trakt/history";
import { markEpisodeWatched } from "@/lib/trakt/resolve";
import { stremioIdToTraktTarget } from "@/lib/trakt/ids";
import { getSession as getTraktSession } from "@/lib/trakt/session";
import { activeProfileId } from "@/lib/active-profile-id";
import { addToHistory as simklAddToHistory } from "@/lib/simkl/history";
import { resolveSimklTarget, stremioIdToSimklTarget } from "@/lib/simkl/ids";
import { clearSimklStatus } from "@/lib/simkl/list-status";
import {
  getSession as getSimklSession,
  isAuthenticated as simklConnected,
} from "@/lib/simkl/session";
import { setMovieWatchedLocal } from "@/lib/movie-watched";
import { clearLocalCw } from "@/lib/local-cw";
import { recordManualWatchedMeta, setManualWatchedMany } from "@/lib/manual-watched";
import { setWatchedFlag } from "@/lib/watched-flag";
import { recordWatchEvent } from "@/lib/watch-events";
import { readActiveStremioAuthKey } from "@/lib/auth";
import { cloudWriteId } from "@/lib/stremio";
import { markMovieWatchedStremio } from "@/lib/stremio-watched-sync";
import { syncSeriesWatchedToStremio } from "@/lib/stremio-episode-watched";
import { tmdbImdbCached } from "@/lib/providers/tmdb/tmdb-imdb-resolve";
import { airedOnly } from "@/lib/aired";

const ANIME_ID_RE = /^(kitsu|mal|anilist|anidb):/;

function uniqueAliases(...ids: Array<string | null | undefined>): string[] {
  const out: string[] = [];
  for (const id of ids) {
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

export async function markMovieWatched(
  meta: Meta,
  imdbId?: string | null,
  tmdbId?: string | number | null,
): Promise<void> {
  setMovieWatchedLocal(meta.id, true);
  savePlayback(meta.id, { title: meta.name, parsedTitle: meta.name });
  recordWatchEvent({
    id: meta.id,
    type: "movie",
    name: meta.name,
    poster: meta.poster,
    at: Date.now(),
  });
  const imdb = imdbId ?? (meta.id.startsWith("tt") ? meta.id : undefined);
  const rawTmdb = tmdbId ?? (meta.id.startsWith("tmdb:movie:") ? meta.id.split(":")[2] : undefined);
  const tmdb = typeof rawTmdb === "string" ? Number(rawTmdb) || undefined : (rawTmdb ?? undefined);
  const authKey = readActiveStremioAuthKey();
  const cid = authKey ? cloudWriteId(meta.id, imdb ?? null, !!imdb) : null;
  const writes: Promise<unknown>[] = [];
  if (authKey && cid) writes.push(markMovieWatchedStremio(authKey, meta, cid, true));
  const simklTarget =
    imdb || tmdb
      ? ({ kind: "movie", ids: { ...(imdb ? { imdb } : {}), ...(tmdb ? { tmdb } : {}) } } as const)
      : ((() => {
          const r = stremioIdToSimklTarget(meta.id);
          return r.ok && r.target.kind === "movie" ? r.target : null;
        })() ?? (await resolveSimklTarget(meta.id, "movie")));
  if (imdb || tmdb) {
    const ids = { ...(imdb ? { imdb } : {}), ...(tmdb ? { tmdb } : {}) };
    writes.push(pushWatched({ kind: "movie", ids }));
  }
  if (simklConnected() && simklTarget) {
    writes.push(simklAddToHistory(simklTarget));
  }
  await Promise.allSettled(writes);
}

export async function unmarkMovieWatched(
  meta: Meta,
  imdbId?: string | null,
  tmdbId?: string | number | null,
): Promise<void> {
  const cachedImdb = tmdbImdbCached(meta.id);
  const imdb = imdbId ?? (meta.id.startsWith("tt") ? meta.id : (cachedImdb ?? undefined));
  const rawTmdb = tmdbId ?? (meta.id.startsWith("tmdb:movie:") ? meta.id.split(":")[2] : undefined);
  const tmdb = typeof rawTmdb === "string" ? Number(rawTmdb) || undefined : (rawTmdb ?? undefined);
  for (const alias of uniqueAliases(meta.id, imdb, tmdb != null ? `tmdb:movie:${tmdb}` : null)) {
    setMovieWatchedLocal(alias, false);
    setWatchedFlag(alias, false);
  }
  const authKey = readActiveStremioAuthKey();
  const cid = authKey ? cloudWriteId(meta.id, imdb ?? null, !!imdb) : null;
  const writes: Promise<unknown>[] = [];
  if (authKey && cid) writes.push(markMovieWatchedStremio(authKey, meta, cid, false));
  const simklTarget =
    imdb || tmdb
      ? ({ kind: "movie", ids: { ...(imdb ? { imdb } : {}), ...(tmdb ? { tmdb } : {}) } } as const)
      : ((() => {
          const r = stremioIdToSimklTarget(meta.id);
          return r.ok && r.target.kind === "movie" ? r.target : null;
        })() ?? (await resolveSimklTarget(meta.id, "movie")));
  if (simklConnected() && simklTarget) {
    writes.push(clearSimklStatus(simklTarget));
  }
  await Promise.allSettled(writes);
}

function resolveSeriesImdb(meta: Meta, imdbId?: string | null): string | null {
  if (imdbId?.startsWith("tt")) return imdbId;
  if (meta.id.startsWith("tt")) return meta.id;
  const cached = tmdbImdbCached(meta.id);
  return cached?.startsWith("tt") ? cached : null;
}

async function releasedEpisodes(
  meta: Meta,
  imdbId?: string | null,
): Promise<Array<{ season: number; episode: number }>> {
  const fetchId = resolveSeriesImdb(meta, imdbId) ?? meta.id;
  const source = meta.videos?.length
    ? meta
    : ((await fetchMeta("series", fetchId).catch(() => null)) ?? meta);
  const ordered: Array<{ season: number; episode: number; rel: string | null }> = [];
  for (const v of source.videos ?? []) {
    const season = v.season ?? 0;
    const episode = v.episode ?? v.number;
    if (season < 1 || episode == null) continue;
    ordered.push({ season, episode, rel: v.released ?? v.firstAired ?? null });
  }
  ordered.sort((a, b) => a.season - b.season || a.episode - b.episode);
  return airedOnly(ordered, (v) => v.rel).map(({ season, episode }) => ({ season, episode }));
}

export async function markMetaWatched(
  meta: Meta,
  imdbId?: string | null,
  tmdbId?: string | number | null,
): Promise<void> {
  setWatchedFlag(meta.id, true);
  if (narrowMediaType(meta.type) === "movie") {
    await markMovieWatched(meta, imdbId, tmdbId);
    return;
  }
  recordManualWatchedMeta(meta.id, {
    type: "series",
    name: meta.name,
    poster: meta.poster,
    background: meta.background,
    markedAt: new Date().toISOString(),
  });
  recordWatchEvent({
    id: meta.id,
    type: "series",
    name: meta.name,
    poster: meta.poster,
    at: Date.now(),
  });
  const ownerProfile = activeProfileId();
  const ownerSession = getTraktSession();
  const ownerSimkl = getSimklSession();
  const resolvedImdb = resolveSeriesImdb(meta, imdbId);
  const eps = await releasedEpisodes(meta, resolvedImdb);
  if (activeProfileId() !== ownerProfile) return;
  if (eps.length > 0) setManualWatchedMany(meta.id, eps, true);
  void syncSeriesWatchedToStremio(meta, resolvedImdb);
  const isAnime = ANIME_ID_RE.test(meta.id);
  const imdb = resolvedImdb ?? (meta.id.startsWith("tt") ? meta.id : undefined);
  const rawTmdb = tmdbId ?? (meta.id.startsWith("tmdb:tv:") ? meta.id.split(":")[2] : undefined);
  const tmdb = typeof rawTmdb === "string" ? Number(rawTmdb) || undefined : (rawTmdb ?? undefined);
  if (!isAnime && eps.length > 0) {
    for (const episode of eps) {
      if (activeProfileId() !== ownerProfile || getTraktSession() !== ownerSession) break;
      const resolved = stremioIdToTraktTarget(imdb ?? meta.id, episode);
      if (resolved.ok) await markEpisodeWatched(resolved.target, imdb ?? meta.id);
    }
  }
  if (activeProfileId() === ownerProfile && simklConnected() && getSimklSession() === ownerSimkl) {
    const simklTarget =
      !isAnime && (imdb || tmdb)
        ? ({ kind: "show", ids: { ...(imdb ? { imdb } : {}), ...(tmdb ? { tmdb } : {}) } } as const)
        : await resolveSimklTarget(meta.id, "series");
    if (simklTarget && activeProfileId() === ownerProfile && getSimklSession() === ownerSimkl) {
      await simklAddToHistory(simklTarget, meta.id);
    }
  }
}

export async function unmarkMetaWatched(
  meta: Meta,
  imdbId?: string | null,
  tmdbId?: string | number | null,
): Promise<void> {
  if (narrowMediaType(meta.type) === "movie") {
    await unmarkMovieWatched(meta, imdbId, tmdbId);
    return;
  }
  const ownerProfile = activeProfileId();
  const ownerSimkl = getSimklSession();
  const isAnime = ANIME_ID_RE.test(meta.id);
  const resolvedImdb = resolveSeriesImdb(meta, imdbId);
  const rawTmdb = tmdbId ?? (meta.id.startsWith("tmdb:tv:") ? meta.id.split(":")[2] : undefined);
  const tmdb = typeof rawTmdb === "string" ? Number(rawTmdb) || undefined : (rawTmdb ?? undefined);
  const aliases = isAnime
    ? uniqueAliases(meta.id)
    : uniqueAliases(meta.id, resolvedImdb, tmdb != null ? `tmdb:tv:${tmdb}` : null);
  for (const alias of aliases) {
    setWatchedFlag(alias, false);
    clearLocalCw(alias);
  }
  const eps = await releasedEpisodes(meta, resolvedImdb);
  if (activeProfileId() !== ownerProfile) return;
  if (eps.length > 0) setManualWatchedMany(meta.id, eps, false);
  void syncSeriesWatchedToStremio(meta, resolvedImdb);
  if (simklConnected() && getSimklSession() === ownerSimkl) {
    const simklTarget =
      !isAnime && (resolvedImdb || tmdb)
        ? ({
            kind: "show",
            ids: { ...(resolvedImdb ? { imdb: resolvedImdb } : {}), ...(tmdb ? { tmdb } : {}) },
          } as const)
        : await resolveSimklTarget(meta.id, "series");
    if (simklTarget && activeProfileId() === ownerProfile && getSimklSession() === ownerSimkl) {
      await clearSimklStatus(simklTarget).catch(() => {});
    }
  }
}
