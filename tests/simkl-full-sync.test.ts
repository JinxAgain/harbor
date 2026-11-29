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
  const libraryId = compile("src/lib/library-id.ts", {});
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
  let signalFirstEntered!: () => void;
  const firstEntered = new Promise<void>((r) => {
    signalFirstEntered = r;
  });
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
            signalFirstEntered();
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
  await firstEntered;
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
    lastSyncedAt: null,
    counts: { movies: 0, shows: 0, anime: 0, total: 0 },
    error: null,
  });
  store.resetForProfile();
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

  const libraryId = compile("src/lib/library-id.ts", {});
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

test("series 3-state badges, optimistic episode transitions, 6h watching refresh, and buildWatchingBuckets", async () => {
  const ls = new Map<string, string>();
  const store = compile(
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
  const gateMod = {
    registerSimklUnifiedBridge: () => {},
    subscribeActivitiesMutation: () => () => {},
    getSimklUnifiedBridge: () => null,
  };
  const targets = compile("src/lib/simkl/activities/targets.ts", {
    "./store": store,
    "./gate": gateMod,
  });

  const c = store.emptyCache();
  // 1) Completed show -> { kind: "completed" }
  c.items["101"] = {
    simklId: 101,
    type: "show",
    title: "Ended Show",
    year: 2020,
    status: "completed",
    userRating: null,
    watchedAt: "2026-10-01T00:00:00Z",
    ids: { simkl: 101, imdb: "tt0101" },
  };
  // 2) Caught up ongoing show -> { kind: "caught_up" }
  c.items["102"] = {
    simklId: 102,
    type: "show",
    title: "Caught Up Show",
    year: 2024,
    status: "watching",
    userRating: null,
    watchedAt: "2026-10-05T00:00:00Z",
    lastWatchedAt: "2026-10-05T00:00:00Z",
    nextToWatch: null,
    totalEpisodesCount: 12,
    notAiredEpisodesCount: 2,
    watchedEpisodesCount: 10,
    watchedEpisodes: ["1:1"],
    ids: { simkl: 102, imdb: "tt0102" },
  };
  // 3) Watching with unwatched aired episodes -> { kind: "watching", remaining: 3 }
  c.items["103"] = {
    simklId: 103,
    type: "show",
    title: "Ongoing Unwatched Show",
    year: 2024,
    status: "watching",
    userRating: null,
    watchedAt: "2026-10-06T00:00:00Z",
    lastWatchedAt: "2026-10-06T00:00:00Z",
    nextToWatch: "S02E03",
    totalEpisodesCount: 20,
    notAiredEpisodesCount: 2,
    watchedEpisodesCount: 15,
    watchedEpisodes: ["1:1", "1:2"],
    ids: { simkl: 103, imdb: "tt0103" },
  };
  // 4) Hold & dropped -> null
  c.items["104"] = {
    simklId: 104,
    type: "show",
    title: "On Hold Show",
    year: 2023,
    status: "hold",
    userRating: null,
    watchedAt: "2026-09-01T00:00:00Z",
    ids: { simkl: 104, imdb: "tt0104" },
  };
  // 5) Anime franchise: S1 completed + S2 watching -> franchise imdb favors watching, kitsu:1 favors completed
  c.items["105"] = {
    simklId: 105,
    type: "anime",
    animeType: "tv",
    title: "Anime S1",
    year: 2022,
    status: "completed",
    userRating: null,
    watchedAt: "2025-01-01T00:00:00Z",
    ids: { simkl: 105, imdb: "tt0105", kitsu: 5001 },
  };
  c.items["106"] = {
    simklId: 106,
    type: "anime",
    animeType: "tv",
    title: "Anime S2",
    year: 2025,
    status: "watching",
    userRating: null,
    watchedAt: "2026-10-07T00:00:00Z",
    nextToWatch: "S02E02",
    totalEpisodesCount: 12,
    notAiredEpisodesCount: 0,
    watchedEpisodesCount: 1,
    ids: { simkl: 106, imdb: "tt0105", kitsu: 5002 },
  };
  c.lastSync = "2026-10-07T00:00:00Z";
  c.lastWatchingRefresh = "2020-01-01T00:00:00Z";
  for (const item of Object.values(c.items) as any[]) {
    store.indexItem(c, item, item.ids);
  }
  store.saveLocalCache(c);

  assert.deepEqual(store.getSimklSeriesBadge("tt0101"), { kind: "completed" });
  assert.deepEqual(store.getSimklSeriesBadge("tt0102"), { kind: "caught_up" });
  assert.deepEqual(store.getSimklSeriesBadge("tt0103"), { kind: "watching", remaining: 3 });
  assert.equal(store.getSimklSeriesBadge("tt0104"), null);
  assert.deepEqual(store.getSimklSeriesBadge("kitsu:5001"), { kind: "completed" });
  assert.deepEqual(store.getSimklSeriesBadge("kitsu:5002"), { kind: "watching", remaining: 11 });
  assert.deepEqual(store.getSimklSeriesBadge("tt0105"), { kind: "watching", remaining: 11 });

  // Optimistic local episode mark/unmark transitions watching <-> caught_up
  targets.addCachedEpisodesByTarget({ imdb: "tt0103" }, 2, [3, 4, 5], 3000);
  assert.deepEqual(store.getSimklSeriesBadge("tt0103"), { kind: "caught_up" });
  targets.removeCachedEpisodesByTarget({ imdb: "tt0103" }, 2, [5]);
  assert.deepEqual(store.getSimklSeriesBadge("tt0103"), { kind: "watching", remaining: 1 });

  // 6h lightweight watching refresh updates caught_up -> watching even when activities.all matches
  const requests: string[] = [];
  const sessionObj = { accessToken: "tok", username: "u1" };
  const sync = compile("src/lib/simkl/activities/sync.ts", {
    "../session": { getSession: () => sessionObj },
    "@/lib/active-profile-id": { activeProfileId: () => "u1" },
    "./gate": gateMod,
    "./targets": targets,
    "./store": store,
    "../client": {
      simklRequest: async (path: string) => {
        requests.push(path);
        if (path === "/sync/activities") return { all: "2026-10-07T00:00:00Z" };
        if (path.startsWith("/sync/all-items/shows/watching")) {
          return {
            shows: [
              {
                status: "watching",
                next_to_watch: "S01E11",
                total_episodes_count: 12,
                not_aired_episodes_count: 1,
                watched_episodes_count: 10,
                show: { title: "Caught Up Show", year: 2024, ids: { simkl: 102, imdb: "tt0102" } },
              },
            ],
          };
        }
        return { anime: [] };
      },
    },
  });
  await sync.syncWatchlistCache();
  assert.ok(requests.some((p) => p.includes("/sync/all-items/shows/watching")));
  assert.ok(!requests.some((p) => p.includes("/sync/all-items/movies/")));
  assert.deepEqual(store.getSimklSeriesBadge("tt0102"), { kind: "watching", remaining: 1 });

  // Fresh lastWatchingRefresh (< 6h) sends zero watching list requests
  requests.length = 0;
  await sync.syncWatchlistCache();
  assert.deepEqual(requests, ["/sync/activities"]);

  // Add a caught-up show to verify both buckets in buildWatchingBuckets
  const withCaughtUp = structuredClone(store.getLocalCache());
  withCaughtUp.items["107"] = {
    simklId: 107,
    type: "show",
    title: "Caught Up Show 2",
    year: 2025,
    status: "watching",
    userRating: null,
    watchedAt: "2026-10-09T00:00:00Z",
    nextToWatch: null,
    totalEpisodesCount: 8,
    notAiredEpisodesCount: 2,
    watchedEpisodesCount: 6,
    ids: { simkl: 107, imdb: "tt0107" },
  };
  store.saveLocalCache(withCaughtUp);

  // buildWatchingBuckets splits unwatched vs caughtUp, excludes hold/completed, and appends local CW
  const libraryId = compile("src/lib/library-id.ts", {});
  const watchingMerge = compile("src/views/library/watching-merge.ts", {
    "@/lib/library-id": libraryId,
    "@/lib/simkl/activities": store,
    "@/lib/stremio": { isCwMember: (i: any) => Boolean(i.state?.timeOffset) },
    "@/lib/watched-flag": { isWatchedFlagged: (id: string) => id === "tt9998" },
    "./shared": { parseTs: (s: string | null | undefined) => (s ? Date.parse(s) : null) },
  });
  const buckets = watchingMerge.buildWatchingBuckets(
    store.getLocalCache(),
    [
      {
        _id: "tt8888",
        type: "series",
        name: "Local Stremio Series",
        removed: false,
        state: { timeOffset: 100, lastWatched: "2026-10-08T00:00:00Z" },
      },
      {
        _id: "tt8889",
        type: "series",
        name: "Unbookmarked Stremio CW Series",
        removed: true,
        temp: true,
        state: { timeOffset: 120, lastWatched: "2026-10-08T01:00:00Z" },
      },
      {
        _id: "tt0104",
        type: "series",
        name: "On Hold Duplicate",
        removed: false,
        state: { timeOffset: 100, lastWatched: "2026-10-08T00:00:00Z" },
      },
      {
        _id: "tt9998",
        type: "series",
        name: "Flagged Complete Locally",
        removed: false,
        state: { timeOffset: 100, lastWatched: "2026-10-08T00:00:00Z" },
      },
    ],
    [
      {
        id: "tt7777",
        type: "series",
        name: "Local CW Show",
        positionMs: 50,
        durationMs: 200,
        t: 5000,
      },
    ],
    [],
  );
  const unwatchedIds = buckets.unwatched.map((e: any) => e.meta.id);
  assert.ok(unwatchedIds.includes("tt0102"));
  assert.ok(unwatchedIds.includes("tt0103"));
  assert.ok(unwatchedIds.includes("kitsu:5002"));
  assert.ok(unwatchedIds.includes("tt8888"));
  assert.ok(unwatchedIds.includes("tt8889"));
  assert.ok(unwatchedIds.includes("tt7777"));
  assert.ok(!unwatchedIds.includes("tt0104"));
  assert.ok(!unwatchedIds.includes("tt9998"));
  assert.ok(!unwatchedIds.includes("tt0107"));
  assert.deepEqual(
    buckets.caughtUp.map((e: any) => e.meta.id),
    ["tt0107"],
  );
});

test("regression: audit fixes for unmarkMetaWatched, O(1) manual episodes, updateCachedStatus, specials, not_aired null, and anime franchise summing", async () => {
  const ls = new Map<string, string>();
  const store = compile(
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
  const gateMod = {
    registerSimklUnifiedBridge: () => {},
    subscribeActivitiesMutation: () => () => {},
    getSimklUnifiedBridge: () => null,
  };
  const targets = compile("src/lib/simkl/activities/targets.ts", {
    "./store": store,
    "./gate": gateMod,
  });

  // I6: Franchise key sums remaining counts when two anime seasons are both watching.
  const c = store.emptyCache();
  c.items["301"] = {
    simklId: 301,
    type: "anime",
    animeType: "tv",
    title: "Cour 1",
    year: 2024,
    status: "watching",
    userRating: null,
    watchedAt: "2026-10-01T00:00:00Z",
    nextToWatch: "S01E11",
    totalEpisodesCount: 12,
    notAiredEpisodesCount: 0,
    watchedEpisodesCount: 10,
    ids: { simkl: 301, imdb: "tt0300", kitsu: 3001 },
  };
  c.items["302"] = {
    simklId: 302,
    type: "anime",
    animeType: "tv",
    title: "Cour 2",
    year: 2025,
    status: "watching",
    userRating: null,
    watchedAt: "2026-10-05T00:00:00Z",
    nextToWatch: "S01E02",
    totalEpisodesCount: 12,
    notAiredEpisodesCount: 0,
    watchedEpisodesCount: 1,
    ids: { simkl: 302, imdb: "tt0300", kitsu: 3002 },
  };
  // C3 + C4: completed show with 10 regular episodes and 10 watched
  c.items["303"] = {
    simklId: 303,
    type: "show",
    title: "Completed Show",
    year: 2020,
    status: "completed",
    userRating: 9,
    watchedAt: "2026-09-01T00:00:00Z",
    nextToWatch: null,
    totalEpisodesCount: 10,
    notAiredEpisodesCount: 0,
    watchedEpisodesCount: 10,
    watchedEpisodes: Array.from({ length: 10 }, (_, idx) => `1:${idx + 1}`),
    ids: { simkl: 303, imdb: "tt0303" },
  };
  for (const item of Object.values(c.items) as any[]) {
    store.indexItem(c, item, item.ids);
  }
  store.saveLocalCache(c);

  assert.deepEqual(store.getSimklSeriesBadge("tt0300"), { kind: "watching", remaining: 13 });

  // C3: updateCachedStatus preserves count fields when moving to hold, clears on plantowatch.
  targets.updateCachedStatusByTarget({ kind: "anime", ids: { simkl: 301 } }, "hold");
  assert.equal(store.getLocalCache().items["301"].totalEpisodesCount, 12);
  assert.equal(store.getLocalCache().items["301"].watchedEpisodesCount, 10);
  targets.updateCachedStatusByTarget({ kind: "anime", ids: { simkl: 301 } }, "watching");
  assert.deepEqual(store.getSimklSeriesBadge("kitsu:3001"), { kind: "watching", remaining: 2 });
  targets.updateCachedStatusByTarget({ kind: "anime", ids: { simkl: 301 } }, "plantowatch");
  assert.equal(store.getLocalCache().items["301"].nextToWatch, undefined);
  assert.equal(store.getLocalCache().items["301"].watchedEpisodesCount, undefined);

  // C4: Season 0 specials do not change regular episode counts or completed status, whereas
  // unmarking 1 regular episode on a completed show downgrades it to watching with remaining: 1.
  targets.addCachedEpisodesByTarget({ imdb: "tt0303" }, 0, [1], 4000);
  assert.equal(store.getLocalCache().items["303"].status, "completed");
  assert.equal(store.getLocalCache().items["303"].watchedEpisodesCount, 10);
  targets.removeCachedEpisodesByTarget({ imdb: "tt0303" }, 0, [1]);
  assert.equal(store.getLocalCache().items["303"].status, "completed");
  targets.removeCachedEpisodesByTarget({ imdb: "tt0303" }, 1, [10]);
  assert.equal(store.getLocalCache().items["303"].status, "watching");
  assert.equal(store.getLocalCache().items["303"].nextToWatch, "S01E10");
  assert.deepEqual(store.getSimklSeriesBadge("tt0303"), { kind: "watching", remaining: 1 });

  // I5: not_aired_episodes_count: null resets stale notAiredEpisodesCount to 0.
  const sessionObj = { accessToken: "tok", username: "u1" };
  const sync = compile("src/lib/simkl/activities/sync.ts", {
    "../session": { getSession: () => sessionObj },
    "@/lib/active-profile-id": { activeProfileId: () => "u1" },
    "./gate": gateMod,
    "./targets": targets,
    "./store": store,
    "../client": {
      simklRequest: async (path: string) => {
        if (path === "/sync/activities") return { all: "2026-10-08T00:00:00Z" };
        if (path.includes("date_from=")) {
          return {
            shows: [
              {
                status: "watching",
                next_to_watch: "S01E10",
                total_episodes_count: 10,
                not_aired_episodes_count: null,
                watched_episodes_count: 9,
                show: { title: "Completed Show", ids: { simkl: 303, imdb: "tt0303" } },
              },
            ],
          };
        }
        return {};
      },
    },
  });
  const seedForDelta = structuredClone(store.getLocalCache());
  seedForDelta.lastSync = "2026-10-01T00:00:00Z";
  seedForDelta.lastWatchingRefresh = new Date().toISOString();
  seedForDelta.items["303"].notAiredEpisodesCount = 2;
  store.saveLocalCache(seedForDelta);
  await sync.syncWatchlistCache();
  assert.equal(store.getLocalCache().items["303"].notAiredEpisodesCount, 0);

  // C2: hasManualWatchedEpisodes reflects setManualWatched in O(1) lookup.
  const mwLs = new Map<string, string>();
  const manualWatched = compile(
    "src/lib/manual-watched.ts",
    {
      "@/lib/stremio": {},
      "@/lib/storage-recovery": { persistCritical: (k: string, v: string) => mwLs.set(k, v) },
    },
    {
      localStorage: {
        getItem: (k: string) => mwLs.get(k) ?? null,
        setItem: (k: string, v: string) => mwLs.set(k, v),
        removeItem: (k: string) => mwLs.delete(k),
      },
    },
  );
  assert.equal(manualWatched.hasManualWatchedEpisodes("tt1234"), false);
  manualWatched.setManualWatched("tt1234", 1, 2, true);
  assert.equal(manualWatched.hasManualWatchedEpisodes("tt1234"), true);
  manualWatched.setManualWatched("tt1234", 1, 2, false);
  assert.equal(manualWatched.hasManualWatchedEpisodes("tt1234"), false);

  // C1: unmarkMetaWatched clears Simkl status + local cache only after confirmed removal.
  const simklCalls: string[] = [];
  const simklSess = { accessToken: "tok", username: "u1" };
  const markWatched = compile("src/lib/mark-watched.ts", {
    "@/lib/cinemeta": { meta: async () => null, narrowMediaType: (t: string) => t },
    "@/lib/playback-history": { savePlayback: () => {} },
    "@/lib/trakt/history": { pushWatched: async () => true },
    "@/lib/trakt/resolve": { markEpisodeWatched: async () => true },
    "@/lib/trakt/ids": { stremioIdToTraktTarget: () => ({ ok: false }) },
    "@/lib/trakt/session": { getSession: () => null },
    "@/lib/active-profile-id": { activeProfileId: () => "u1" },
    "@/lib/simkl/history": { addToHistory: async () => true },
    "@/lib/simkl/ids": {
      stremioIdToSimklTarget: () => ({ ok: false }),
      resolveSimklTarget: async () => null,
    },
    "@/lib/simkl/list-status": {
      clearSimklStatus: async (t: any) => {
        simklCalls.push(`clear:${t.kind}:${t.ids.imdb}`);
      },
    },
    "@/lib/simkl/session": { isAuthenticated: () => true, getSession: () => simklSess },
    "@/lib/movie-watched": { setMovieWatchedLocal: () => {} },
    "@/lib/local-cw": { clearLocalCw: () => {} },
    "@/lib/manual-watched": { recordManualWatchedMeta: () => {}, setManualWatchedMany: () => {} },
    "@/lib/watched-flag": { setWatchedFlag: () => {} },
    "@/lib/watch-events": { recordWatchEvent: () => {} },
    "@/lib/auth": { readActiveStremioAuthKey: () => null },
    "@/lib/stremio": { cloudWriteId: () => null },
    "@/lib/stremio-watched-sync": { markMovieWatchedStremio: async () => {} },
    "@/lib/stremio-episode-watched": { syncSeriesWatchedToStremio: async () => {} },
    "@/lib/providers/tmdb/tmdb-imdb-resolve": { tmdbImdbCached: () => null },
    "@/lib/aired": { airedOnly: (arr: unknown[]) => arr },
  });
  await markWatched.unmarkMetaWatched(
    { id: "tt0303", type: "series", name: "Completed Show", videos: [] },
    "tt0303",
  );
  assert.deepEqual(simklCalls, ["clear:show:tt0303"]);
  store.resetForProfile();
});

test("regression: profile switch preserves destination IDB cache and IDB write failures fall back safely", async () => {
  let profile = "p1";
  let session: { username: string } | null = { username: "alice" };
  const sessionSubs = new Set<() => void>();
  const idb = new Map<string, { at: number; data: unknown }>();
  const ls = new Map<string, string>();
  let failIdbWrite = false;

  const store = compile(
    "src/lib/simkl/activities/store.ts",
    {
      "@/lib/active-profile-id": { activeProfileId: () => profile },
      "@/lib/storage-recovery": {
        setItemWithRecovery: (k: string, v: string) => {
          ls.set(k, v);
          return true;
        },
      },
      "@/lib/idb-cache": {
        idbCacheGet: async (k: string) => idb.get(k) ?? null,
        idbCacheSet: async (k: string, v: { at: number; data: unknown }) => {
          idb.set(k, v);
        },
        idbCacheSetResult: async (k: string, v: { at: number; data: unknown }) => {
          if (failIdbWrite) return false;
          idb.set(k, v);
          return true;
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

  idb.set("simkl.cache.v3.p2", {
    at: 100,
    data: { ...store.emptyCache(), lastSync: "2026-10-10T00:00:00Z" },
  });

  compile("src/lib/simkl/activities.ts", {
    "@/lib/active-profile-id": { activeProfileId: () => profile },
    "./activities/gate": { subscribeActivitiesMutation: () => () => {} },
    "./activities/store": store,
    "./activities/sync": {
      resetSyncState: () => {},
      getSimklSyncState: () => ({}),
      subscribeSimklSyncState: () => () => {},
      syncWatchlistCache: async () => {},
      getCachedSimklData: async () => ({}),
    },
    "./activities/targets": {},
    "./session": {
      getSession: () => session,
      subscribeSession: (fn: () => void) => {
        sessionSubs.add(fn);
        return () => sessionSubs.delete(fn);
      },
    },
  });

  // Save pending write for p1, then switch to p2 in TrackerProfileBridge order:
  // resetForProfile (flushes p1) -> session reset (updates to p2/bob).
  const p1Cache = store.emptyCache();
  p1Cache.lastSync = "2026-11-01T00:00:00Z";
  store.saveLocalCache(p1Cache);

  profile = "p2";
  session = { username: "bob" };
  store.resetForProfile();
  for (const fn of sessionSubs) fn();
  await new Promise((r) => setTimeout(r, 10));

  assert.equal((idb.get("simkl.cache.v3.p1")?.data as any)?.lastSync, "2026-11-01T00:00:00Z");
  assert.equal((idb.get("simkl.cache.v3.p2")?.data as any)?.lastSync, "2026-10-10T00:00:00Z");

  // IDB write failure during v2->v3 migration must preserve legacy localStorage key.
  profile = "p3";
  session = { username: "carol" };
  for (const fn of sessionSubs) fn();
  ls.set(
    "harbor.simkl.cache.v2.p3",
    JSON.stringify({ ...store.emptyCache(), lastSync: "2026-09-01T00:00:00Z" }),
  );
  failIdbWrite = true;
  // Early synchronous peek before hydrateLocalCache must not bypass migration.
  assert.equal(store.getLocalCache()?.lastSync, "2026-09-01T00:00:00Z");
  await store.hydrateLocalCache();
  assert.equal(ls.has("harbor.simkl.cache.v2.p3"), true);
  assert.equal(idb.has("simkl.cache.v3.p3"), false);
  store.resetForProfile();
});

test("regression: failed unmark/remove has no cache corruption, mid-sync mutations survive, and invalid pruning cannot wipe library", async () => {
  const idb = new Map<string, { at: number; data: unknown }>();
  const ls = new Map<string, string>();
  const store = compile("src/lib/simkl/activities/store.ts", {
    "@/lib/active-profile-id": { activeProfileId: () => "u1" },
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
  });
  const gate = compile("src/lib/simkl/activities/gate.ts", {
    "../session": {
      getSession: () => ({ username: "u1" }),
      subscribeSession: () => () => {},
      removePendingWatchesByIds: () => {},
    },
    "../client": { simklRequest: async () => ({}) },
  });
  const targets = compile("src/lib/simkl/activities/targets.ts", {
    "./gate": gate,
    "./store": store,
  });

  // Wire gate -> targets just like activities.ts + sync.ts
  gate.subscribeActivitiesMutation((m: any) => {
    if (m?.kind === "remove-target") {
      targets.updateCachedStatusByTarget({ kind: "show", ids: m.ids }, null);
    } else if (m?.kind === "remove-episodes") {
      targets.removeCachedEpisodesByTarget(m.ids, m.season, m.episodes);
    }
  });

  const seeded = store.emptyCache();
  seeded.lastSync = "2026-10-01T00:00:00Z";
  seeded.lastWatchingRefresh = new Date().toISOString();
  seeded.items["501"] = {
    simklId: 501,
    type: "show",
    title: "Keep Me",
    year: 2024,
    status: "watching",
    userRating: null,
    watchedAt: "2026-10-01T00:00:00Z",
    watchedEpisodes: ["1:1", "1:2"],
    ids: { simkl: 501, imdb: "tt0501" },
  };
  seeded.imdbToSimkl["tt0501"] = 501;
  store.saveLocalCache(seeded);

  const historyMod = compile("src/lib/simkl/history.ts", {
    "@/lib/active-profile-id": { activeProfileId: () => "u1" },
    "./session": { getSession: () => ({ username: "u1" }), subscribeSession: () => () => {} },
    "@/lib/tracker-resolve": { resolveForMeta: async () => ({ ok: false }) },
    "./activities/gate": gate,
    "./client": {
      simklRequest: async () => {
        throw new Error("network down");
      },
    },
    "./ids": { simklTargetIds: (t: any) => t.ids },
  });
  const okUnmark = await historyMod.unmarkEpisodesWatched({ imdb: "tt0501" }, 1, [1]);
  assert.equal(okUnmark, false);
  assert.deepEqual(store.getLocalCache().items["501"].watchedEpisodes, ["1:1", "1:2"]);

  const watchlistMod = compile("src/lib/simkl/watchlist.ts", {
    "./activities/gate": gate,
    "./client": {
      simklRequest: async () => {
        throw new Error("network down");
      },
    },
    "./ids": { simklTargetIds: (t: any) => t.ids },
  });
  const okRemove = await watchlistMod.removeFromWatchlist({
    kind: "show",
    ids: { imdb: "tt0501" },
  });
  assert.equal(okRemove, false);
  assert.ok(store.getLocalCache().items["501"]);

  // Mid-sync mutation & deletion survive delta sync + invalid simkl_ids_only aborts without wiping.
  let mode: "bad-prune" | "delta" = "bad-prune";
  let releaseDelta!: () => void;
  let signalDeltaEntered!: () => void;
  const deltaEntered = new Promise<void>((r) => {
    signalDeltaEntered = r;
  });

  const syncSessionObj = { username: "u1" };
  const sync = compile("src/lib/simkl/activities/sync.ts", {
    "../session": { getSession: () => syncSessionObj },
    "@/lib/active-profile-id": { activeProfileId: () => "u1" },
    "./gate": gate,
    "./targets": targets,
    "./store": store,
    "../client": {
      simklRequest: async (path: string) => {
        if (path === "/sync/activities") {
          return mode === "bad-prune"
            ? { all: "2026-10-02T00:00:00Z", shows: { removed_from_list: "2026-10-02T00:00:00Z" } }
            : { all: "2026-10-03T00:00:00Z" };
        }
        if (path.includes("simkl_ids_only")) return null;
        if (path.includes("date_from") && mode === "delta") {
          signalDeltaEntered();
          await new Promise<void>((r) => {
            releaseDelta = r;
          });
          return {
            shows: [
              {
                status: "watching",
                show: { title: "Keep Me", ids: { simkl: 501, imdb: "tt0501" } },
                seasons: [{ number: 1, episodes: [{ number: 1 }] }],
              },
            ],
          };
        }
        return {};
      },
    },
  });

  await assert.rejects(sync.syncWatchlistCache(), /Invalid SIMKL ids-only/);
  assert.ok(store.getLocalCache().items["501"]);

  mode = "delta";
  const pendingDelta = sync.syncWatchlistCache();
  await deltaEntered;
  // User marks episode 3 watched locally while delta is in flight.
  targets.addCachedEpisodesByTarget({ imdb: "tt0501" }, 1, [3]);
  releaseDelta();
  await pendingDelta;
  assert.ok(store.getLocalCache().items["501"].watchedEpisodes.includes("1:3"));
  void ls;
  store.resetForProfile();
});

test("regression: mergeHistory deduplicates Trakt+Simkl and resets stale progress on simklNewer; Wrapped deduplicates anime and skips addedAt", async () => {
  const libraryId = compile("src/lib/library-id.ts", {});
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
        _id: "tt100",
        type: "series",
        name: "Show",
        state: {
          season: 1,
          episode: 1,
          duration: 1000,
          timeOffset: 400,
          flaggedWatched: 0,
          timesWatched: 0,
          lastWatched: "2026-10-01T00:00:00Z",
        },
        _mtime: "2026-10-01T00:00:00Z",
      },
    ],
    [{ type: "movie", title: "Shared Movie", imdb: "tt200", watchedAt: "2026-10-02T00:00:00Z" }],
    [
      {
        id: 1,
        simklId: 1,
        type: "episode",
        title: "Show",
        year: 2024,
        showImdb: "tt100",
        season: 1,
        number: 2,
        watchedAt: "2026-10-05T00:00:00Z",
      },
      {
        id: 2,
        simklId: 2,
        type: "movie",
        title: "Shared Movie",
        year: 2024,
        imdb: "tt200",
        watchedAt: "2026-10-02T00:05:00Z",
      },
    ],
  );
  assert.equal(merged.length, 2);
  const showEntry = merged.find((m: any) => m.meta.id === "tt100");
  assert.equal(showEntry.season, 1);
  assert.equal(showEntry.episode, 2);
  assert.equal(showEntry.progress, 0);
  assert.equal(showEntry.timeOffsetMs, 0);
  assert.equal(showEntry.item, undefined);

  // Wrapped: Trakt series + Simkl anime with same imdb deduplicate, and addedAt-only items are excluded.
  const wrappedCollect = compile("src/lib/wrapped/collect.ts", {
    "@/lib/manual-watched": { manualWatchedLibraryItems: () => [] },
    "@/lib/playback-history": { playbackEntries: () => [] },
    "@/lib/simkl/activities": {
      getLocalCache: () => null,
      hydrateLocalCache: async () => null,
      simklItemIsMovie: (it: any) => it.type === "movie",
      simklItemPrimaryId: (it: any, preferNative: boolean) =>
        preferNative && it.ids?.kitsu
          ? `kitsu:${it.ids.kitsu}`
          : (it.ids?.imdb ?? `simkl:${it.simklId}`),
      syncWatchlistCache: async () => ({
        items: {
          "10": {
            simklId: 10,
            type: "anime",
            title: "Shared Anime",
            year: 2024,
            status: "watching",
            userRating: null,
            watchedAt: "2026-10-01T10:00:10Z",
            lastWatchedAt: "2026-10-01T10:00:10Z",
            episodeWatchedAt: { "1:1": Date.parse("2026-10-01T10:00:10Z") },
            ids: { simkl: 10, imdb: "tt900", kitsu: 900 },
          },
          "11": {
            simklId: 11,
            type: "movie",
            title: "Imported Undated Movie",
            year: 2020,
            status: "completed",
            userRating: null,
            watchedAt: "2026-10-15T00:00:00Z",
            addedAt: "2026-10-15T00:00:00Z",
            lastWatchedAt: null,
            ids: { simkl: 11, imdb: "tt901" },
          },
        },
      }),
    },
    "@/lib/trakt/history": {
      fetchWatchedHistory: async () => [
        {
          id: 1,
          type: "episode",
          title: "Shared Anime",
          showImdb: "tt900",
          watchedAt: "2026-10-01T10:00:00Z",
        },
      ],
    },
    "@/lib/anime-detect": { isDetectedAnime: () => false },
  });

  const wrappedRes = await wrappedCollect.collectWatchEvents({
    traktConnected: true,
    simklConnected: true,
  });
  assert.equal(wrappedRes.events.length, 1);
  assert.equal(wrappedRes.events[0].type, "anime");
});

test("regression: nextToWatch null does not mark shows caught_up when earlier aired episodes remain unwatched", () => {
  const ls = new Map<string, string>();
  const store = compile(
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
  const gateMod = {
    registerSimklUnifiedBridge: () => {},
    subscribeActivitiesMutation: () => () => {},
    getSimklUnifiedBridge: () => null,
  };
  const targets = compile("src/lib/simkl/activities/targets.ts", {
    "./store": store,
    "./gate": gateMod,
  });
  const libraryId = compile("src/lib/library-id.ts", {});
  const watchingMerge = compile("src/views/library/watching-merge.ts", {
    "@/lib/library-id": libraryId,
    "@/lib/simkl/activities": store,
    "@/lib/stremio": { isCwMember: () => false },
    "@/lib/watched-flag": { isWatchedFlagged: () => false },
    "./shared": { parseTs: (s: string | null | undefined) => (s ? Date.parse(s) : null) },
  });

  const c = store.emptyCache();
  // 1) Ended/full show where user watched final season but skipped earlier seasons:
  // Simkl sets nextToWatch: null because nothing follows the finale, while aired > watchedCount.
  c.items["601"] = {
    simklId: 601,
    type: "show",
    title: "Curb Your Enthusiasm",
    year: 2000,
    status: "watching",
    userRating: null,
    watchedAt: "2026-11-24T00:00:00Z",
    lastWatchedAt: "2026-11-24T00:00:00Z",
    nextToWatch: null,
    totalEpisodesCount: 120,
    notAiredEpisodesCount: 0,
    watchedEpisodesCount: 20,
    watchedEpisodes: ["12:1", "12:10"],
    ids: { simkl: 601, imdb: "tt0601" },
  };
  // 2) Ongoing show where user watched latest aired episode but skipped earlier episodes.
  c.items["602"] = {
    simklId: 602,
    type: "show",
    title: "Ongoing With Skipped Episodes",
    year: 2024,
    status: "watching",
    userRating: null,
    watchedAt: "2026-11-24T00:00:00Z",
    nextToWatch: null,
    totalEpisodesCount: 12,
    notAiredEpisodesCount: 2,
    watchedEpisodesCount: 6,
    ids: { simkl: 602, imdb: "tt0602" },
  };
  // 3) Genuinely caught-up ongoing show.
  c.items["603"] = {
    simklId: 603,
    type: "show",
    title: "Genuinely Caught Up",
    year: 2025,
    status: "watching",
    userRating: null,
    watchedAt: "2026-11-24T00:00:00Z",
    nextToWatch: null,
    totalEpisodesCount: 12,
    notAiredEpisodesCount: 2,
    watchedEpisodesCount: 10,
    ids: { simkl: 603, imdb: "tt0603" },
  };
  // 4) Sparse nextToWatch: null entry without watchedEpisodesCount or watchedEpisodes.
  c.items["604"] = {
    simklId: 604,
    type: "show",
    title: "Sparse Caught Up",
    year: 2025,
    status: "watching",
    userRating: null,
    watchedAt: "2026-11-24T00:00:00Z",
    nextToWatch: null,
    totalEpisodesCount: 12,
    notAiredEpisodesCount: 2,
    ids: { simkl: 604, imdb: "tt0604" },
  };
  // 5) Fallback to watchedEpisodes array excluding Season 0 specials when watchedEpisodesCount is absent.
  c.items["605"] = {
    simklId: 605,
    type: "show",
    title: "Fallback Watched Episodes",
    year: 2020,
    status: "watching",
    userRating: null,
    watchedAt: "2026-11-24T00:00:00Z",
    nextToWatch: null,
    totalEpisodesCount: 120,
    notAiredEpisodesCount: 0,
    watchedEpisodes: ["0:1", "12:1", "12:2"],
    ids: { simkl: 605, imdb: "tt0605" },
  };
  for (const item of Object.values(c.items) as any[]) {
    store.indexItem(c, item, item.ids);
  }
  store.saveLocalCache(c);

  assert.deepEqual(store.getSimklSeriesBadge("tt0601"), { kind: "watching", remaining: 100 });
  const buckets = watchingMerge.buildWatchingBuckets(store.getLocalCache(), [], [], []);
  assert.ok(buckets.unwatched.some((e: any) => e.meta.id === "tt0601"));
  assert.ok(!buckets.caughtUp.some((e: any) => e.meta.id === "tt0601"));
  assert.ok(buckets.caughtUp.some((e: any) => e.meta.id === "tt0603"));

  targets.addCachedEpisodesByTarget({ imdb: "tt0601" }, 3, [1], 5000);
  assert.deepEqual(store.getSimklSeriesBadge("tt0601"), { kind: "watching", remaining: 99 });

  assert.deepEqual(store.getSimklSeriesBadge("tt0602"), { kind: "watching", remaining: 4 });
  assert.deepEqual(store.getSimklSeriesBadge("tt0603"), { kind: "caught_up" });
  assert.deepEqual(store.getSimklSeriesBadge("tt0604"), { kind: "caught_up" });
  assert.deepEqual(store.getSimklSeriesBadge("tt0605"), { kind: "watching", remaining: 118 });

  store.resetForProfile();
});

test("audit regressions: in-flight /sync/activities mutations, resolveSimklDetailId isolation, anime type preservation, alias map identity, purge epoch & idb-cache", async () => {
  let profile = "p1";
  let session: { accessToken: string } | null = { accessToken: "tok1" };
  const ls = new Map<string, string>();
  let idbShouldFail = false;
  let releasePendingIdbWrite!: () => void;
  const idbWritePaused = new Promise<void>((r) => {
    releasePendingIdbWrite = r;
  });

  const store = compile(
    "src/lib/simkl/activities/store.ts",
    {
      "@/lib/active-profile-id": { activeProfileId: () => profile },
      "@/lib/storage-recovery": {
        setItemWithRecovery: (k: string, v: string) => {
          ls.set(k, v);
          return true;
        },
      },
      "@/lib/idb-cache": {
        idbCacheGet: async () => null,
        idbCacheSet: async () => {},
        idbCacheSetVerified: async () => {
          await idbWritePaused;
          return !idbShouldFail;
        },
        idbCacheDelete: async () => {},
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
  const gateMod = compile("src/lib/simkl/activities/gate.ts", {
    "../session": {
      getSession: () => session,
      subscribeSession: () => () => {},
      removePendingWatchesByIds: () => {},
    },
    "../client": { simklRequest: async () => null },
  });
  const targets = compile("src/lib/simkl/activities/targets.ts", {
    "./gate": gateMod,
    "./store": store,
  });

  let releaseActivities!: () => void;
  const activitiesEntered = new Promise<void>((r) => {
    releaseActivities = r;
  });
  let finishActivities!: () => void;
  const activitiesGate = new Promise<void>((r) => {
    finishActivities = r;
  });

  const sync = compile("src/lib/simkl/activities/sync.ts", {
    "@/lib/active-profile-id": { activeProfileId: () => profile },
    "../session": { getSession: () => session },
    "./gate": gateMod,
    "./store": store,
    "./targets": targets,
    "../client": {
      simklRequest: async (path: string) => {
        if (path === "/sync/activities") {
          releaseActivities();
          await activitiesGate;
          return { all: "2026-11-29T00:00:00Z" };
        }
        return {};
      },
    },
  });

  // C1: Local mutation made while /sync/activities is in flight must survive.
  const seed = store.emptyCache();
  seed.lastSync = "2026-11-29T00:00:00Z";
  seed.lastWatchingRefresh = new Date().toISOString();
  seed.items["10"] = {
    simklId: 10,
    type: "anime",
    animeType: "tv",
    title: "Anime S2",
    year: 2025,
    status: "watching",
    userRating: null,
    watchedAt: "2026-11-28T00:00:00Z",
    watchedEpisodes: ["1:1"],
    episodeWatchedAt: { "1:1": 1000 },
    tvdbEpisodes: ["2:1"],
    tvdbEpisodeWatchedAt: { "2:1": 1000 },
    watchedEpisodesCount: 1,
    totalEpisodesCount: 12,
    notAiredEpisodesCount: 0,
    ids: { simkl: 10, imdb: "tt9999", kitsu: 8888, mal: 8889 },
  };
  store.indexItem(seed, seed.items["10"], seed.items["10"].ids);
  store.saveLocalCache(seed);

  const inFlightSync = sync.syncWatchlistCache();
  await activitiesEntered;
  targets.addCachedEpisodesByTarget({ kitsu: 8888 }, 1, [2], 2000);
  finishActivities();
  const afterSync = await inFlightSync;
  assert.ok(afterSync.items["10"].watchedEpisodes.includes("1:2"));

  // I1: updateCachedStatusByTarget preserves existing anime type.
  targets.updateCachedStatusByTarget({ kind: "show", ids: { kitsu: 8888 } }, "hold");
  assert.equal(store.getLocalCache().items["10"].type, "anime");

  // I2: removeCachedEpisodesByTarget via franchise imdb key only removes tvdbEpisodes,
  // preserving native season watchedEpisodes and watchedEpisodesCount.
  targets.removeCachedEpisodesByTarget({ imdb: "tt9999" }, 2, [1]);
  const afterFranchiseUnmark = store.getLocalCache().items["10"];
  assert.deepEqual(afterFranchiseUnmark.tvdbEpisodes, []);
  assert.deepEqual(afterFranchiseUnmark.watchedEpisodes, ["1:1", "1:2"]);
  assert.equal(afterFranchiseUnmark.watchedEpisodesCount, 2);

  // I3: buildSimklProgressFromCache shares watchedAt Map reference across alias keys.
  const listStatus = compile("src/lib/simkl/list-status.ts", {
    "@/lib/active-profile-id": { activeProfileId: () => profile },
    "./client": { simklRequest: async () => ({}) },
    "./session": { getSession: () => session, subscribeSession: () => () => {} },
    "./activities/gate": gateMod,
    "./ids": { simklTargetIds: () => ({}) },
  });
  const progress = listStatus.buildSimklProgressFromCache(store.getLocalCache());
  assert.ok(progress.watchedAt.get("kitsu:8888"));
  assert.equal(progress.watchedAt.get("kitsu:8888"), progress.watchedAt.get("mal:8889"));

  // I6: Switching profile via getLocalCache invalidates derivedCache.
  assert.equal(store.getSimklSeriesStatus("kitsu:8888"), "hold");
  profile = "p2";
  assert.equal(store.getSimklSeriesStatus("kitsu:8888"), null);

  // I7: Failed async IDB write after purgeProfileCache cannot resurrect legacy backup.
  profile = "p1";
  store.saveLocalCache(seed);
  // Force flush while IDB write fails after purge
  idbShouldFail = true;
  store.resetForProfile();
  store.purgeProfileCache("p1");
  releasePendingIdbWrite();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ls.get("harbor.simkl.cache.v2.p1"), undefined);

  // C2: resolveSimklDetailId aborts cache write on profile switch & uses movie namespace for anime movie.
  let releaseDetail!: () => void;
  const detailEntered = new Promise<void>((r) => {
    releaseDetail = r;
  });
  let finishDetail!: () => void;
  const detailGate = new Promise<void>((r) => {
    finishDetail = r;
  });
  const resolveDetail = compile("src/lib/simkl/resolve-detail-id.ts", {
    "@/lib/active-profile-id": { activeProfileId: () => profile },
    "./session": { getSession: () => session },
    "./activities/store": store,
    "./client": {
      simklRequest: async () => {
        releaseDetail();
        await detailGate;
        return { anime_type: "movie", ids: { tmdb: 5555 } };
      },
    },
  });
  profile = "p1";
  store.saveLocalCache(store.emptyCache());
  const detailPromise = resolveDetail.resolveSimklDetailId("simkl:777", "anime");
  await detailEntered;
  profile = "p2";
  store.saveLocalCache(store.emptyCache());
  finishDetail();
  const resolvedMovieId = await detailPromise;
  assert.equal(resolvedMovieId, "tmdb:movie:5555");
  assert.equal(store.getLocalCache().tmdbToSimkl["movie:5555"], undefined);

  // idb-cache.ts verified commit vs error
  const idbMod = compile(
    "src/lib/idb-cache.ts",
    {},
    {
      indexedDB: {
        open: () => {
          const req: any = {};
          queueMicrotask(() => {
            req.result = {
              objectStoreNames: { contains: () => true },
              transaction: () => {
                const tx: any = {
                  objectStore: () => ({ put: () => ({}) }),
                };
                queueMicrotask(() => tx.oncomplete?.());
                return tx;
              },
              close: () => {},
            };
            req.onsuccess?.();
          });
          return req;
        },
      },
    },
  );
  assert.equal(await idbMod.idbCacheSetResult("k", { at: 1, data: {} }), true);

  store.resetForProfile();
});
