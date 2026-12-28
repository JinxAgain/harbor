import assert from "node:assert/strict";
import test from "node:test";
import {
  enrichPlayEpisodesWithTmdb,
  isUpcomingAirDate,
  parseCinemetaRating,
  reconcileSeasonCounts,
  reconcileSeasonEpisodesWithCinemeta,
  type CinemetaVideoLike,
  type TmdbEpisodeLike,
} from "../src/lib/episodes/reconcile-cinemeta.ts";

function tmdbEp(
  episodeNumber: number,
  airDate: string,
  opts?: Partial<TmdbEpisodeLike>,
): TmdbEpisodeLike {
  return {
    id: 6000 + episodeNumber,
    seasonNumber: 6,
    episodeNumber,
    name: `TMDB Ep ${episodeNumber}`,
    overview: `TMDB overview ${episodeNumber}`,
    stillPath: `/still-${episodeNumber}.jpg`,
    airDate,
    runtime: 22,
    voteAverage: 8.1,
    ...opts,
  };
}

function cmEp(episode: number, released: string, name: string, rating?: string): CinemetaVideoLike {
  return {
    id: `tt0108778:6:${episode}`,
    season: 6,
    episode,
    number: episode,
    name,
    released: `${released}T00:00:00.000Z`,
    thumbnail: `https://episodes.metahub.space/tt0108778/6/${episode}/w780.jpg`,
    rating,
  };
}

// Mirrors Friends Season 6: TMDB merges E15+E16 and E24+E25 into 23 episodes,
// whereas IMDb/Cinemeta split them into 25 episodes.
const FRIENDS_S6_TMDB: TmdbEpisodeLike[] = [
  ...Array.from({ length: 14 }, (_, i) =>
    tmdbEp(i + 1, `1999-09-${String(i + 1).padStart(2, "0")}`),
  ),
  tmdbEp(15, "2000-02-17", { name: "The One That Could Have Been", runtime: 44 }),
  tmdbEp(16, "2000-02-24", { name: "The One With Unagi" }),
  tmdbEp(17, "2000-03-09", { name: "The One Where Ross Dates a Student" }),
  tmdbEp(18, "2000-03-23", { name: "The One With Joey's Fridge" }),
  tmdbEp(19, "2000-04-13", { name: "The One With Mac and C.H.E.E.S.E." }),
  tmdbEp(20, "2000-04-27", { name: "The One Where Ross Meets Elizabeth's Dad" }),
  tmdbEp(21, "2000-05-04", { name: "The One Where Paul's the Man" }),
  tmdbEp(22, "2000-05-11", { name: "The One With the Ring" }),
  tmdbEp(23, "2000-05-18", { name: "The One With the Proposal", runtime: 44, voteAverage: 9.0 }),
];

const FRIENDS_S6_CINEMETA: CinemetaVideoLike[] = [
  ...Array.from({ length: 14 }, (_, i) =>
    cmEp(i + 1, `1999-09-${String(i + 1).padStart(2, "0")}`, `CM Ep ${i + 1}`, "7.5"),
  ),
  cmEp(15, "2000-02-17", "The One That Could Have Been (1)", "7.3"),
  cmEp(16, "2000-02-17", "The One That Could Have Been (2)", "7.7"),
  cmEp(17, "2000-02-24", "The One With Unagi", "7.5"),
  cmEp(18, "2000-03-09", "The One Where Ross Dates A Student", "7.5"),
  cmEp(19, "2000-03-23", "The One With Joey's Fridge", "7.5"),
  cmEp(20, "2000-04-13", "The One With Mac And C.H.E.E.S.E.", "6.8"),
  cmEp(21, "2000-04-27", "The One Where Ross Meets Elizabeth's Dad", "7.5"),
  cmEp(22, "2000-05-04", "The One Where Paul's The Man", "7.3"),
  cmEp(23, "2000-05-11", "The One With The Ring", "7.4"),
  cmEp(24, "2000-05-18", "The One With The Proposal (1)", "7.5"),
  cmEp(25, "2000-05-18", "The One With The Proposal (2)", "7.8"),
];

test("parseCinemetaRating parses valid ratings and rejects invalid values", () => {
  assert.equal(parseCinemetaRating("7.8"), 7.8);
  assert.equal(parseCinemetaRating(8.5), 8.5);
  assert.equal(parseCinemetaRating("0"), undefined);
  assert.equal(parseCinemetaRating("-1"), undefined);
  assert.equal(parseCinemetaRating("11"), undefined);
  assert.equal(parseCinemetaRating("N/A"), undefined);
  assert.equal(parseCinemetaRating(undefined), undefined);
});

