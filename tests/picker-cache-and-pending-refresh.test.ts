// @ts-expect-error Node test types are intentionally outside the browser-only tsconfig.
import assert from "node:assert/strict";
// @ts-expect-error Node test types are intentionally outside the browser-only tsconfig.
import { readFileSync } from "node:fs";
// @ts-expect-error Node test types are intentionally outside the browser-only tsconfig.
import test from "node:test";
import ts from "typescript";
import { buildPickerConfigHash, getPickerCache, setPickerCache } from "../src/lib/picker-cache.ts";
import { isExplicitlyCached } from "../src/lib/streams/cached.ts";
import { parseStream } from "../src/lib/streams/parser/parser-stream.ts";
import { computeCorpusStats, rankAndPick, scoreStream } from "../src/lib/streams/scoring.ts";
import { applyTrust } from "../src/lib/streams/trust.ts";

function loadTs(
  file: string,
  dependencies: Record<string, unknown>,
  globals: Record<string, unknown> = {},
) {
  const compiled = ts.transpileModule(
    readFileSync(new URL(`../${file}`, import.meta.url), "utf8"),
    {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    },
  ).outputText;
  const module = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", ...Object.keys(globals), compiled)(
    (id: string) => {
      assert.ok(id in dependencies, `Unexpected dependency ${id}`);
      return dependencies[id];
    },
    module,
    module.exports,
    ...Object.values(globals),
  );
  return module.exports;
}

test("getPickerCache evicts entries older than STALE_MS on read", () => {
  const origNow = Date.now;
  let now = 1_700_000_000_000;
  Date.now = () => now;
  try {
    const meta = { id: "tt0108778", type: "series" as const, name: "Friends" };
    const episode = { season: 6, episode: 1 };
    const hash = buildPickerConfigHash({
      addonTransportUrls: ["http://127.0.0.1:7000/manifest.json"],
      debridSlugs: [],
      scraperKeys: [],
      filterMode: "balanced",
      streamIds: ["tt0108778:6:1"],
    });
    const stream = parseStream({
      addonId: "org.stremio.stremlist",
      addonName: "StremList",
      name: "[PikPak ⚡] StremList 1080p",
      title: "Friends.S06E01.1080p.mkv",
      url: "http://127.0.0.1:7000/play/abc",
    });
    const scored = { ...stream, score: 80, reasons: [], tier: "1080p" as const };
    setPickerCache(
      meta,
      episode,
      {
        picker: { primary: scored, byTier: { "1080p": scored }, all: [scored] },
        rejected: [],
        raw: { addon: [], library: [] },
      },
      hash,
      true,
    );

    assert.ok(getPickerCache(meta, episode, hash), "Fresh cache entry should be returned");
    now += 31 * 60 * 1000;
    assert.equal(getPickerCache(meta, episode, hash), null, "Stale cache entry should return null");
  } finally {
    Date.now = origNow;
  }
});

test("buildPickerConfigHash differentiates streamIds", () => {
  const base = {
    addonTransportUrls: ["http://127.0.0.1:7000/manifest.json"],
    debridSlugs: [],
    scraperKeys: [],
    filterMode: "balanced",
  };
  const tmdbHash = buildPickerConfigHash({ ...base, streamIds: ["tmdb:tv:1668:6:1"] });
  const imdbHash = buildPickerConfigHash({ ...base, streamIds: ["tt0108778:6:1"] });
  assert.notEqual(tmdbHash, imdbHash);
});

