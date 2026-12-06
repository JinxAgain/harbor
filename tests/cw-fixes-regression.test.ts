// @ts-expect-error Node test types are intentionally outside the browser-only tsconfig.
import assert from "node:assert/strict";
// @ts-expect-error Node test types are intentionally outside the browser-only tsconfig.
import { readFileSync } from "node:fs";
// @ts-expect-error Node test types are intentionally outside the browser-only tsconfig.
import test from "node:test";
import ts from "typescript";
import "./_localstorage-stub.ts";
import { collectCrossIdDismissSiblings, dedupeCwItems } from "../src/lib/cw-dedup.ts";
import { isNextAired } from "../src/lib/cw-resurface.ts";
import { DEFAULT } from "../src/lib/settings/defaults.ts";
import { parseStoredSettings } from "../src/lib/settings/load.ts";
import { absorbCloudAnimeCw } from "../src/lib/anime-cw-absorb.ts";
import { clearLocalCw, listLocalCw, saveLocalCw } from "../src/lib/local-cw.ts";
import type { LibraryItem } from "../src/lib/stremio.ts";

const lastWatchedOf = (i: LibraryItem): number => {
  const lw = Date.parse(i.state?.lastWatched ?? "");
  if (Number.isFinite(lw) && lw > 0) return lw;
  const mt = Date.parse(i._mtime ?? "");
  return Number.isFinite(mt) ? mt : 0;
};

function makeSeriesItem(
  overrides: Partial<LibraryItem> & { _id: string; name: string },
): LibraryItem {
  const now = overrides._mtime ?? "2026-12-06T12:00:00.000Z";
  return {
    type: "series",
    removed: false,
    temp: false,
    _ctime: now,
    _mtime: now,
    state: {
      timeOffset: 1_500_000,
      duration: 1_560_000,
      season: 1,
      episode: 2,
      video_id: `${overrides._id}:1:2`,
      lastWatched: now,
      flaggedWatched: 0,
    },
    ...overrides,
  };
}

test("dedupeCwItems preserves slot order, prefers canonical IMDb id, clears stale external flag, and preserves newer local progress", () => {
  const t0 = "2026-12-06T12:00:00.000Z";
  const t30 = "2026-12-06T12:00:30.000Z";
  const tOlder = "2026-12-06T11:00:00.000Z";

  // 1) Local tmdb at slot 0 + external trakt tt at slot 2 -> canonical tt wins IN PLACE at slot 0,
  // clears external flag (local won echo window), keeps real local duration/offset, inherits poster.
  const tmdb = makeSeriesItem({
    _id: "tmdb:tv:76669",
    name: "Derry Girls",
    poster: "tmdb-poster.jpg",
    background: "tmdb-bg.jpg",
    local: true,
    _mtime: t30,
    state: {
      timeOffset: 1_400_000,
      duration: 1_500_000,
      season: 1,
      episode: 2,
      video_id: "tmdb:tv:76669:1:2",
      lastWatched: t30,
    },
  });
  const middle = makeSeriesItem({
    _id: "tt9999999",
    name: "Blade Runner 2099",
    _mtime: tOlder,
  });
  const imdbTrakt = makeSeriesItem({
    _id: "tt7120662",
    name: "Derry Girls",
    external: "trakt",
    _mtime: t0,
    state: {
      timeOffset: 2_464_000,
      duration: 2_640_000,
      season: 1,
      episode: 2,
      video_id: "tt7120662:1:2",
      lastWatched: t0,
    },
  });

  const out = dedupeCwItems([tmdb, middle, imdbTrakt], lastWatchedOf);
  assert.equal(out.length, 2);
  assert.equal(out[0]._id, "tt7120662", "canonical IMDb id should win in-place at index 0");
  assert.equal(out[1]._id, "tt9999999", "slot order must be preserved");
  assert.equal(
    out[0].external,
    undefined,
    "external flag must be cleared when local wins echo window",
  );
  assert.equal(out[0].local, true);
  assert.equal(out[0].poster, "tmdb-poster.jpg");
  assert.equal(out[0].state?.duration, 1_500_000);
  assert.equal(out[0].state?.timeOffset, 1_400_000);
  assert.equal(out[0].state?.video_id, "tt7120662:1:2");

  // 2) Two non-external items within 60s: canonical tt keeps newer local tmdb progress & completion flag
  const cloudStale = makeSeriesItem({
    _id: "tt7120662",
    name: "Derry Girls",
    _mtime: t0,
    state: {
      timeOffset: 100_000,
      duration: 0,
      season: 1,
      episode: 2,
      video_id: "tt7120662:1:2",
      lastWatched: t0,
      flaggedWatched: 0,
    },
  });
  const localNewer = makeSeriesItem({
    _id: "tmdb:tv:76669",
    name: "Derry Girls",
    local: true,
    _mtime: t30,
    state: {
      timeOffset: 1_450_000,
      duration: 1_500_000,
      season: 1,
      episode: 2,
      video_id: "tmdb:tv:76669:1:2",
      lastWatched: t30,
      flaggedWatched: 1,
    },
  });
  const merged = dedupeCwItems([cloudStale, localNewer], lastWatchedOf);
  assert.equal(merged.length, 1);
  assert.equal(merged[0]._id, "tt7120662");
  assert.equal(merged[0].state?.timeOffset, 1_450_000);
  assert.equal(merged[0].state?.duration, 1_500_000);
  assert.equal(merged[0].state?.flaggedWatched, 1);
  assert.equal(merged[0].state?.video_id, "tt7120662:1:2");
});

