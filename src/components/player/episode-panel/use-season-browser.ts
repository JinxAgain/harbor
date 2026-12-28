import { useEffect, useMemo, useState } from "react";
import type { Meta } from "@/lib/cinemeta";
import { enrichPlayEpisodesWithTmdb } from "@/lib/episodes/reconcile-cinemeta";
import {
  animeSeriesFromStreamId,
  fetchSeasonEpisodes,
  fetchSeasonList,
  isAnimeId,
} from "@/lib/series-episodes";
import { useSettings } from "@/lib/settings";
import { harborImdbEpisodes } from "@/lib/providers/harbor-imdb";
import { omdbSeasonRatings } from "@/lib/providers/omdb";
import {
  applyTmdbEpisodeNames,
  needsTmdbEpisodeNames,
  tmdbEpisodeNames,
  tmdbSeasonEpisodes,
} from "@/lib/providers/tmdb";
import { tmdbIdFromImdb } from "@/lib/providers/tmdb/tmdb-imdb-resolve";
import { tmdbLanguageIso } from "@/lib/providers/tmdb/tmdb-client";
import { tmdbStillUrl } from "@/lib/providers/tmdb/tmdb-image-rungs";
import { tvdbEpisodes, tvdbLangFromIso1, tvdbSeriesByImdb } from "@/lib/providers/tvdb";
import { fetchTvdbProxyImages, pickTvdbImage, type TvdbImageMap } from "@/lib/providers/tvdb-proxy";
import type { PlayEpisode } from "@/lib/view";
import { useImdbId } from "@/views/play-picker/use-imdb-id";