test("reconcileSeasonEpisodesWithCinemeta aligns shifted merged two-part episodes", () => {
  const reconciled = reconcileSeasonEpisodesWithCinemeta(FRIENDS_S6_TMDB, FRIENDS_S6_CINEMETA, 6);

  assert.equal(reconciled.length, 25);
  const ids = new Set(reconciled.map((e) => e.id));
  assert.equal(ids.size, 25, "every reconciled episode must have a unique id");
  assert.deepEqual(
    reconciled.map((e) => e.episodeNumber),
    Array.from({ length: 25 }, (_, i) => i + 1),
  );

  // Split middle two-parter retains distinct titles/ratings and shares TMDB E15 still.
  assert.equal(reconciled[14].name, "The One That Could Have Been (1)");
  assert.equal(reconciled[14].stillPath, "/still-15.jpg");
  assert.equal(reconciled[14].voteAverage, 7.3);
  assert.equal(reconciled[15].name, "The One That Could Have Been (2)");
  assert.equal(reconciled[15].stillPath, "/still-15.jpg");
  assert.equal(reconciled[15].voteAverage, 7.7);

  // Mid-season episodes realign by air date instead of shifting off by one.
  assert.equal(reconciled[16].name, "The One With Unagi");
  assert.equal(reconciled[16].stillPath, "/still-16.jpg");
  assert.equal(reconciled[22].name, "The One With the Ring");
  assert.equal(reconciled[22].stillPath, "/still-22.jpg");

  // Finale two-parter appears with distinct titles/ratings and inherits TMDB E23 still.
  assert.equal(reconciled[23].name, "The One With The Proposal (1)");
  assert.equal(reconciled[23].stillPath, "/still-23.jpg");
  assert.equal(reconciled[23].voteAverage, 7.5);
  assert.equal(reconciled[24].name, "The One With The Proposal (2)");
  assert.equal(reconciled[24].stillPath, "/still-23.jpg");
  assert.equal(reconciled[24].voteAverage, 7.8);
});

test("reconcileSeasonEpisodesWithCinemeta preserves TMDB data when counts match and fills missing ratings", () => {
  const tmdb = [
    tmdbEp(1, "2024-01-01", { voteAverage: null }),
    tmdbEp(2, "2024-01-08", { voteAverage: 8.6 }),
  ];
  const cm = [cmEp(1, "2024-01-01", "CM One", "7.9"), cmEp(2, "2024-01-08", "CM Two", "8.1")];

  const reconciled = reconcileSeasonEpisodesWithCinemeta(tmdb, cm, 6);
  assert.equal(reconciled.length, 2);
  assert.equal(reconciled[0].name, "TMDB Ep 1");
  assert.equal(reconciled[0].voteAverage, 7.9);
  assert.equal(reconciled[1].voteAverage, 8.6);

  const unchanged = reconcileSeasonEpisodesWithCinemeta(
    [tmdbEp(1, "2024-01-01")],
    [cmEp(1, "2024-01-01", "CM One", "7.9")],
    6,
  );
  assert.equal(unchanged.length, 1);
  assert.equal(unchanged[0].voteAverage, 8.1);
});

test("reconcileSeasonCounts raises episodeCount when Cinemeta has more episodes", () => {
  const seasons = [
    { seasonNumber: 5, episodeCount: 24 },
    { seasonNumber: 6, episodeCount: 23 },
  ];
  const next = reconcileSeasonCounts(seasons, FRIENDS_S6_CINEMETA);
  assert.equal(next[0].episodeCount, 24);
  assert.equal(next[1].episodeCount, 25);
});

test("enrichPlayEpisodesWithTmdb attaches aligned TMDB stills and preserves split titles", () => {
  const playEps = FRIENDS_S6_CINEMETA.map((c) => ({
    season: 6,
    episode: c.episode!,
    name: c.name,
    airDate: c.released,
    still: c.thumbnail,
    rating: parseCinemetaRating(c.rating),
  }));

  const { episodes, tmdbStills } = enrichPlayEpisodesWithTmdb(playEps, FRIENDS_S6_TMDB, (p) =>
    p ? `https://image.tmdb.org/t/p/w300${p}` : undefined,
  );

  assert.equal(tmdbStills.get("6:24"), "https://image.tmdb.org/t/p/w300/still-23.jpg");
  assert.equal(tmdbStills.get("6:25"), "https://image.tmdb.org/t/p/w300/still-23.jpg");
  assert.equal(tmdbStills.get("6:17"), "https://image.tmdb.org/t/p/w300/still-16.jpg");
  assert.equal(episodes[23].name, "The One With The Proposal (1)");
  assert.equal(episodes[24].name, "The One With The Proposal (2)");
});

test("isUpcomingAirDate treats past/today as aired and strictly future dates as upcoming", () => {
  const now = new Date(2026, 5, 15, 12, 0, 0); // 2026-06-15 local
  assert.equal(isUpcomingAirDate("2000-05-18", now), false);
  assert.equal(isUpcomingAirDate("2026-06-15", now), false);
  assert.equal(isUpcomingAirDate("2026-06-16", now), true);
  assert.equal(isUpcomingAirDate(undefined, now), false);
  assert.equal(isUpcomingAirDate("not-a-date", now), false);
});