test("fetchAddonStreams reports cache-pending header and refreshCachePendingAddons upgrades streams", async () => {
  const requests: Array<{ url: string; headers: Record<string, string> }> = [];
  const stremListUrl = "http://127.0.0.1:7000/manifest.json";
  const otherAddonUrl = "https://other.example/manifest.json";

  const mockFetch = async (url: string, init?: RequestInit) => {
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    requests.push({ url, headers });
    if (url.startsWith("http://127.0.0.1:7000/")) {
      const waiting = headers["x-harbor-wait-cache"] === "1";
      return new Response(
        JSON.stringify({
          streams: [
            {
              name: waiting ? "[PikPak ⚡] StremList 1080p" : "[PikPak 🧲] StremList 1080p",
              title: "Friends.S06E01.1080p.BluRay.x265.mkv\n👤 279 💾 634 MB",
              url: "http://127.0.0.1:7000/play/1a6558e5",
            },
          ],
        }),
        {
          status: 200,
          headers: waiting ? {} : { "X-StremList-Cache-Pending": "1" },
        },
      );
    }
    return new Response(
      JSON.stringify({
        streams: [
          {
            name: "Other 4K",
            title: "Friends.S06E01.2160p.WEB-DL.mkv\n👤 5 💾 2.8 GB",
            url: "https://other.example/friends-4k.mkv",
          },
        ],
      }),
      { status: 200 },
    );
  };

  const local = loadTs("src/lib/local-network.ts", {});
  const detect = loadTs("src/lib/streams/addon-detect.ts", {});
  const addonsMod = loadTs(
    "src/lib/streams/addons.ts",
    {
      "@/lib/safe-fetch": { safeFetch: mockFetch, safeFetchLocal: mockFetch },
      "@/lib/local-network": local,
      "@/lib/debug": { dlog() {}, dwarn() {} },
      "@/lib/fetch-fallback-policy": { isHarborFetchPolicyError: () => false },
      "./addon-detect": { ...detect, isAddonRanked: () => false, isStatusOnlyAddon: () => false },
      "./cached": { hasUncachedMarker: () => false },
      "@/lib/torrent/magnet": {},
      "./plugins/addon": { isPluginAddon: () => false, PLUGIN_ADDON_PREFIX: "plugin:" },
    },
    { console: { info() {} }, performance, AbortController, Headers, Response },
  );

  const pipelineMod = loadTs(
    "src/lib/streams/pipeline.ts",
    {
      "@/lib/debug": { dlog() {} },
      "./addons": addonsMod,
      "./priority-partition": { applyStreamPriority: (p: unknown) => p },
      "./anitomy": { enhanceAnimeStreams: async () => {} },
      "./anime-identity-core": {
        partitionByExactAnimeEpisode: (s: unknown[]) => ({ keep: s, drop: [] }),
      },
      "./library": { fetchLibraryStreams: async () => [] },
      "./parser": { parseStream },
      "./trust": { applyTrust },
      "./scoring": { computeCorpusStats, rankAndPick, scoreStream },
    },
    { window: undefined, performance, AbortController },
  );

  const stremListAddon = {
    transportUrl: stremListUrl,
    manifest: {
      id: "org.stremio.stremlist",
      name: "StremList",
      resources: ["stream"],
      types: ["series"],
    },
  };
  const otherAddon = {
    transportUrl: otherAddonUrl,
    manifest: { id: "org.other", name: "Other", resources: ["stream"], types: ["series"] },
  };
  const input = {
    request: { type: "series", ids: ["tt0108778:6:1"] },
    query: {
      type: "series" as const,
      imdbId: "tt0108778",
      title: "Friends",
      season: 6,
      episode: 1,
    },
    addons: [stremListAddon, otherAddon],
    debrids: [],
    trust: { disabled: true },
    score: { activeDebrids: [], mediaKind: "series" as const },
  };

  const progressReports: Array<{ cachePendingAddonUrls?: string[] }> = [];
  const ac = new AbortController();
  const initial = await pipelineMod.runPipeline(input, ac.signal, undefined, (p: any) => {
    progressReports.push(p);
  });

  assert.deepEqual(initial.cachePendingAddonUrls, [stremListUrl]);
  assert.ok(progressReports.some((p) => p.cachePendingAddonUrls?.includes(stremListUrl)));
  assert.equal(initial.raw.addon.length, 2);

  requests.length = 0;
  const refreshed = await pipelineMod.refreshCachePendingAddons(input, initial, ac.signal);
  assert.ok(refreshed, "Follow-up refresh should return an updated result");
  assert.equal(requests.length, 1, "Follow-up should only query the cache-pending addon");
  assert.equal(requests[0].headers["x-harbor-wait-cache"], "1");
  assert.equal(refreshed.raw.addon.length, 2, "Untouched addon streams should be preserved");

  const upgraded = refreshed.picker.all.find(
    (s: any) => s.url === "http://127.0.0.1:7000/play/1a6558e5",
  );
  assert.ok(upgraded, "Upgraded StremList stream should be present");
  assert.equal(
    isExplicitlyCached(upgraded),
    true,
    "Upgraded stream should now be explicitly cached",
  );
  assert.equal(
    refreshed.picker.all[0].url,
    "http://127.0.0.1:7000/play/1a6558e5",
    "Newly cached stream should rank first",
  );
});