export function useSeasonBrowser(
  meta: Meta,
  current: PlayEpisode | undefined,
  open: boolean,
): {
  seasons: number[];
  season: number;
  setSeason: (n: number) => void;
  episodes: PlayEpisode[];
  loading: boolean;
  imdbRatings: Map<string, number>;
  fallbackStillsByKey: Map<string, string[]>;
} {
  const { settings } = useSettings();
  const effMeta = useMemo<Meta>(() => {
    if (!isAnimeId(meta.id)) return meta;
    const base = animeSeriesFromStreamId(current?.kitsuStreamId);
    return base && base !== meta.id ? { ...meta, id: base } : meta;
  }, [meta, current?.kitsuStreamId]);
  const [seasons, setSeasons] = useState<number[]>([]);
  const [season, setSeason] = useState<number>(current?.imdbSeason ?? current?.season ?? 1);
  const [episodes, setEpisodes] = useState<PlayEpisode[]>([]);
  const [loading, setLoading] = useState(false);
  const [harborImdb, setHarborImdb] = useState<Map<string, number>>(new Map());
  const [omdbRatings, setOmdbRatings] = useState<Map<number, number>>(new Map());
  const [tmdbStills, setTmdbStills] = useState<Map<string, string>>(new Map());
  const [tvdbKeyStills, setTvdbKeyStills] = useState<Map<number, string>>(new Map());
  const [tvdbProxyStills, setTvdbProxyStills] = useState<TvdbImageMap>({});

  const resolvedImdb = useImdbId(effMeta, settings.tmdbKey).id;
  const episodeImdb = useMemo(
    () => episodes.find((e) => e.imdbId?.startsWith("tt"))?.imdbId ?? null,
    [episodes],
  );
  const imdbId =
    resolvedImdb ??
    (current?.imdbId?.startsWith("tt") ? current.imdbId : null) ??
    episodeImdb ??
    (effMeta.id.startsWith("tt") ? effMeta.id : null);

  useEffect(() => {
    if (!open || !imdbId) {
      setHarborImdb(new Map());
      return;
    }
    let cancelled = false;
    setHarborImdb(new Map());
    void harborImdbEpisodes(imdbId).then((map) => {
      if (!cancelled && map.size > 0) setHarborImdb(map);
    });
    return () => {
      cancelled = true;
    };
  }, [open, imdbId]);

  useEffect(() => {
    if (!open || !settings.omdbKey || !imdbId || season < 1) {
      setOmdbRatings(new Map());
      return;
    }
    let cancelled = false;
    void omdbSeasonRatings(settings.omdbKey, imdbId, season)
      .then((map) => {
        if (!cancelled) setOmdbRatings(map);
      })
      .catch(() => {
        if (!cancelled) setOmdbRatings(new Map());
      });
    return () => {
      cancelled = true;
    };
  }, [open, settings.omdbKey, imdbId, season]);

  const imdbRatings = useMemo(() => {
    if (omdbRatings.size === 0) return harborImdb;
    const merged = new Map(harborImdb);
    for (const [epNum, rating] of omdbRatings) {
      const k = `${season}:${epNum}`;
      if (!merged.has(k)) merged.set(k, rating);
    }
    return merged;
  }, [harborImdb, omdbRatings, season]);

  useEffect(() => {
    if (!open || !imdbId || season < 1) {
      setTvdbKeyStills(new Map());
      setTvdbProxyStills({});
      return;
    }
    let cancelled = false;
    if (settings.tvdbKey) {
      setTvdbProxyStills({});
      void (async () => {
        const seriesId = await tvdbSeriesByImdb(settings.tvdbKey, imdbId).catch(() => null);
        if (!seriesId || cancelled) return;
        const eps = await tvdbEpisodes(
          settings.tvdbKey,
          seriesId,
          season,
          tvdbLangFromIso1(tmdbLanguageIso()),
        ).catch(() => []);
        if (cancelled) return;
        const map = new Map<number, string>();
        for (const e of eps) {
          if (e.image) map.set(e.number, e.image);
        }
        setTvdbKeyStills(map);
      })();
    } else {
      setTvdbKeyStills(new Map());
      void fetchTvdbProxyImages({ imdb: imdbId })
        .then((map) => {
          if (!cancelled) setTvdbProxyStills(map);
        })
        .catch(() => {
          if (!cancelled) setTvdbProxyStills({});
        });
    }
    return () => {
      cancelled = true;
    };
  }, [open, settings.tvdbKey, imdbId, season]);

  useEffect(() => {
    if (open) setSeason(current?.imdbSeason ?? current?.season ?? 1);
  }, [open, meta.id, current?.imdbSeason, current?.season]);

  useEffect(() => {
    if (!open || (effMeta.type !== "series" && !isAnimeId(effMeta.id))) return;
    let cancelled = false;
    fetchSeasonList(effMeta, { tmdbKey: settings.tmdbKey })
      .then((s) => {
        if (cancelled) return;
        setSeasons(s);
        if (s.length > 0) {
          setSeason((cur) => (s.includes(cur) ? cur : s[0]));
        }
      })
      .catch(() => {
        if (!cancelled) setSeasons([]);
      });
    return () => {
      cancelled = true;
    };
  }, [open, effMeta, settings.tmdbKey]);

  useEffect(() => {
    if (!open || (effMeta.type !== "series" && !isAnimeId(effMeta.id))) {
      setEpisodes([]);
      setTmdbStills(new Map());
      return;
    }
    let cancelled = false;
    setLoading(true);
    setTmdbStills(new Map());

    const enrichWithTmdb = async (eps: PlayEpisode[]) => {
      if (!settings.tmdbKey || effMeta.id.startsWith("tmdb:tv:") || season < 1) return;
      const targetImdb = imdbId ?? eps.find((e) => e.imdbId?.startsWith("tt"))?.imdbId ?? null;
      if (!targetImdb) return;
      const resolved = await tmdbIdFromImdb(settings.tmdbKey, targetImdb, "series").catch(
        () => null,
      );
      const match = resolved ? /^tmdb:tv:(\d+)$/.exec(resolved) : null;
      const tvId = match ? Number(match[1]) : null;
      if (tvId == null || cancelled) return;
      const tmdbEps = await tmdbSeasonEpisodes(settings.tmdbKey, tvId, season).catch(() => []);
      if (cancelled || tmdbEps.length === 0) return;
      const { episodes: enriched, tmdbStills: stills } = enrichPlayEpisodesWithTmdb(
        eps,
        tmdbEps,
        tmdbStillUrl,
      );
      if (stills.size > 0) setTmdbStills(stills);
      if (enriched !== eps) setEpisodes(enriched);
    };

    const overlayTmdbNames = (eps: PlayEpisode[]) => {
      if (!settings.tmdbKey || effMeta.id.startsWith("tmdb:tv:")) return;
      if (!needsTmdbEpisodeNames(eps)) return;
      void tmdbEpisodeNames(settings.tmdbKey, effMeta.id, season)
        .then((names) => {
          if (cancelled || names.size === 0) return;
          setEpisodes((prev) => applyTmdbEpisodeNames(prev, names));
        })
        .catch(() => {});
    };

    fetchSeasonEpisodes(effMeta, season, { tmdbKey: settings.tmdbKey })
      .then((eps) => {
        if (cancelled) return;
        setEpisodes(eps);
        overlayTmdbNames(eps);
        void enrichWithTmdb(eps);
      })
      .catch(() => {
        if (!cancelled) setEpisodes([]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, effMeta, season, settings.tmdbKey, imdbId]);

  const fallbackStillsByKey = useMemo(() => {
    const out = new Map<string, string[]>();
    for (const ep of episodes) {
      const key = `${ep.season}:${ep.episode}`;
      const list: string[] = [];
      const tmdbStill = tmdbStills.get(key);
      if (tmdbStill) list.push(tmdbStill);
      const tvdbDirect = tvdbKeyStills.get(ep.imdbEpisode ?? ep.episode);
      if (tvdbDirect && !list.includes(tvdbDirect)) list.push(tvdbDirect);
      if (Object.keys(tvdbProxyStills).length > 0) {
        const proxyStill = pickTvdbImage(tvdbProxyStills, {
          seasonNumber: ep.season,
          number: ep.episode,
          absoluteNumber: ep.absoluteNumber,
          imdbSeason: ep.imdbSeason,
          imdbEpisode: ep.imdbEpisode,
        });
        if (proxyStill && !list.includes(proxyStill)) list.push(proxyStill);
      }
      if (list.length > 0) out.set(key, list);
    }
    return out;
  }, [episodes, tmdbStills, tvdbKeyStills, tvdbProxyStills]);

  return { seasons, season, setSeason, episodes, loading, imdbRatings, fallbackStillsByKey };
}
