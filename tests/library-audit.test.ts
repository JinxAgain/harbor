// @ts-expect-error Node test types are intentionally outside the browser tsconfig.
import assert from "node:assert/strict";
// @ts-expect-error Node test types are intentionally outside the browser tsconfig.
import { readFileSync } from "node:fs";
// @ts-expect-error Node test types are intentionally outside the browser tsconfig.
import test from "node:test";
import ts from "typescript";

function compile(
  path: string,
  mocks: Record<string, unknown>,
  globals: Record<string, unknown> = {},
) {
  const module = { exports: {} as any };
  const code = ts.transpileModule(readFileSync(path, "utf8"), {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;
  new Function("require", "module", "exports", ...Object.keys(globals), code)(
    (id: string) => {
      assert.ok(id in mocks, `unexpected import ${id} in ${path}`);
      return mocks[id];
    },
    module,
    module.exports,
    ...Object.values(globals),
  );
  return module.exports;
}

const libraryId = compile("src/lib/library-id.ts", {});

function makeStore() {
  const ls = new Map<string, string>();
  return compile(
    "src/lib/simkl/activities/store.ts",
    {
      "@/lib/active-profile-id": { activeProfileId: () => "u1" },
      "@/lib/storage-recovery": { setItemWithRecovery: () => true },
      "@/lib/idb-cache": {
        idbCacheGet: async () => null,
        idbCacheSet: async () => {},
        idbCacheDelete: async () => {},
      },
    },
    {
      localStorage: {
        getItem: (k: string) => ls.get(k) ?? null,
        setItem: (k: string, v: string) => ls.set(k, v),
        removeItem: (k: string) => ls.delete(k),
      },
    },
  );
}

test("library-id normalizes bare tmdb/tvdb/episode IDs, detects addon-baked posters, and ranks canonical IDs", () => {
  assert.equal(libraryId.normalizeMediaId("tmdb:1668", "series"), "tmdb:tv:1668");
  assert.equal(libraryId.normalizeMediaId("tmdb:1668", "movie"), "tmdb:movie:1668");
  assert.equal(libraryId.normalizeMediaId("tmdb:series:1668", "series"), "tmdb:tv:1668");
  assert.equal(libraryId.normalizeMediaId("tmdb:tv:1668:1:2", "series"), "tmdb:tv:1668");
  assert.equal(libraryId.normalizeMediaId("tvdb:79168", "series"), "tvdb:series:79168");
  assert.equal(libraryId.normalizeMediaId("tt0108778:1:1", "series"), "tt0108778");
  assert.equal(libraryId.bareTmdbId("tmdb:tv:1668"), "tmdb:1668");

  assert.equal(
    libraryId.isAddonBakedPosterUrl(
      "https://api.ratingposterdb.com/t0-free-rpdb/imdb/poster-default/tt123.jpg",
    ),
    true,
  );
  assert.equal(libraryId.isAddonBakedPosterUrl("https://simkl.in/posters/12345_m.jpg"), false);
  assert.equal(
    libraryId.pickCleanPoster(
      "https://api.ratingposterdb.com/t0-free-rpdb/imdb/poster-default/tt123.jpg",
      "https://simkl.in/posters/12345_m.jpg",
    ),
    "https://simkl.in/posters/12345_m.jpg",
  );
  assert.equal(
    libraryId.pickCleanPoster(
      "https://api.ratingposterdb.com/t0-free-rpdb/imdb/poster-default/tt123.jpg",
    ),
    undefined,
  );

  assert.equal(libraryId.preferCanonicalId("tmdb:tv:1668", "tt0108778"), "tt0108778");
  assert.equal(libraryId.preferCanonicalId("tt0108778", "tmdb:tv:1668"), "tt0108778");
  assert.equal(libraryId.preferCanonicalId("tt999", "kitsu:42", true), "kitsu:42");
});

test("buildWatchingBuckets deduplicates bare tmdb/tvdb against Simkl, excludes completed/hold/dropped, and collapses bridged Stremio twins", () => {
  const store = makeStore();
  const cache = store.emptyCache();
  cache.items["1"] = {
    simklId: 1,
    type: "show",
    title: "Win or Lose",
    year: 2025,
    status: "watching",
    userRating: null,
    watchedAt: "2026-10-05T00:00:00Z",
    nextToWatch: "S01E02",
    totalEpisodesCount: 8,
    notAiredEpisodesCount: 0,
    watchedEpisodesCount: 1,
    poster: "winposter",
    ids: { simkl: 1, imdb: "tt14240288", tmdb: 114621, tvdb: 393409 },
  };
  cache.items["2"] = {
    simklId: 2,
    type: "show",
    title: "Completed Show",
    year: 2020,
    status: "completed",
    userRating: null,
    watchedAt: "2026-10-01T00:00:00Z",
    ids: { simkl: 2, imdb: "tt0200", tmdb: 200, tvdb: 2000 },
  };
  for (const item of Object.values(cache.items) as any[]) store.indexItem(cache, item, item.ids);
  store.saveLocalCache(cache);

  const watchingMerge = compile("src/views/library/watching-merge.ts", {
    "@/lib/library-id": libraryId,
    "@/lib/simkl/activities": store,
    "@/lib/stremio": { isCwMember: () => true },
    "@/lib/watched-flag": { isWatchedFlagged: () => false },
    "./shared": { parseTs: (s: string | null | undefined) => (s ? Date.parse(s) : null) },
  });

  const resolved = new Map([
    ["tmdb:tv:247718", { tmdbId: "tmdb:tv:247718", imdbId: "tt31510819" }],
    ["tt31510819", { tmdbId: "tmdb:tv:247718", imdbId: "tt31510819" }],
  ]);

  const buckets = watchingMerge.buildWatchingBuckets(
    store.getLocalCache(),
    [
      // Duplicate of Simkl watching item via bare tmdb:<id>
      {
        _id: "tmdb:114621",
        type: "series",
        name: "Win or Lose",
        poster: "https://api.ratingposterdb.com/key/imdb/poster-default/tt14240288.jpg",
        removed: false,
        state: { timeOffset: 100, lastWatched: "2026-10-04T00:00:00Z" },
      },
      // Completed Simkl show stored in Stremio via tvdb:<id> must be excluded
      {
        _id: "tvdb:2000",
        type: "series",
        name: "Completed Show",
        removed: false,
        state: { timeOffset: 100, lastWatched: "2026-10-04T00:00:00Z" },
      },
      // Bridged non-Simkl twins (MobLand: bare tmdb + imdb) must collapse into 1 canonical card
      {
        _id: "tmdb:247718",
        type: "series",
        name: "MobLand",
        poster: "https://api.ratingposterdb.com/key/imdb/poster-default/tt31510819.jpg",
        removed: false,
        state: { timeOffset: 100, lastWatched: "2026-10-03T00:00:00Z" },
      },
      {
        _id: "tt31510819",
        type: "series",
        name: "MobLand",
        poster: "https://images.metahub.space/poster/medium/tt31510819/img",
        removed: false,
        state: { timeOffset: 100, lastWatched: "2026-10-06T00:00:00Z" },
      },
    ],
    [],
    [],
    { simklCache: store.getLocalCache(), resolved },
  );

  assert.equal(buckets.unwatched.filter((e: any) => e.meta.name === "Win or Lose").length, 1);
  assert.equal(
    buckets.unwatched.some((e: any) => e.meta.name === "Completed Show"),
    false,
  );
  const mobland = buckets.unwatched.filter((e: any) => e.meta.name === "MobLand");
  assert.equal(mobland.length, 1);
  assert.equal(mobland[0].meta.id, "tt31510819");
  assert.equal(mobland[0].meta.poster, "https://images.metahub.space/poster/medium/tt31510819/img");
  assert.deepEqual(mobland[0].stremioIds, ["tmdb:247718", "tt31510819"]);

  store.resetForProfile();
});

test("mergeWatchlist canonicalizes bare tmdb/tvdb, collapses twins, strips RPDB posters, and preserves all stremioIds", () => {
  const store = makeStore();
  const cache = store.emptyCache();
  cache.items["10"] = {
    simklId: 10,
    type: "show",
    title: "Friends",
    year: 1994,
    status: "watching",
    userRating: null,
    watchedAt: "2026-10-05T00:00:00Z",
    poster: "friendsposter",
    ids: { simkl: 10, imdb: "tt0108778", tmdb: 1668, tvdb: 79168 },
  };
  store.indexItem(cache, cache.items["10"], cache.items["10"].ids);

  const tab = compile("src/views/library/watchlist-tab.tsx", {
    react: {
      useCallback: (fn: unknown) => fn,
      useEffect() {},
      useMemo: (fn: () => unknown) => fn(),
      useRef: () => ({ current: 0 }),
      useState: (v: unknown) => [v, () => {}],
    },
    "react/jsx-runtime": { jsx() {}, jsxs() {}, Fragment() {} },
    "@/lib/auth": {},
    "@/lib/settings": {},
    "@/lib/trakt/watchlist": {},
    "@/lib/trakt/provider": {},
    "@/lib/trakt/ids": {},
    "@/lib/simkl/ids": {},
    "@/lib/simkl/activities": {},
    "@/lib/simkl/provider": {},
    "@/lib/simkl/watchlist": {},
    "@/lib/simkl/session": {},
    "@/lib/watchlist": {},
    "@/lib/watchlist-sync": {},
    "@/lib/i18n": {},
    "./featured-context": {},
    "./use-library-id-bridge": {},
    "@/lib/library-id": libraryId,
    "@/lib/trakt/to-meta": compile("src/lib/trakt/to-meta.ts", {}),
    "@/lib/stremio": { libraryMetaType: (t: string) => (t === "movie" ? "movie" : "series") },
    "./shared": { parseTs: (s: string | null | undefined) => (s ? Date.parse(s) : null) },
  });

  const merged = tab.mergeWatchlist(
    [],
    [
      {
        _id: "tmdb:1668",
        type: "series",
        name: "Friends",
        poster: "https://api.ratingposterdb.com/key/imdb/poster-default/tt0108778.jpg",
        removed: false,
        _mtime: "2026-10-01T00:00:00Z",
      },
      {
        _id: "tvdb:79168",
        type: "series",
        name: "Friends",
        removed: false,
        _mtime: "2026-10-02T00:00:00Z",
      },
    ],
    [],
    [
      {
        type: "show",
        category: "show",
        status: "watching",
        title: "Friends",
        year: 1994,
        ids: { simkl: 10, imdb: "tt0108778", tmdb: 1668, tvdb: 79168 },
        watchedAt: "2026-10-05T00:00:00Z",
        poster: "friendsposter",
      },
    ],
    { simklCache: cache },
  );

  assert.equal(merged.length, 1);
  assert.equal(merged[0].meta.id, "tt0108778");
  assert.equal(merged[0].meta.releaseInfo, "1994");
  assert.equal(merged[0].meta.poster, "https://simkl.in/posters/friendsposter_m.jpg");
  assert.deepEqual(merged[0].stremioIds, ["tmdb:1668", "tvdb:79168"]);
  assert.equal(merged[0].stremioId, "tmdb:1668");
});

test("mergeHistory upgrades canonical IDs, preserves stremioIds, and keeps TMDB-only Trakt entries", () => {
  const store = makeStore();
  const cache = store.emptyCache();
  cache.items["20"] = {
    simklId: 20,
    type: "show",
    title: "Friends",
    year: 1994,
    status: "watching",
    userRating: null,
    watchedAt: "2026-10-05T00:00:00Z",
    poster: "friendsposter",
    ids: { simkl: 20, imdb: "tt0108778", tmdb: 1668, tvdb: 79168 },
  };
  store.indexItem(cache, cache.items["20"], cache.items["20"].ids);

  const historyMerge = compile("src/views/library/history-merge.ts", {
    "@/lib/library-id": libraryId,
    "@/lib/stremio": {
      episodeFromVideoId: () => null,
      libraryMetaType: (t: string) => (t === "movie" ? "movie" : "series"),
    },
    "./shared": { parseTs: (s: string | null | undefined) => (s ? Date.parse(s) : null) },
  });

  const merged = historyMerge.mergeHistory(
    [
      {
        _id: "tmdb:1668",
        type: "series",
        name: "Friends",
        poster: "https://api.ratingposterdb.com/key/imdb/poster-default/tt0108778.jpg",
        _mtime: "2026-10-01T00:00:00Z",
        state: { flaggedWatched: 1, lastWatched: "2026-10-01T00:00:00Z" },
      },
      {
        _id: "tt0108778",
        type: "series",
        name: "Friends",
        _mtime: "2026-10-02T00:00:00Z",
        state: { flaggedWatched: 1, lastWatched: "2026-10-02T00:00:00Z" },
      },
    ],
    [
      {
        id: 1,
        type: "movie",
        title: "Trakt TMDB Only Movie",
        tmdb: 99999,
        watchedAt: "2026-10-03T00:00:00Z",
      },
    ],
    [],
    { simklCache: cache },
  );

  assert.equal(merged.length, 2);
  const friends = merged.find((e: any) => e.meta.name === "Friends");
  assert.equal(friends.meta.id, "tt0108778");
  assert.equal(friends.meta.poster, "https://simkl.in/posters/friendsposter_m.jpg");
  assert.deepEqual(friends.stremioIds, ["tmdb:1668", "tt0108778"]);
  assert.ok(merged.some((e: any) => e.meta.id === "tmdb:movie:99999"));
});

test("getMetaWatchBadge resolves Simkl badges for bare tmdb, tmdb:series, and tvdb IDs", () => {
  const store = makeStore();
  const cache = store.emptyCache();
  cache.items["30"] = {
    simklId: 30,
    type: "show",
    title: "Badge Show",
    year: 2024,
    status: "watching",
    userRating: null,
    watchedAt: "2026-10-05T00:00:00Z",
    nextToWatch: "S01E03",
    totalEpisodesCount: 10,
    notAiredEpisodesCount: 0,
    watchedEpisodesCount: 2,
    ids: { simkl: 30, imdb: "tt0030", tmdb: 3030, tvdb: 303030 },
  };
  store.indexItem(cache, cache.items["30"], cache.items["30"].ids);
  store.saveLocalCache(cache);

  const ls = new Map<string, string>();
  const watchedFlag = compile(
    "src/lib/watched-flag.ts",
    {
      react: { useSyncExternalStore: () => ({ kind: "none" }) },
      "./library-id": libraryId,
      "./local-cw": { localCwEntry: () => null, subscribeLocalCw: () => () => {} },
      "./manual-watched": {
        hasManualWatchedEpisodes: () => false,
        subscribeManualWatched: () => () => {},
      },
      "./movie-watched": {
        isMovieWatchedLocal: () => false,
        subscribeMovieWatched: () => () => {},
      },
      "./simkl/activities/store": store,
      "./storage-recovery": { persistCritical: () => {} },
    },
    {
      localStorage: {
        getItem: (k: string) => ls.get(k) ?? null,
        setItem: (k: string, v: string) => ls.set(k, v),
        removeItem: (k: string) => ls.delete(k),
      },
    },
  );

  assert.deepEqual(watchedFlag.getMetaWatchBadge("tmdb:3030", "series"), {
    kind: "watching",
    remaining: 8,
  });
  assert.deepEqual(watchedFlag.getMetaWatchBadge("tmdb:series:3030", "series"), {
    kind: "watching",
    remaining: 8,
  });
  assert.deepEqual(watchedFlag.getMetaWatchBadge("tvdb:303030", "series"), {
    kind: "watching",
    remaining: 8,
  });

  store.resetForProfile();
});

test("cross-type bare tmdb and tvdb numeric IDs never collide across movies and series", () => {
  const store = makeStore();
  const cache = store.emptyCache();
  cache.items["100"] = {
    simklId: 100,
    type: "movie",
    title: "Movie 100",
    year: 2022,
    status: "completed",
    userRating: null,
    watchedAt: "2026-10-05T00:00:00Z",
    ids: { simkl: 100, tmdb: 100 },
  };
  cache.items["200"] = {
    simklId: 200,
    type: "movie",
    title: "Movie 200",
    year: 2023,
    status: "completed",
    userRating: null,
    watchedAt: "2026-10-05T00:00:00Z",
    ids: { simkl: 200, tvdb: 200 },
  };
  store.indexItem(cache, cache.items["100"], cache.items["100"].ids);
  store.indexItem(cache, cache.items["200"], cache.items["200"].ids);
  store.saveLocalCache(cache);

  const tab = compile("src/views/library/watchlist-tab.tsx", {
    react: {
      useCallback: (fn: unknown) => fn,
      useEffect() {},
      useMemo: (fn: () => unknown) => fn(),
      useRef: () => ({ current: 0 }),
      useState: (v: unknown) => [v, () => {}],
    },
    "react/jsx-runtime": { jsx() {}, jsxs() {}, Fragment() {} },
    "@/lib/auth": {},
    "@/lib/settings": {},
    "@/lib/trakt/watchlist": {},
    "@/lib/trakt/provider": {},
    "@/lib/trakt/ids": {},
    "@/lib/simkl/ids": {},
    "@/lib/simkl/activities": {},
    "@/lib/simkl/provider": {},
    "@/lib/simkl/watchlist": {},
    "@/lib/simkl/session": {},
    "@/lib/watchlist": {},
    "@/lib/watchlist-sync": {},
    "@/lib/i18n": {},
    "./featured-context": {},
    "./use-library-id-bridge": {},
    "@/lib/library-id": libraryId,
    "@/lib/trakt/to-meta": compile("src/lib/trakt/to-meta.ts", {}),
    "@/lib/stremio": { libraryMetaType: (t: string) => (t === "movie" ? "movie" : "series") },
    "./shared": { parseTs: (s: string | null | undefined) => (s ? Date.parse(s) : null) },
  });

  const mergedList = tab.mergeWatchlist(
    [],
    [
      {
        _id: "tmdb:100",
        type: "movie",
        name: "Same Num Movie",
        removed: false,
        _mtime: "2026-10-01T00:00:00Z",
      },
      {
        _id: "tmdb:100",
        type: "series",
        name: "Same Num Show",
        removed: false,
        _mtime: "2026-10-02T00:00:00Z",
      },
      {
        _id: "tvdb:200",
        type: "movie",
        name: "Same Tvdb Movie",
        removed: false,
        _mtime: "2026-10-03T00:00:00Z",
      },
      {
        _id: "tvdb:200",
        type: "series",
        name: "Same Tvdb Show",
        removed: false,
        _mtime: "2026-10-04T00:00:00Z",
      },
    ],
    [],
    [],
    { simklCache: cache },
  );
  assert.equal(mergedList.length, 4);

  const historyMerge = compile("src/views/library/history-merge.ts", {
    "@/lib/library-id": libraryId,
    "@/lib/stremio": {
      episodeFromVideoId: () => null,
      libraryMetaType: (t: string) => (t === "movie" ? "movie" : "series"),
    },
    "./shared": { parseTs: (s: string | null | undefined) => (s ? Date.parse(s) : null) },
  });
  const mergedHistory = historyMerge.mergeHistory(
    [
      {
        _id: "tvdb:200",
        type: "movie",
        name: "Same Tvdb Movie",
        _mtime: "2026-10-01T00:00:00Z",
        state: { flaggedWatched: 1, lastWatched: "2026-10-01T00:00:00Z" },
      },
      {
        _id: "tvdb:200",
        type: "series",
        name: "Same Tvdb Show",
        _mtime: "2026-10-02T00:00:00Z",
        state: { flaggedWatched: 1, lastWatched: "2026-10-02T00:00:00Z" },
      },
    ],
    [],
    [],
    { simklCache: cache },
  );
  assert.equal(mergedHistory.length, 2);

  const ls = new Map<string, string>();
  const watchedFlag = compile(
    "src/lib/watched-flag.ts",
    {
      react: { useSyncExternalStore: () => ({ kind: "none" }) },
      "./library-id": libraryId,
      "./local-cw": { localCwEntry: () => null, subscribeLocalCw: () => () => {} },
      "./manual-watched": {
        hasManualWatchedEpisodes: () => false,
        subscribeManualWatched: () => () => {},
      },
      "./movie-watched": {
        isMovieWatchedLocal: () => false,
        subscribeMovieWatched: () => () => {},
      },
      "./simkl/activities/store": store,
      "./storage-recovery": { persistCritical: () => {} },
    },
    {
      localStorage: {
        getItem: (k: string) => ls.get(k) ?? null,
        setItem: (k: string, v: string) => ls.set(k, v),
        removeItem: (k: string) => ls.delete(k),
      },
    },
  );
  assert.equal(watchedFlag.getMetaWatchBadge("tvdb:200", "movie").kind, "completed");
  assert.equal(watchedFlag.getMetaWatchBadge("tvdb:200", "series").kind, "none");

  store.resetForProfile();
});

test("legacy SimklCache backfills tvdbToSimkl on load", async () => {
  const legacyCache = {
    schemaVersion: 3,
    lastSync: "2026-10-01T00:00:00Z",
    activities: null,
    items: {
      "42": {
        simklId: 42,
        type: "show",
        title: "Legacy Show",
        year: 2020,
        status: "watching",
        userRating: null,
        watchedAt: null,
        ids: { simkl: 42, imdb: "tt0042", tmdb: 420, tvdb: 4200 },
      },
    },
    imdbToSimkl: { tt0042: 42 },
    tmdbToSimkl: { "tv:420": 42 },
    malToSimkl: {},
    kitsuToSimkl: {},
  };

  const store = compile(
    "src/lib/simkl/activities/store.ts",
    {
      "@/lib/active-profile-id": { activeProfileId: () => "u1" },
      "@/lib/storage-recovery": { setItemWithRecovery: () => true },
      "@/lib/idb-cache": {
        idbCacheGet: async () => ({ at: Date.now(), data: structuredClone(legacyCache) }),
        idbCacheSet: async () => {},
        idbCacheDelete: async () => {},
      },
    },
    {
      localStorage: {
        getItem: () => null,
        setItem: () => {},
        removeItem: () => {},
      },
    },
  );

  const hydrated = await store.hydrateLocalCache();
  assert.equal(hydrated.tvdbToSimkl?.["tv:4200"], 42);
  store.resetForProfile();
});

test("pickPreferredPoster keeps RPDB poster only when canonical ID is unresolvable", () => {
  const rpdb = "https://api.ratingposterdb.com/key/imdb/poster-default/custom999.jpg";
  assert.equal(libraryId.pickPreferredPoster(undefined, rpdb, "custom:999"), rpdb);
  assert.equal(libraryId.pickPreferredPoster(undefined, rpdb, "tt0108778"), undefined);
  assert.equal(libraryId.pickPreferredPoster(undefined, rpdb, "tvdb:series:79168"), undefined);
  assert.equal(
    libraryId.pickPreferredPoster("https://simkl.in/posters/clean_m.jpg", rpdb, "custom:999"),
    "https://simkl.in/posters/clean_m.jpg",
  );
});

test("tmdbResolveTvdb skips caching transient null responses and enforces kind match", async () => {
  const ls = new Map<string, string>();
  let failNext = true;
  const resolveMod = compile(
    "src/lib/providers/tmdb/tmdb-imdb-resolve.ts",
    {
      react: { useEffect() {}, useState: (v: unknown) => [v, () => {}] },
      "../../cache": {
        lruSet: (map: Map<string, unknown>, k: string, v: unknown) => map.set(k, v),
      },
      "./tmdb-client": {
        get: async (_key: string, path: string) => {
          if (failNext) return null;
          if (path === "find/555") {
            return { movie_results: [{ id: 888 }], tv_results: [] };
          }
          return null;
        },
      },
    },
    {
      localStorage: {
        getItem: (k: string) => ls.get(k) ?? null,
        setItem: (k: string, v: string) => ls.set(k, v),
      },
      window: { setTimeout },
    },
  );

  assert.equal(await resolveMod.tmdbResolveTvdb("k", "tvdb:series:555", "series"), null);
  // Transient null response must not poison cache.
  assert.equal(resolveMod.tvdbResolvedCached("tvdb:series:555", "series"), undefined);

  // When TMDB returns only movie_results for a tvdb:series ID, it caches null (not cross-type movie match).
  failNext = false;
  assert.equal(await resolveMod.tmdbResolveTvdb("k", "tvdb:series:555", "series"), null);
  assert.equal(resolveMod.tvdbResolvedCached("tvdb:series:555", "series"), null);
});

test("WatchlistTab handleRemove deletes all merged stremioIds and passes canonical ID to Trakt/Simkl", async () => {
  const source = ts.createSourceFile(
    "watchlist-tab.tsx",
    readFileSync("src/views/library/watchlist-tab.tsx", "utf8"),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  let callback = "";
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === "handleRemove") {
      callback = `const ${node.getText(source)};`;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  assert.ok(callback);
  const code = ts.transpileModule(callback, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;

  const removedBookmarks: string[] = [];
  const traktTargets: string[] = [];
  const simklTargets: string[] = [];

  const scope = {
    useCallback: (fn: unknown) => fn,
    authKey: "auth-1",
    guardSeq: { current: 0 },
    pendingRemovals: { current: 0 },
    readLocalEntries: () => [],
    merged: [
      {
        key: "tt31510819",
        meta: { id: "tt31510819", type: "series", name: "MobLand" },
        date: null,
        stremioId: "tmdb:247718",
        stremioIds: ["tmdb:247718", "tt31510819"],
      },
    ],
    idBridge: { simklCache: null, resolved: new Map() },
    settings: {},
    mode: "library",
    stremio: [
      { _id: "tmdb:247718", type: "series", name: "MobLand" },
      { _id: "tt31510819", type: "series", name: "MobLand" },
    ],
    trakt: [],
    simkl: [],
    traktConnected: false,
    filmClosure: (seed: Iterable<string>) => new Set(seed),
    traktTmdbForm: (type: string, tmdb: number | undefined) =>
      tmdb != null ? `tmdb:${type === "movie" ? "movie" : "tv"}:${tmdb}` : null,
    simklItemAliases: () => [],
    resolveLibraryIdentity: libraryId.resolveLibraryIdentity,
    normalizeMediaId: libraryId.normalizeMediaId,
    preferCanonicalId: libraryId.preferCanonicalId,
    evictWatchlistAggregate() {},
    setStremio() {},
    setLocalEntries() {},
    setTrakt() {},
    setSimkl() {},
    setRawCount() {},
    setRefreshSeq() {},
    stremioIdToTraktTarget: (id: string) => {
      traktTargets.push(id);
      return { ok: false };
    },
    simklConnected: () => true,
    resolveSimklTarget: async (id: string) => {
      simklTargets.push(id);
      return null;
    },
    removeStremioBookmark: async (_auth: string, id: string) => {
      removedBookmarks.push(id);
    },
    removeTraktWatchlist: async () => true,
    removeSimklWatchlist: async () => true,
    removeFromWatchlist() {},
    refreshWatchlistAggregates: async () => [],
  };

  const remove = new Function(...Object.keys(scope), `${code}\nreturn handleRemove;`)(
    ...Object.values(scope),
  );
  await remove("tmdb:247718");
  assert.deepEqual(removedBookmarks.sort(), ["tmdb:247718", "tt31510819"]);
  assert.deepEqual(traktTargets, ["tt31510819"]);
  assert.deepEqual(simklTargets, ["tt31510819"]);
});

test("useLibraryIdBridge does not re-fetch when a lookup resolves to null", async () => {
  const imdbStore = new Map<string, string | null>();
  const tvdbStore = new Map<string, any>();
  let resolveCalls = 0;

  let stateSlot: any;
  let stateInitialized = false;
  const refs: Array<{ current: any }> = [];
  const memos: Array<{ deps: any[]; value: any }> = [];
  const effects: Array<{ deps: any[]; fn: () => void | (() => void); cleanup?: () => void }> = [];
  let refIdx = 0;
  let memoIdx = 0;
  let effIdx = 0;

  const depsChanged = (prev: any[] | undefined, next: any[]) =>
    !prev || prev.length !== next.length || next.some((v, i) => !Object.is(v, prev[i]));

  const reactMock = {
    useState: (init: () => any) => {
      if (!stateInitialized) {
        stateInitialized = true;
        stateSlot = init();
      }
      return [
        stateSlot,
        (updater: any) => {
          stateSlot = typeof updater === "function" ? updater(stateSlot) : updater;
        },
      ];
    },
    useRef: (init: any) => {
      const idx = refIdx++;
      if (!refs[idx]) refs[idx] = { current: init };
      return refs[idx];
    },
    useMemo: (fn: () => any, deps: any[]) => {
      const idx = memoIdx++;
      if (!memos[idx] || depsChanged(memos[idx].deps, deps)) {
        memos[idx] = { deps, value: fn() };
      }
      return memos[idx].value;
    },
    useEffect: (fn: () => void | (() => void), deps: any[]) => {
      const idx = effIdx++;
      const prev = effects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        effects[idx] = { deps, fn, cleanup: prev?.cleanup };
      }
    },
  };

  const hookMod = compile("src/views/library/use-library-id-bridge.ts", {
    react: reactMock,
    "@/lib/library-id": libraryId,
    "@/lib/run-lanes": {
      runLanes: async (items: any[], _conc: number, worker: (it: any) => Promise<void>) => {
        for (const it of items) await worker(it);
      },
    },
    "@/lib/providers/tmdb": {
      readCachedIdBridge: () => new Map(),
      tmdbImdbCached: (id: string) => (imdbStore.has(id) ? imdbStore.get(id) : undefined),
      tvdbResolvedCached: (id: string) => (tvdbStore.has(id) ? tvdbStore.get(id) : undefined),
      tmdbImdbId: async (_k: string, id: string) => {
        resolveCalls += 1;
        imdbStore.set(id, null);
        return null;
      },
      tmdbResolveTvdb: async () => null,
    },
  });

  const candidates = [{ id: "tmdb:999", type: "series" }];
  const render = async () => {
    refIdx = 0;
    memoIdx = 0;
    effIdx = 0;
    hookMod.useLibraryIdBridge(candidates, null, "tmdb-key");
    for (const eff of effects) {
      if (eff.fn) {
        const fn = eff.fn;
        eff.fn = undefined as any;
        eff.cleanup?.();
        eff.cleanup = fn() || undefined;
      }
    }
    await new Promise((r) => setTimeout(r, 0));
  };

  await render();
  await render();
  await render();
  assert.equal(resolveCalls, 1);
});

test("audit regressions: idCanonicalRank anime priority, multi-season anime isolation, bridge cancellation, transient null, and mergeHistory multi-slot collapse", async () => {
  // C4: idCanonicalRank strictly orders anime schemes kitsu > mal > anilist > anidb
  assert.ok(
    libraryId.idCanonicalRank("kitsu:1", true) > libraryId.idCanonicalRank("mal:1", true) &&
      libraryId.idCanonicalRank("mal:1", true) > libraryId.idCanonicalRank("anilist:1", true) &&
      libraryId.idCanonicalRank("anilist:1", true) > libraryId.idCanonicalRank("anidb:1", true),
  );

  // C4: Multi-season anime sharing franchise tt0105 must not hijack Stremio tt0105 to a single season
  // and completing S1 must not hide Stremio tt0105 from Watching.
  const store = makeStore();
  const cache = store.emptyCache();
  cache.items["101"] = {
    simklId: 101,
    type: "anime",
    animeType: "tv",
    title: "Show S1",
    year: 2020,
    status: "completed",
    userRating: null,
    watchedAt: "2025-01-01T00:00:00Z",
    ids: { simkl: 101, imdb: "tt0105", kitsu: 5001 },
  };
  cache.items["102"] = {
    simklId: 102,
    type: "anime",
    animeType: "tv",
    title: "Show S2",
    year: 2024,
    status: "watching",
    userRating: null,
    watchedAt: "2026-01-01T00:00:00Z",
    nextToWatch: "S01E02",
    totalEpisodesCount: 12,
    notAiredEpisodesCount: 0,
    watchedEpisodesCount: 1,
    ids: { simkl: 102, imdb: "tt0105", kitsu: 5002 },
  };
  for (const item of Object.values(cache.items) as any[]) store.indexItem(cache, item, item.ids);
  store.saveLocalCache(cache);

  const franchiseIdentity = libraryId.resolveLibraryIdentity("tt0105", "series", {
    simklCache: cache,
  });
  assert.equal(franchiseIdentity.canonicalId, "tt0105");
  assert.ok(!franchiseIdentity.aliases.includes("kitsu:5002"));

  const watchingMerge = compile("src/views/library/watching-merge.ts", {
    "@/lib/library-id": libraryId,
    "@/lib/simkl/activities": store,
    "@/lib/stremio": { isCwMember: () => true },
    "@/lib/watched-flag": { isWatchedFlagged: () => false },
    "./shared": { parseTs: (s: string | null | undefined) => (s ? Date.parse(s) : null) },
  });
  const completedOnlyCache = store.emptyCache();
  completedOnlyCache.items["101"] = cache.items["101"];
  store.indexItem(
    completedOnlyCache,
    completedOnlyCache.items["101"],
    completedOnlyCache.items["101"].ids,
  );

  const buckets = watchingMerge.buildWatchingBuckets(
    completedOnlyCache,
    [
      {
        _id: "tt0105",
        type: "series",
        name: "Franchise Show",
        removed: false,
        state: { timeOffset: 100, lastWatched: "2026-10-04T00:00:00Z" },
      },
    ],
    [],
    [],
  );
  assert.ok(buckets.unwatched.some((e: any) => e.meta.id === "tt0105"));

  // I13: mergeHistory collapses two separate Stremio slots when a Trakt item bridges them,
  // and keeps distinct non-movie anime seasons separate despite shared showImdb.
  const historyMerge = compile("src/views/library/history-merge.ts", {
    "@/lib/library-id": libraryId,
    "@/lib/stremio": {
      episodeFromVideoId: () => null,
      libraryMetaType: (t: string) => (t === "movie" ? "movie" : "series"),
    },
    "./shared": { parseTs: (s: string | null | undefined) => (s ? Date.parse(s) : null) },
  });
  const merged = historyMerge.mergeHistory(
    [
      {
        _id: "tmdb:500",
        type: "movie",
        name: "Film A",
        _mtime: "2026-10-01T00:00:00Z",
        state: { flaggedWatched: 1, lastWatched: "2026-10-01T00:00:00Z" },
      },
      {
        _id: "tt500",
        type: "movie",
        name: "Film A",
        _mtime: "2026-10-02T00:00:00Z",
        state: { flaggedWatched: 1, lastWatched: "2026-10-02T00:00:00Z" },
      },
    ],
    [
      {
        type: "movie",
        title: "Film A",
        imdb: "tt500",
        tmdb: 500,
        watchedAt: "2026-10-03T00:00:00Z",
      },
    ],
    [
      {
        id: 1,
        simklId: 1,
        category: "anime",
        type: "episode",
        title: "Anime S1",
        showImdb: "tt0105",
        kitsu: 5001,
        season: 1,
        number: 12,
        watchedAt: "2026-10-01T00:00:00Z",
      },
      {
        id: 2,
        simklId: 2,
        category: "anime",
        type: "episode",
        title: "Anime S2",
        showImdb: "tt0105",
        kitsu: 5002,
        season: 1,
        number: 1,
        watchedAt: "2026-10-05T00:00:00Z",
      },
    ],
  );
  assert.equal(merged.filter((e: any) => e.meta.name === "Film A").length, 1);
  assert.ok(merged.some((e: any) => e.meta.id === "kitsu:5001"));
  assert.ok(merged.some((e: any) => e.meta.id === "kitsu:5002"));

  // C3: useLibraryIdBridge does not poison unstarted items on mid-flight cancellation
  let stateVal: any = new Map();
  let batchSeqVal = 0;
  let stateSlot = 0;
  const refs: any[] = [];
  const memos: any[] = [];
  const effects: any[] = [];
  let refIdx = 0;
  let memoIdx = 0;
  let effIdx = 0;
  const reactBridgeMock = {
    useState: (init: any) => {
      const idx = stateSlot++;
      if (idx === 0) {
        if (stateVal instanceof Map && typeof init === "function") stateVal = init();
        return [
          stateVal,
          (u: any) => {
            stateVal = typeof u === "function" ? u(stateVal) : u;
          },
        ];
      }
      return [
        batchSeqVal,
        (u: any) => {
          batchSeqVal = typeof u === "function" ? u(batchSeqVal) : u;
        },
      ];
    },
    useRef: (init: any) => {
      if (!refs[refIdx]) refs[refIdx] = { current: init };
      return refs[refIdx++];
    },
    useMemo: (fn: () => any, deps: any[]) => {
      const idx = memoIdx++;
      const prev = memos[idx];
      if (prev && deps.every((d, i) => Object.is(d, prev.deps[i]))) return prev.val;
      const val = fn();
      memos[idx] = { deps, val };
      return val;
    },
    useEffect: (fn: any, deps: any[]) => {
      const idx = effIdx++;
      const prev = effects[idx];
      if (prev && deps.every((d, i) => Object.is(d, prev.deps[i]))) return;
      effects[idx] = { deps, fn, cleanup: prev?.cleanup };
    },
  };
  let releaseFirstItem!: () => void;
  const firstItemStarted = new Promise<void>((r) => {
    releaseFirstItem = r;
  });
  let finishFirstItem!: () => void;
  const firstItemGate = new Promise<void>((r) => {
    finishFirstItem = r;
  });
  const resolvedCalls: string[] = [];
  const bridgeStore = new Map<string, string | null>();
  const hookMod = compile("src/views/library/use-library-id-bridge.ts", {
    react: reactBridgeMock,
    "@/lib/library-id": libraryId,
    "@/lib/run-lanes": {
      runLanes: async (items: any[], _conc: number, worker: (it: any) => Promise<void>) => {
        for (const it of items) await worker(it);
      },
    },
    "@/lib/providers/tmdb": {
      readCachedIdBridge: () => new Map(),
      tmdbImdbCached: (id: string) => (bridgeStore.has(id) ? bridgeStore.get(id) : undefined),
      tvdbResolvedCached: () => undefined,
      tmdbImdbId: async (_k: string, id: string) => {
        resolvedCalls.push(id);
        if (id === "tmdb:tv:1" && resolvedCalls.length === 1) {
          releaseFirstItem();
          await firstItemGate;
        }
        bridgeStore.set(id, `tt${id.split(":").pop()}`);
        return bridgeStore.get(id);
      },
      tmdbResolveTvdb: async () => null,
    },
  });
  const renderBridge = (cands: any[]) => {
    stateSlot = 0;
    refIdx = 0;
    memoIdx = 0;
    effIdx = 0;
    hookMod.useLibraryIdBridge(cands, null, "key");
    for (const eff of effects) {
      if (eff.fn) {
        const fn = eff.fn;
        eff.fn = undefined;
        eff.cleanup?.();
        eff.cleanup = fn() || undefined;
      }
    }
  };
  renderBridge([
    { id: "tmdb:1", type: "series" },
    { id: "tmdb:2", type: "series" },
  ]);
  await firstItemStarted;
  // Re-render with an extra item before tmdb:2 starts, cancelling wave 1
  renderBridge([
    { id: "tmdb:1", type: "series" },
    { id: "tmdb:2", type: "series" },
    { id: "tmdb:3", type: "series" },
  ]);
  finishFirstItem();
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(resolvedCalls.includes("tmdb:tv:2"));
  assert.ok(resolvedCalls.includes("tmdb:tv:3"));

  // I10: tmdbIdFromImdb does not negative-cache transient network failures
  let findCalls = 0;
  const resolver = compile(
    "src/lib/providers/tmdb/tmdb-imdb-resolve.ts",
    {
      react: {
        useEffect: () => {},
        useState: (v: any) => [typeof v === "function" ? v() : v, () => {}],
      },
      "./tmdb-client": {
        get: async () => {
          findCalls += 1;
          if (findCalls === 1) return null;
          return { movie_results: [{ id: 777 }], tv_results: [] };
        },
      },
      "../../cache": { lruSet: (m: Map<string, any>, k: string, v: any) => m.set(k, v) },
    },
    { localStorage: { getItem: () => null, setItem: () => {} }, window: { setTimeout } },
  );
  assert.equal(await resolver.tmdbIdFromImdb("key", "tt0777", "movie"), null);
  assert.equal(await resolver.tmdbIdFromImdb("key", "tt0777", "movie"), "tmdb:movie:777");

  store.resetForProfile();
});
