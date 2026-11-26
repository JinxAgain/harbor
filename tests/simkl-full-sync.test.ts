// @ts-expect-error Node test types are intentionally outside the browser tsconfig.
import assert from "node:assert/strict";
// @ts-expect-error Node test types are intentionally outside the browser tsconfig.
import { readFileSync } from "node:fs";
// @ts-expect-error Node test types are intentionally outside the browser tsconfig.
import test from "node:test";
import ts from "typescript";
import type { SimklCache } from "../src/lib/simkl/activities/store.ts";

function compile(
  path: string,
  mocks: Record<string, unknown>,
  globals: Record<string, unknown> = {},
) {
  const module = { exports: {} as any };
  const code = ts.transpileModule(readFileSync(path, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  new Function("require", "module", "exports", ...Object.keys(globals), code)(
    (id: string) => {
      assert.ok(id in mocks, `unexpected import ${id}`);
      return mocks[id];
    },
    module,
    module.exports,
    ...Object.values(globals),
  );
  return module.exports;
}

test("unified sync preserves episodes without watched_at, handles forceFull, and supports thousands of items", async () => {
  let profile = "user1";
  const idb = new Map<string, { at: number; data: unknown }>();
  const ls = new Map<string, string>();
  const legacyV2: SimklCache = {
    lastSync: "2026-09-01T00:00:00Z",
    activities: { movies: null, shows: null, anime: null, ratings: null },
    items: {
      1: {
        simklId: 1,
        type: "movie",
        title: "Legacy Movie",
        year: 2020,
        status: "completed",
        userRating: null,
        watchedAt: "2026-09-01T00:00:00Z",
        ids: { simkl: 1, imdb: "tt0000001" },
      },
    },
    imdbToSimkl: { tt0000001: 1 },
    tmdbToSimkl: {},
    malToSimkl: {},
    kitsuToSimkl: {},
  };
  ls.set("harbor.simkl.cache.v2.user1", JSON.stringify(legacyV2));
  ls.set("harbor.simkl.watched.v1.user1", JSON.stringify({ watched: {} }));

  const store = compile(
    "src/lib/simkl/activities/store.ts",
    {
      "@/lib/active-profile-id": { activeProfileId: () => profile },
      "@/lib/storage-recovery": { setItemWithRecovery: () => true },
      "@/lib/idb-cache": {
        idbCacheGet: async (k: string) => idb.get(k) ?? null,
        idbCacheSet: async (k: string, v: { at: number; data: unknown }) => {
          idb.set(k, v);
        },
        idbCacheDelete: async (k: string) => {
          idb.delete(k);
        },
      },
    },
    {
      indexedDB: {},
      localStorage: {
        getItem: (k: string) => ls.get(k) ?? null,
        setItem: (k: string, v: string) => ls.set(k, v),
        removeItem: (k: string) => ls.delete(k),
      },
    },
  );

  // Hydrate migrates legacy v2 localStorage into IndexedDB and deletes legacy keys.
  const migrated = await store.hydrateLocalCache();
  assert.equal(migrated?.items["1"]?.title, "Legacy Movie");
  assert.equal(idb.has("simkl.cache.v3.user1"), true);
  assert.equal(ls.has("harbor.simkl.cache.v2.user1"), false);
  assert.equal(ls.has("harbor.simkl.watched.v1.user1"), false);

  const manyShows = Array.from({ length: 2000 }, (_, i) => ({
    status: i % 3 === 0 ? "watching" : "completed",
    last_watched_at: "2026-10-05T10:00:00Z",
    show: {
      title: `Show ${i}`,
      year: 2020,
      ids: { simkl: 10000 + i, imdb: `tt${1000000 + i}`, tmdb: 20000 + i },
    },
    seasons: [
      {
        number: 1,
        episodes: [
          { number: 1, watched_at: null },
          { number: 2 },
          { number: 3, watched_at: "2026-10-05T10:00:00Z" },
        ],
      },
    ],
  }));
  const manyMovies = Array.from({ length: 3000 }, (_, i) => ({
    status: i % 5 === 0 ? "plantowatch" : "completed",
    last_watched_at: "2026-10-06T12:00:00Z",
    movie: {
      title: `Movie ${i}`,
      year: 2021,
      ids: { simkl: 50000 + i, imdb: `tt${5000000 + i}`, tmdb: 60000 + i },
    },
  }));

  const requests: string[] = [];
  let failDelta = false;
  let activityAll = "2026-10-07T00:00:00Z";
  const gateMod = {
    registerSimklUnifiedBridge: () => {},
    subscribeActivitiesMutation: () => () => {},
  };
  const sessionObj = { accessToken: "tok", username: "user1" };
  const sync = compile("src/lib/simkl/activities/sync.ts", {
    "../session": { getSession: () => sessionObj },
    "@/lib/active-profile-id": { activeProfileId: () => profile },
    "./gate": gateMod,
    "./targets": { addCachedEpisodesByTarget: () => {}, removeCachedEpisodesByTarget: () => {} },
    "./store": store,
    "../client": {
      simklRequest: async (path: string) => {
        requests.push(path);
        if (failDelta && path.includes("date_from")) throw new Error("delta failed");
        if (path === "/sync/activities") return { all: activityAll };
        if (path.startsWith("/sync/all-items/shows/")) return { shows: manyShows };
        if (path.startsWith("/sync/all-items/movies/")) return { movies: manyMovies };
        if (path.startsWith("/sync/all-items/anime/")) {
          return {
            anime: [
              {
                status: "watching",
                last_watched_at: "2026-10-06T18:00:00Z",
                anime: { title: "Anime A", year: 2024, ids: { simkl: 99, mal: 42, imdb: "tt99" } },
                seasons: [
                  {
                    number: 1,
                    episodes: [{ number: 4, tvdb: { season: 2, episode: 4 } }],
                  },
                ],
              },
            ],
          };
        }
        if (path === "/sync/ratings") return {};
        return {};
      },
    },
  });

  // Migrated v2 cache lacks schemaVersion === 3 so syncWatchlistCache bootstraps cleanly.
  const t0 = performance.now();
  const full = await sync.syncWatchlistCache();
  const elapsedMs = performance.now() - t0;
  assert.equal(Object.keys(full.items).length, 5001);
  assert.ok(elapsedMs < 2000, `5001-item sync took too long: ${elapsedMs}ms`);

  // Episodes without watched_at must be kept!
  assert.deepEqual(full.items["10000"].watchedEpisodes, ["1:1", "1:2", "1:3"]);
  assert.deepEqual(full.items["99"].watchedEpisodes, ["1:4"]);
  assert.deepEqual(full.items["99"].tvdbEpisodes, ["2:4"]);

  // O(1) movie completion & count checks
  assert.equal(store.isSimklMovieCompleted("tt5000001"), true); // i=1 -> completed
  assert.equal(store.isSimklMovieCompleted("tt5000000"), false); // i=0 -> plantowatch
  assert.equal(store.getSimklCacheCounts(full).total, 5001);
  assert.equal(store.getSimklAllWatchedIds(full).has("tt1000000"), true);

  // forceFull rollback preserves previous cache if request fails
  activityAll = "2026-10-08T00:00:00Z";
  failDelta = true;
  await assert.rejects(sync.syncWatchlistCache(), /delta failed/);
  assert.equal(store.getLocalCache()?.lastSync, "2026-10-07T00:00:00Z");

  // forceFull succeeds when online
  failDelta = false;
  const rebuilt = await sync.syncWatchlistCache({ forceFull: true });
  assert.equal(Object.keys(rebuilt.items).length, 5001);
  assert.equal(rebuilt.lastSync, "2026-10-08T00:00:00Z");

  // Disconnect clears memory, IndexedDB, and legacy localStorage
  store.clearLocalCache();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(store.getLocalCache(), null);
  assert.equal(idb.has("simkl.cache.v3.user1"), false);
});

test("buildSimklProgressFromCache and buildSimklHistoryFromCache handle timestamp-less episodes and full history", () => {
  const listStatus = compile("src/lib/simkl/list-status.ts", {
    "@/lib/active-profile-id": { activeProfileId: () => "u1" },
    "./activities/gate": { currentActivitiesAll: async () => null },
    "./client": { simklRequest: async () => null },
    "./ids": { simklTargetIds: (t: any) => t.ids },
    "./session": { getSession: () => null, subscribeSession: () => () => {} },
  });
  const historyMod = compile("src/lib/simkl/history.ts", {
    "@/lib/active-profile-id": { activeProfileId: () => "u1" },
    "./session": { getSession: () => null, subscribeSession: () => () => {} },
    "@/lib/tracker-resolve": {},
    "./activities/gate": { currentActivitiesAll: async () => null },
    "./client": { simklRequest: async () => null },
    "./ids": { simklTargetIds: (t: any) => t.ids },
  });

  const sampleCache: SimklCache = {
    schemaVersion: 3,
    lastSync: "2026-10-07T00:00:00Z",
    activities: null,
    items: {
      "1": {
        simklId: 1,
        type: "movie",
        title: "Completed Movie",
        year: 2022,
        status: "completed",
        userRating: 9,
        watchedAt: "2026-10-01T00:00:00Z",
        lastWatchedAt: "2026-10-01T00:00:00Z",
        ids: { simkl: 1, imdb: "tt111", tmdb: 111 },
      },
      "2": {
        simklId: 2,
        type: "show",
        title: "Watching Without Ep Timestamps",
        year: 2023,
        status: "watching",
        userRating: null,
        watchedAt: "2026-10-02T00:00:00Z",
        lastWatchedAt: "2026-10-02T00:00:00Z",
        watchedEpisodes: ["1:1", "1:2", "2:1"],
        episodeWatchedAt: {},
        ids: { simkl: 2, imdb: "tt222", tmdb: 222 },
      },
      "3": {
        simklId: 3,
        type: "show",
        title: "Plan Show",
        year: 2024,
        status: "plantowatch",
        userRating: null,
        watchedAt: null,
        ids: { simkl: 3, imdb: "tt333" },
      },
    },
    imdbToSimkl: {},
    tmdbToSimkl: {},
    malToSimkl: {},
    kitsuToSimkl: {},
  };

  const progress = listStatus.buildSimklProgressFromCache(sampleCache);
  assert.deepEqual([...progress.watched.get("tt222")], ["1:1", "1:2", "2:1"]);
  assert.equal(progress.completedSeries.length, 1);
  assert.equal(progress.completedSeries[0].state.season, 2);
  assert.equal(progress.completedSeries[0].state.episode, 1);

  const hist = historyMod.buildSimklHistoryFromCache(sampleCache);
  assert.equal(hist.length, 2);
  assert.equal(hist[0].title, "Watching Without Ep Timestamps");
  assert.equal(hist[0].season, 2);
  assert.equal(hist[0].number, 1);
  assert.equal(hist[1].title, "Completed Movie");
});

test("mergeHistory and collectWatchEvents include Simkl records and deduplicate aliases", async () => {
  const historyMerge = compile("src/views/library/history-merge.ts", {
    "@/lib/stremio": {
      episodeFromVideoId: () => null,
      libraryMetaType: (t: string) => (t === "movie" ? "movie" : "series"),
    },
    "./shared": { parseTs: (s: string | null | undefined) => (s ? Date.parse(s) : null) },
  });

  const merged = historyMerge.mergeHistory(
    [
      {
        _id: "tt111",
        type: "movie",
        name: "Local Movie",
        removed: false,
        temp: false,
        _ctime: "2026-09-01T00:00:00Z",
        _mtime: "2026-09-01T00:00:00Z",
        state: { flaggedWatched: 1, lastWatched: "2026-09-01T00:00:00Z" },
      },
    ],
    [],
    [
      {
        id: 1,
        simklId: 1,
        watchedAt: "2026-10-01T00:00:00Z",
        type: "movie",
        title: "Local Movie",
        year: 2022,
        imdb: "tt111",
        poster: "poster1",
      },
      {
        id: 2,
        simklId: 2,
        watchedAt: "2026-10-02T00:00:00Z",
        type: "episode",
        title: "Simkl Show",
        year: 2023,
        showTmdb: 222,
        season: 2,
        number: 5,
        poster: "poster2",
      },
    ],
  );

  assert.equal(merged.length, 2);
  assert.equal(merged[0].meta.poster, "https://simkl.in/posters/poster1_m.jpg");
  assert.equal(merged[0].watchedAt, Date.parse("2026-10-01T00:00:00Z"));
  assert.equal(merged[1].meta.id, "tmdb:tv:222");
  assert.equal(merged[1].season, 2);
  assert.equal(merged[1].episode, 5);

  const simklCache: SimklCache = {
    schemaVersion: 3,
    lastSync: "2026-10-07T00:00:00Z",
    activities: null,
    items: {
      "1": {
        simklId: 1,
        type: "movie",
        title: "Movie",
        year: 2022,
        status: "completed",
        userRating: null,
        watchedAt: "2026-10-01T00:00:00Z",
        lastWatchedAt: "2026-10-01T00:00:00Z",
        ids: { simkl: 1, imdb: "tt111" },
      },
      "2": {
        simklId: 2,
        type: "show",
        title: "Show",
        year: 2023,
        status: "watching",
        userRating: null,
        watchedAt: "2026-10-02T00:00:00Z",
        watchedEpisodes: ["1:1", "1:2"],
        episodeWatchedAt: {
          "1:1": Date.parse("2026-10-01T10:00:00Z"),
          "1:2": Date.parse("2026-10-02T10:00:00Z"),
        },
        ids: { simkl: 2, imdb: "tt222" },
      },
    },
    imdbToSimkl: {},
    tmdbToSimkl: {},
    malToSimkl: {},
    kitsuToSimkl: {},
  };

  const wrappedCollect = compile("src/lib/wrapped/collect.ts", {
    "@/lib/manual-watched": { manualWatchedLibraryItems: () => [] },
    "@/lib/playback-history": { playbackEntries: () => [] },
    "@/lib/simkl/activities": {
      getLocalCache: () => simklCache,
      hydrateLocalCache: async () => simklCache,
      syncWatchlistCache: async () => simklCache,
      simklItemIsMovie: (it: any) => it.type === "movie",
      simklItemPrimaryId: (it: any) => it.ids?.imdb ?? `simkl:${it.simklId}`,
    },
    "@/lib/trakt/history": { fetchWatchedHistory: async () => [] },
    "@/lib/anime-detect": { isDetectedAnime: () => false },
  });

  const collected = await wrappedCollect.collectWatchEvents({
    traktConnected: false,
    simklConnected: true,
  });
  assert.equal(collected.source, "simkl");
  assert.equal(collected.events.length, 3);
});

test("regression: saveLocalCache snapshots references, list-status invalidates by version, and targets downgrades/clears cleanly", () => {
  let profile = "u1";
  const ls = new Map<string, string>();
  const store = compile(
    "src/lib/simkl/activities/store.ts",
    {
      "@/lib/active-profile-id": { activeProfileId: () => profile },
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
  const gateMod = {
    currentActivitiesAll: async () => null,
    getSimklUnifiedBridge: () => ({
      getCache: () => store.getLocalCache(),
      getCacheVersion: () => store.getSimklCacheVersion(),
      syncCache: async () => store.getLocalCache(),
    }),
  };
  const targets = compile("src/lib/simkl/activities/targets.ts", {
    "./store": store,
    "./gate": gateMod,
  });
  const listStatus = compile("src/lib/simkl/list-status.ts", {
    "@/lib/active-profile-id": { activeProfileId: () => profile },
    "./activities/gate": gateMod,
    "./client": { simklRequest: async () => null },
    "./ids": { simklTargetIds: (t: any) => t.ids },
    "./session": { getSession: () => null, subscribeSession: () => () => {} },
  });

  const c = store.emptyCache();
  c.items["10"] = {
    simklId: 10,
    type: "show",
    title: "Test Show",
    year: 2024,
    status: "completed",
    userRating: null,
    watchedAt: "2026-10-01T00:00:00Z",
    watchedEpisodes: ["1:1"],
    episodeWatchedAt: { "1:1": 1000 },
    ids: { simkl: 10, imdb: "tt0010" },
  };
  store.indexItem(c, c.items["10"], { simkl: 10, imdb: "tt0010", tmdb: 10 });
  c.items["20"] = {
    simklId: 20,
    type: "anime",
    animeType: "movie",
    title: "Anime Film",
    year: 2023,
    status: "completed",
    userRating: null,
    watchedAt: "2026-10-01T00:00:00Z",
    ids: { simkl: 20, tmdb: 2020, mal: 55 },
  };
  store.indexItem(c, c.items["20"], { simkl: 20, tmdb: 2020, mal: 55 });

  // I2: anime movie must index under movie namespace, not tv.
  assert.equal(c.tmdbToSimkl["movie:2020"], 20);
  assert.equal(c.tmdbToSimkl["tv:2020"], undefined);

  store.saveLocalCache(c);
  const firstRef = store.getLocalCache();
  assert.notEqual(firstRef, c);

  // C2: mutating episodes refreshes buildSimklProgressFromCache even if caller inspects cached ref.
  targets.addCachedEpisodesByTarget({ imdb: "tt0010" }, 1, [2], 2000);
  const secondRef = store.getLocalCache();
  assert.notEqual(secondRef, firstRef);
  const p1 = listStatus.buildSimklProgressFromCache(secondRef);
  assert.deepEqual([...p1.watched.get("tt0010")].sort(), ["1:1", "1:2"]);

  // I3: removing all episodes from a completed show downgrades status to watching.
  targets.removeCachedEpisodesByTarget({ imdb: "tt0010" }, 1, [1, 2]);
  const thirdRef = store.getLocalCache();
  assert.equal(thirdRef.items["10"].status, "watching");
  assert.deepEqual(thirdRef.items["10"].watchedEpisodes, []);
  const p2 = listStatus.buildSimklProgressFromCache(thirdRef);
  assert.equal(p2.statuses.get("tt0010"), "watching");
  assert.equal(p2.watched.get("tt0010"), undefined);
});

test("regression: hydration race guard, pending write flush on profile switch, and forceFull superseding", async () => {
  let profile = "u1";
  let session: object | null = { accessToken: "t1", username: "u1" };
  const idb = new Map<string, { at: number; data: unknown }>();
  let resolveSlowGet!: (val: { at: number; data: unknown } | null) => void;
  let slowMode = true;

  const store = compile(
    "src/lib/simkl/activities/store.ts",
    {
      "@/lib/active-profile-id": { activeProfileId: () => profile },
      "@/lib/storage-recovery": { setItemWithRecovery: () => true },
      "@/lib/idb-cache": {
        idbCacheGet: async (k: string) =>
          slowMode
            ? new Promise((r) => {
                resolveSlowGet = r;
              })
            : (idb.get(k) ?? null),
        idbCacheSet: async (k: string, v: { at: number; data: unknown }) => {
          idb.set(k, v);
        },
        idbCacheDelete: async (k: string) => {
          idb.delete(k);
        },
      },
    },
    { indexedDB: {} },
  );

  // C4a: hydrateLocalCache must not clobber a newer clearLocalCache or saveLocalCache.
  const hydratePromise = store.hydrateLocalCache();
  const fresh = store.emptyCache();
  fresh.lastSync = "2026-11-01T00:00:00Z";
  store.saveLocalCache(fresh);
  resolveSlowGet({ at: 1, data: { ...store.emptyCache(), lastSync: "2025-01-01T00:00:00Z" } });
  const res = await hydratePromise;
  assert.equal(res?.lastSync, "2026-11-01T00:00:00Z");
  assert.equal(store.getLocalCache()?.lastSync, "2026-11-01T00:00:00Z");

  // C4b: resetForProfile flushes pending debounced IDB write before clearing memory.
  profile = "u2";
  store.resetForProfile();
  assert.equal((idb.get("simkl.cache.v3.u1")?.data as any)?.lastSync, "2026-11-01T00:00:00Z");

  // C5: forceFull supersedes an earlier in-flight sync so earlier sync cannot clobber cache or syncState.
  slowMode = false;
  let releaseFirstActivities!: () => void;
  let activitiesCall = 0;
  const sync = compile("src/lib/simkl/activities/sync.ts", {
    "../session": { getSession: () => session },
    "@/lib/active-profile-id": { activeProfileId: () => profile },
    "./gate": { registerSimklUnifiedBridge: () => {}, subscribeActivitiesMutation: () => () => {} },
    "./targets": { addCachedEpisodesByTarget: () => {}, removeCachedEpisodesByTarget: () => {} },
    "./store": store,
    "../client": {
      simklRequest: async (path: string) => {
        if (path === "/sync/activities") {
          activitiesCall += 1;
          if (activitiesCall === 1) {
            await new Promise<void>((r) => {
              releaseFirstActivities = r;
            });
            return { all: "2026-05-01T00:00:00Z" };
          }
          return { all: "2026-11-02T00:00:00Z" };
        }
        if (path === "/sync/ratings") return {};
        return {};
      },
    },
  });

  const firstSync = sync.syncWatchlistCache();
  await new Promise((r) => setTimeout(r, 5));
  const secondSync = sync.syncWatchlistCache({ forceFull: true });
  await secondSync;
  assert.equal(store.getLocalCache()?.lastSync, "2026-11-02T00:00:00Z");
  releaseFirstActivities();
  await firstSync;
  assert.equal(store.getLocalCache()?.lastSync, "2026-11-02T00:00:00Z");
  assert.equal(sync.getSimklSyncState().syncing, false);

  // I4: resetSyncState clears prior counts, lastSync, error, and resets phase to idle.
  sync.resetSyncState();
  assert.deepEqual(sync.getSimklSyncState(), {
    phase: "idle",
    syncing: false,
    lastSync: null,
    counts: { movies: 0, shows: 0, anime: 0, total: 0 },
    error: null,
  });
});

test("regression: profile stats filter completed only, mergeHistory keeps in-progress, and wrapped deduplicates Trakt+Simkl", async () => {
  const profileMod = compile("src/lib/simkl/profile.ts", {
    "./client": { simklRequest: async () => null },
    "./history": {
      fetchWatchedHistory: async () => [
        {
          id: 1,
          type: "movie",
          status: "completed",
          watchedAt: "2026-10-01T00:00:00Z",
          title: "M",
          year: 2024,
        },
        {
          id: 2,
          type: "episode",
          status: "watching",
          watchedAt: "2026-10-05T00:00:00Z",
          title: "S",
          year: 2024,
        },
      ],
    },
    "./session": {
      getSession: () => ({ accessToken: "t", username: "u" }),
      subscribeSession: () => () => {},
    },
  });
  const statsRes = await profileMod.fetchSimklProfileStats();
  assert.equal(statsRes.ok, true);
  assert.equal(statsRes.stats.moviesCompleted, 1);
  assert.equal(statsRes.stats.showsCompleted, 0);
  assert.equal(statsRes.stats.totalCompleted, 1);
  assert.equal(statsRes.stats.lastWatchedAt, "2026-10-05T00:00:00Z");

  const historyMerge = compile("src/views/library/history-merge.ts", {
    "@/lib/stremio": {
      episodeFromVideoId: () => null,
      libraryMetaType: (t: string) => (t === "movie" ? "movie" : "series"),
    },
    "./shared": { parseTs: (s: string | null | undefined) => (s ? Date.parse(s) : null) },
  });
  const merged = historyMerge.mergeHistory(
    [
      {
        _id: "tt777",
        type: "movie",
        name: "Half Watched",
        removed: false,
        temp: false,
        _ctime: "2026-10-10T00:00:00Z",
        _mtime: "2026-10-10T00:00:00Z",
        state: {
          duration: 1000,
          timeOffset: 400,
          flaggedWatched: 0,
          timesWatched: 0,
          lastWatched: "2026-10-10T00:00:00Z",
        },
      },
    ],
    [],
    [
      {
        id: 777,
        simklId: 777,
        watchedAt: "2026-10-01T00:00:00Z",
        type: "movie",
        title: "Half Watched",
        year: 2024,
        imdb: "tt777",
      },
    ],
  );
  assert.equal(merged[0].watched, false);

  const simklCache: SimklCache = {
    schemaVersion: 3,
    lastSync: "2026-10-07T00:00:00Z",
    activities: null,
    items: {
      "1": {
        simklId: 1,
        type: "movie",
        title: "Dual Scrobbled Film",
        year: 2024,
        status: "completed",
        userRating: null,
        watchedAt: "2026-10-05T10:02:00Z",
        lastWatchedAt: "2026-10-05T10:02:00Z",
        ids: { simkl: 1, imdb: "tt999", tmdb: 999 },
      },
    },
    imdbToSimkl: {},
    tmdbToSimkl: {},
    malToSimkl: {},
    kitsuToSimkl: {},
  };
  const wrappedCollect = compile("src/lib/wrapped/collect.ts", {
    "@/lib/manual-watched": { manualWatchedLibraryItems: () => [] },
    "@/lib/playback-history": { playbackEntries: () => [] },
    "@/lib/simkl/activities": {
      getLocalCache: () => simklCache,
      hydrateLocalCache: async () => simklCache,
      syncWatchlistCache: async () => simklCache,
      simklItemIsMovie: (it: any) => it.type === "movie",
      simklItemPrimaryId: (it: any) => it.ids?.imdb ?? `simkl:${it.simklId}`,
    },
    "@/lib/trakt/history": {
      fetchWatchedHistory: async () => [
        {
          id: 1,
          type: "movie",
          imdb: "tt999",
          tmdb: 999,
          title: "Dual Scrobbled Film",
          watchedAt: "2026-10-05T10:00:00Z",
        },
      ],
    },
    "@/lib/anime-detect": { isDetectedAnime: () => false },
  });
  const collected = await wrappedCollect.collectWatchEvents({
    traktConnected: true,
    simklConnected: true,
  });
  assert.equal(collected.events.length, 1);
});