test("dedupeCwItems prefers native anime id, prevents same-id orphans, and does not collide non-Latin titles", () => {
  const t = "2026-12-06T12:00:00.000Z";
  const imdb = makeSeriesItem({
    _id: "tt43613803",
    name: "Fool Night",
    isAnime: true,
    _mtime: t,
  });
  const kitsu = makeSeriesItem({
    _id: "kitsu:50792",
    name: "Fool Night",
    isAnime: true,
    _mtime: t,
  });

  const animeOut = dedupeCwItems([imdb, kitsu], lastWatchedOf);
  assert.equal(animeOut.length, 1);
  assert.equal(animeOut[0]._id, "kitsu:50792");

  // Same-id merge updating an empty-name stub to a name already claimed by another id must not leave orphans
  const named = makeSeriesItem({ _id: "tt7120662", name: "Derry Girls", _mtime: t });
  const unnamedStub = makeSeriesItem({
    _id: "tmdb:tv:76669",
    name: "",
    _mtime: "2026-12-06T11:59:50.000Z",
  });
  const namedLocal = makeSeriesItem({
    _id: "tmdb:tv:76669",
    name: "Derry Girls",
    poster: "p.jpg",
    local: true,
    _mtime: t,
  });
  const orphanCheck = dedupeCwItems([named, unnamedStub, namedLocal], lastWatchedOf);
  assert.equal(orphanCheck.length, 1);
  assert.equal(orphanCheck[0]._id, "tt7120662");
  assert.equal(orphanCheck[0].poster, "p.jpg");

  // Non-Latin titles (empty franchiseDedupKey) must never collide in dedup or sibling dismissal
  const kr = makeSeriesItem({ _id: "tt10919420", name: "오징어 게임", _mtime: t });
  const jp = makeSeriesItem({ _id: "tt2560140", name: "進撃の巨人", _mtime: t });
  const nonLatin = dedupeCwItems([kr, jp], lastWatchedOf);
  assert.equal(nonLatin.length, 2);

  const candidateIds = new Set<string>([kr._id]);
  const siblings = collectCrossIdDismissSiblings(kr, [kr, jp], candidateIds);
  assert.deepEqual(siblings, []);
  assert.equal(candidateIds.has(jp._id), false);
});

test("shows.tsx uses cross-ID dedup, excludes anime unconditionally, and dismisses cross-ID siblings safely", () => {
  const showsSrc = readFileSync(new URL("../src/views/shows.tsx", import.meta.url), "utf8");
  assert.match(showsSrc, /dedupeCwItems\(/);
  assert.match(showsSrc, /if \(isAnimeCwItem\(i\)\) return false;/);
  assert.doesNotMatch(showsSrc, /settings\.animeOnlyInAnimeRoom/);
  assert.match(showsSrc, /collectCrossIdDismissSiblings\(/);
});

test("isNextAired treats missing airDate as aired and explicit future airDate as unaired", () => {
  assert.equal(isNextAired(true, undefined), true);
  assert.equal(isNextAired(true, ""), true);
  assert.equal(isNextAired(true, "2026-11-25T18:00:00.000Z"), true);
  assert.equal(isNextAired(true, "2099-01-01T00:00:00.000Z"), false);
  assert.equal(isNextAired(false, "2099-01-01T00:00:00.000Z"), false);
});

test("getAnimeEpisodes preserves finished batch dates (Fool Night), refines with AniZip when present, and clears ongoing placeholders", async () => {
  const src = readFileSync(new URL("../src/lib/series-episodes.ts", import.meta.url), "utf8");
  const code = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;

  const runWith = async (opts: {
    status: string;
    kitsuId: number;
    aniZipEpisodes?: Record<string, { airDateUtc?: string }>;
  }) => {
    const exports: Record<string, any> = {};
    const mocks: Record<string, any> = {
      "@/lib/cache": { lruSet: (m: Map<any, any>, k: any, v: any) => m.set(k, v) },
      "@/lib/memory-profiler": { registerCache: () => {} },
      "@/lib/safe-fetch": { safeFetch: async () => ({ ok: false }) },
      "./providers/tmdb": {},
      "./providers/tmdb/tmdb-client": {},
      "./providers/tmdb/tmdb-image-rungs": {},
      "./localized-text": {},
      "./meta-resource": {},
      "./providers/anime-kitsu-addon": {
        animeKitsuMeta: async () => ({
          id: `kitsu:${opts.kitsuId}`,
          type: "series",
          name: "Fool Night",
          status: opts.status,
          videos: [1, 2, 3, 4, 5, 6].map((ep) => ({
            id: `kitsu:${opts.kitsuId}:${ep}`,
            season: 1,
            episode: ep,
            title: `Ep ${ep}`,
            released: "2026-11-25T18:00:00.000Z",
          })),
        }),
      },
      "./providers/anime-mapping": {
        externalToKitsu: async () => opts.kitsuId,
        kitsuToAnilist: async () => null,
        resolveAnidbSeasonWindow: async () => null,
      },
      "./providers/kitsu": {
        kitsuEpisodes: async () => [],
        parseKitsuId: (id: string) => Number(id.split(":")[1]),
      },
      "./providers/anizip": {
        aniZipByKitsu: async () =>
          opts.aniZipEpisodes ? { mappings: {}, episodes: opts.aniZipEpisodes } : null,
        aniZipByAnilist: async () => null,
        pickEpisodeTitle: () => null,
      },
      "./providers/tvdb-proxy": {
        fetchTvdbProxyImages: async () => ({}),
        pickTvdbImage: () => null,
      },
      "./providers/anime-franchise-root": { franchiseRoot: async (id: string) => id },
      "./streams/anime-identity": { foreignAnimeProviderSeasons: async () => null },
    };
    new Function("require", "exports", code)((id: string) => mocks[id], exports);
    return exports.fetchEpisodeList(
      { id: `kitsu:${opts.kitsuId}`, type: "series", name: "Fool Night" },
      { tmdbKey: "" },
    );
  };

  const finishedEps = await runWith({ status: "finished", kitsuId: 50792 });
  assert.equal(finishedEps.length, 6);
  assert.equal(finishedEps[5].airDate, "2026-11-25T18:00:00.000Z");

  // Finished weekly anime with uniform Kitsu placeholder still gets AniZip per-episode refinement
  const refinedEps = await runWith({
    status: "finished",
    kitsuId: 50794,
    aniZipEpisodes: { "6": { airDateUtc: "2026-12-01T15:00:00.000Z" } },
  });
  assert.equal(refinedEps[5].airDate, "2026-12-01T15:00:00.000Z");

  const ongoingEps = await runWith({ status: "current", kitsuId: 50793 });
  assert.equal(ongoingEps.length, 6);
  assert.equal(ongoingEps[5].airDate, undefined);
});

test("useCwAdvance handles two-phase cold start ([] -> items), privacy scope isolation, target manual-watched invalidation, and non-Latin extra dedup", async () => {
  localStorage.clear();
  const src = readFileSync(
    new URL("../src/views/home/hooks/use-cw-advance.ts", import.meta.url),
    "utf8",
  );
  const code = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;

  const createHarness = (opts: {
    episodesById: Record<string, Array<{ season: number; episode: number; airDate?: string }>>;
    resurfaced?: Map<string, { season: number; episode: number }>;
    cwPerProfile?: boolean;
    manualWatched?: Map<string, boolean>;
  }) => {
    const states: any[] = [];
    const refs: any[] = [];
    const effects: any[] = [];
    let stateSlot = 0;
    let refSlot = 0;
    let effectSlot = 0;
    const pending: Array<() => void> = [];
    let perProfile = opts.cwPerProfile ?? false;
    const manual = opts.manualWatched ?? new Map<string, boolean>();
    const mocks: Record<string, any> = {
      react: {
        useState: (init: any) => {
          const s = stateSlot++;
          if (!(s in states)) states[s] = init;
          return [
            states[s],
            (u: any) => {
              states[s] = typeof u === "function" ? u(states[s]) : u;
            },
          ];
        },
        useRef: (c: any) => refs[refSlot++] ?? (refs[refSlot - 1] = { current: c }),
        useSyncExternalStore: (_sub: any, get: any) => get(),
        useEffect: (fn: any, deps: any[]) => {
          const s = effectSlot++;
          const old = effects[s];
          if (old && deps.every((d, idx) => Object.is(d, old.deps[idx]))) return;
          pending.push(() => {
            old?.cleanup?.();
            effects[s] = { deps, cleanup: fn() };
          });
        },
      },
      "@/lib/series-episodes": {
        fetchEpisodeList: async (meta: { id: string }) => opts.episodesById[meta.id] ?? [],
        nextUnwatchedAfter: (
          list: Array<{ season: number; episode: number; airDate?: string }>,
          from: { season: number; episode: number },
          isWatched: (s: number, e: number) => boolean,
        ) => {
          const idx = list.findIndex((e) => e.season === from.season && e.episode === from.episode);
          for (let i = Math.max(0, idx); i < list.length; i++) {
            if (!isWatched(list[i].season, list[i].episode)) return list[i];
          }
          return null;
        },
      },
      "@/lib/episode-progress": { getEpisodeProgress: () => ({ watched: false }) },
      "@/lib/simkl/activities": { getLocalCache: () => null, subscribeSimklCache: () => () => {} },
      "@/lib/simkl/list-status": {
        buildSimklProgressFromCache: () => ({ watched: new Map(), statuses: new Map() }),
        loadSimklProgress: async () => ({
          watched: new Map(),
          watchedAt: new Map(),
          statuses: new Map(),
          completedSeries: [],
        }),
        simklWatchedForId: () => new Set(),
        statusForId: () => undefined,
      },
      "@/lib/simkl/session": { getSession: () => null, subscribeSession: () => () => {} },
      "@/lib/manual-watched": {
        manualWatchedState: (id: string, s: number, e: number) => manual.get(`${id}:${s}:${e}`),
      },
      "@/lib/stremio": {
        episodeFromVideoId: () => null,
        isAnimeCwItem: (i: LibraryItem) => i._id.startsWith("kitsu:") || i.isAnime === true,
        isCwMember: () => true,
        libraryMetaType: (t: string) => t,
      },
      "@/lib/hidden-episodes": { isEpisodeHidden: () => false },
      "@/lib/cw-resurface": {
        isNextAired,
        resurfaceCandidates: async () => opts.resurfaced ?? new Map(),
      },
      "@/lib/resume": { lastPlayedEpisode: () => null, readResumeEntry: () => null },
      "@/lib/season-view-pref": { getViewedSeason: () => undefined },
      "@/lib/anime-cw-ids": { getAnimeCwId: () => null },
      "@/lib/cw-anime-episode": {
        preferredMixedSeason: () => undefined,
        providerAliasCoords: () => [],
        resolveEffectiveEpisode: (_l: any, s: number, e: number) => ({
          season: s,
          episode: e,
          remappedMixed: false,
        }),
      },
      "@/lib/providers/anime-franchise-root": { isSplitFranchiseKitsu: () => false },
      "@/lib/providers/kitsu": { parseKitsuId: () => null },
      "@/lib/providers/jikan": {
        franchiseDedupKey: (n: string) => n.toLowerCase().replace(/[^a-z0-9]/g, ""),
      },
      "@/lib/settings": {
        useSettings: () => ({
          settings: {
            cwHideCaughtUp: true,
            watchedThreshold: 85,
            cwPerProfile: perProfile,
            cwSources: { simkl: false },
          },
        }),
      },
      "@/lib/cw-dismiss": { isCwDismissed: () => false, useCwDismissVersion: () => 0 },
      "@/lib/profiles": {
        useProfiles: () => ({ activeProfile: { id: "p1" }, profiles: [] }),
        anyProfileSharesStremioWith: () => true,
      },
      "@/lib/local-cw": { listLocalCw: () => [] },
      "@/lib/continue-watching": { localToLibraryItem: (x: any) => x },
      "@/lib/player/playback-finished": {
        DEFAULT_WATCHED_THRESHOLD_PCT: 85,
        isPlaybackFinished: (pos: number, dur: number, pct = 85) =>
          dur > 0 && pos / dur >= pct / 100,
      },
    };
    const mod = { exports: {} as any };
    new Function("require", "module", "exports", "window", "document", code)(
      (id: string) => mocks[id],
      mod,
      mod.exports,
      {
        setTimeout: () => 1,
        clearTimeout: () => {},
        setInterval: () => 1,
        clearInterval: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
      },
      { visibilityState: "visible", addEventListener: () => {}, removeEventListener: () => {} },
    );
    const render = (items: LibraryItem[], lib?: LibraryItem[]) => {
      stateSlot = 0;
      refSlot = 0;
      effectSlot = 0;
      return mod.exports.useCwAdvance(items, "", true, lib ?? items, "only");
    };
    const flush = async () => {
      while (pending.length) pending.shift()!();
      await new Promise((r) => setTimeout(r, 20));
    };
    const setPerProfile = (v: boolean) => {
      perProfile = v;
    };
    return { render, flush, setPerProfile, manual };
  };

  const foolNight = makeSeriesItem({
    _id: "kitsu:50792",
    name: "Fool Night",
    isAnime: true,
    state: {
      timeOffset: 1_450_000,
      duration: 1_500_000,
      season: 1,
      episode: 5,
      video_id: "kitsu:50792:1:5",
      lastWatched: "2026-12-06T12:00:00.000Z",
    },
  });
  const edgerunnersFinale = makeSeriesItem({
    _id: "kitsu:50016",
    name: "Cyberpunk: Edgerunners",
    isAnime: true,
    state: {
      timeOffset: 1_450_000,
      duration: 1_500_000,
      season: 1,
      episode: 10,
      video_id: "kitsu:50016:1:10",
      lastWatched: "2026-12-06T11:00:00.000Z",
    },
  });

  const episodesById = {
    "kitsu:50792": [1, 2, 3, 4, 5, 6].map((ep) => ({ season: 1, episode: ep })),
    "kitsu:50016": [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((ep) => ({
      season: 1,
      episode: ep,
      airDate: "2026-10-20",
    })),
  };

  // Duplicate resurfaced items in extra should be deduplicated, while distinct non-Latin titles both survive
  const dupExtraA = makeSeriesItem({ _id: "tt7120662", name: "Derry Girls" });
  const dupExtraB = makeSeriesItem({ _id: "tmdb:tv:76669", name: "Derry Girls" });
  const nonLatinA = makeSeriesItem({ _id: "tt10919420", name: "오징어 게임" });
  const nonLatinB = makeSeriesItem({ _id: "tt2560140", name: "進撃の巨人" });
  const h1 = createHarness({
    episodesById,
    resurfaced: new Map([
      ["tt7120662", { season: 1, episode: 3 }],
      ["tmdb:tv:76669", { season: 1, episode: 3 }],
      ["tt10919420", { season: 1, episode: 2 }],
      ["tt2560140", { season: 1, episode: 2 }],
    ]),
  });
  const lib1 = [foolNight, edgerunnersFinale, dupExtraA, dupExtraB, nonLatinA, nonLatinB];
  h1.render([foolNight, edgerunnersFinale], lib1);
  await h1.flush();
  const settled = h1.render([foolNight, edgerunnersFinale], lib1);
  assert.equal(
    settled.some((i: LibraryItem) => i._id === "kitsu:50016"),
    false,
  );
  const fn = settled.find((i: LibraryItem) => i._id === "kitsu:50792");
  assert.ok(fn);
  assert.equal(fn.state?.episode, 6);
  assert.equal(fn.upNext, true);
  assert.equal(settled.filter((i: LibraryItem) => i.name === "Derry Girls").length, 1);
  assert.equal(
    settled.some((i: LibraryItem) => i._id === "tt10919420"),
    true,
  );
  assert.equal(
    settled.some((i: LibraryItem) => i._id === "tt2560140"),
    true,
  );

  // Two-phase real cold start: render 1 mounts with [] and flushes, then cloud/external items arrive on render 2.
  // Startup cache must still apply per-item before the second async fetch completes!
  const h2 = createHarness({ episodesById });
  assert.deepEqual(h2.render([]), []);
  await h2.flush();
  const arrived = h2.render([foolNight, edgerunnersFinale]);
  assert.equal(
    arrived.some((i: LibraryItem) => i._id === "kitsu:50016"),
    false,
    "finished finale must not flash when cloud items arrive after initial empty mount",
  );
  assert.equal(arrived.length, 1);
  assert.equal(arrived[0]._id, "kitsu:50792");
  assert.equal(arrived[0].state?.episode, 6);
  assert.equal(arrived[0].upNext, true);

  // Toggling cwPerProfile switches scope (shared:p1 -> priv:p1) and must NOT leak shared cache
  h2.setPerProfile(true);
  const privView = h2.render([foolNight, edgerunnersFinale]);
  assert.equal(privView.length, 2, "shared cache entries must not leak into private CW scope");
  h2.setPerProfile(false);

  // Marking the cached target episode (S1E6) manually watched invalidates the cached S1E6 Up Next card
  h2.manual.set("kitsu:50792:1:6", true);
  const afterManualNext = h2.render([foolNight]);
  assert.equal(afterManualNext[0].state?.episode, 5);
  assert.equal(afterManualNext[0].upNext, undefined);
});

test("parseStoredSettings migrates legacy animeOnlyInAnimeRoom to false once while preserving future opt-in, and absorbCloudAnimeCw backfills legacy entries", () => {
  assert.equal(DEFAULT.animeOnlyInAnimeRoom, false);

  const fresh = parseStoredSettings(null);
  assert.equal(fresh.animeOnlyInAnimeRoom, false);

  const migrated = parseStoredSettings(JSON.stringify({ animeOnlyInAnimeRoom: true }));
  assert.equal(migrated.animeOnlyInAnimeRoom, false);
  assert.equal((migrated as Record<string, unknown>)._animeHomeCwOnV1, true);

  const optedBackIn = parseStoredSettings(
    JSON.stringify({ animeOnlyInAnimeRoom: true, _animeHomeCwOnV1: true }),
  );
  assert.equal(optedBackIn.animeOnlyInAnimeRoom, true);

  // Backfill legacy cloud-absorbed entry at identical timestamp t without overwriting genuine local file entries
  localStorage.clear();
  const ts = Date.now();
  const iso = new Date(ts).toISOString();
  saveLocalCw({
    id: "kitsu:50792",
    type: "series",
    name: "Fool Night",
    season: 1,
    episode: 5,
    videoId: "kitsu:50792:5",
    positionMs: 600_000,
    durationMs: 1_500_000,
    t: ts,
  });
  saveLocalCw({
    id: "kitsu:99999",
    type: "series",
    name: "Local Download Anime",
    source: "local",
    isAnime: true,
    season: 1,
    episode: 1,
    videoId: "kitsu:99999:1",
    positionMs: 600_000,
    durationMs: 1_500_000,
    t: ts,
  });

  absorbCloudAnimeCw([
    makeSeriesItem({
      _id: "kitsu:50792",
      name: "Fool Night",
      _mtime: iso,
      state: {
        timeOffset: 600_000,
        duration: 1_500_000,
        season: 1,
        episode: 5,
        video_id: "kitsu:50792:5",
        lastWatched: iso,
      },
    }),
    makeSeriesItem({
      _id: "kitsu:99999",
      name: "Local Download Anime",
      _mtime: iso,
      state: {
        timeOffset: 600_000,
        duration: 1_500_000,
        season: 1,
        episode: 1,
        video_id: "kitsu:99999:1",
        lastWatched: iso,
      },
    }),
  ]);
  const backfilled = listLocalCw(false).find((e) => e.id === "kitsu:50792");
  assert.ok(backfilled);
  assert.equal(backfilled.source, "library");
  assert.equal(backfilled.isAnime, true);

  const localKept = listLocalCw(false).find((e) => e.id === "kitsu:99999");
  assert.ok(localKept);
  assert.equal(localKept.source, "local", "genuine local entry must not be overwritten");

  clearLocalCw("kitsu:50792");
  clearLocalCw("kitsu:99999");
});
