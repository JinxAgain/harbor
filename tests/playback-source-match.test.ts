import "./_localstorage-stub.ts";
// @ts-expect-error Node test types are intentionally outside the browser-only tsconfig.
import assert from "node:assert/strict";
// @ts-expect-error Node test types are intentionally outside the browser-only tsconfig.
import test from "node:test";
import {
  buildPlaybackEntry,
  clearMatchingPlayback,
  preferredSourceAddonPending,
  readLastSeriesPlayback,
  readPlayback,
  savePlayback,
  streamMatchesEntry,
  streamMatchesReleaseLineage,
  streamMatchesSource,
} from "../src/lib/playback-history.ts";
import {
  dynamicRangeOf,
  dynamicRangeRank,
  normalizeDynamicRangePriority,
  selectSameSourceMatches,
} from "../src/lib/streams/same-source-match.ts";
import { isExplicitlyCached } from "../src/lib/streams/cached.ts";
import { buildMatchScores, MATCH_SAME_FILE } from "../src/lib/together/source-match.ts";

test("season-pack episodes match by torrent hash when their file-specific binge groups differ", () => {
  const entry = {
    infoHash: "ABCDEF123456",
    fileIdx: 3,
    addonId: "comet",
    resolution: "1080p",
    source: "BluRay",
    bingeGroup: "comet|torbox|abcdef123456|3",
    savedAt: Date.now(),
  };
  const nextEpisode = {
    infoHash: "abcdef123456",
    fileIdx: 4,
    addonId: "comet",
    resolution: "1080p",
    source: "BluRay",
    behaviorHints: { bingeGroup: "comet|torbox|abcdef123456|4" },
  };

  assert.equal(streamMatchesSource(nextEpisode, entry), true);
});

test("different known torrent hashes do not match through broader source metadata", () => {
  const entry = {
    infoHash: "pack-one",
    addonId: "torrentio",
    resolution: "1080p",
    source: "WEB-DL",
    bingeGroup: "shared-group",
    savedAt: Date.now(),
  };
  const differentRelease = {
    infoHash: "pack-two",
    addonId: "torrentio",
    resolution: "1080p",
    source: "WEB-DL",
    behaviorHints: { bingeGroup: "shared-group" },
  };

  assert.equal(streamMatchesSource(differentRelease, entry), false);
});

test("next episode keeps the same release group across per-episode torrents", () => {
  const entry = {
    infoHash: "episode-one-hash",
    addonId: "torrentio",
    resolution: "1080p",
    releaseGroup: "SUCCESSFULCRAB",
    source: "WEB-DL",
    savedAt: Date.now(),
  };
  const nextEpisode = {
    infoHash: "episode-two-hash",
    addonId: "torrentio",
    resolution: "1080p",
    releaseGroupNormalized: "SUCCESSFULCRAB",
    source: "WEB-DL",
  };

  assert.equal(streamMatchesSource(nextEpisode, entry), false);
  assert.equal(streamMatchesReleaseLineage(nextEpisode, entry), true);
});

test("next episode keeps the same release group when binge groups are file-specific", () => {
  const entry = {
    addonId: "comet",
    url: "https://debrid.example/episode-one",
    resolution: "1080p",
    releaseGroup: "NTB",
    source: "WEB-DL",
    bingeGroup: "comet|torbox|aaaa1111|3",
    savedAt: Date.now(),
  };
  const nextEpisode = {
    addonId: "comet",
    resolution: "1080p",
    releaseGroupNormalized: "NTB",
    source: "WEB-DL",
    behaviorHints: { bingeGroup: "comet|torbox|bbbb2222|4" },
  };

  assert.equal(streamMatchesSource(nextEpisode, entry), false);
  assert.equal(streamMatchesReleaseLineage(nextEpisode, entry), true);
});

test("next episode allows cross-addon lineage while rejecting different groups, resolutions, or unparsed titles", () => {
  const entry = {
    infoHash: "episode-one-hash",
    addonId: "comet",
    resolution: "1080p",
    releaseGroup: "NTB",
    source: "WEB-DL",
    savedAt: Date.now(),
  };
  const otherAddonSameLineage = {
    infoHash: "episode-two-hash",
    addonId: "torrentio",
    resolution: "1080p",
    releaseGroupNormalized: "NTB",
    source: "WEB-DL",
  };
  const otherGroup = {
    infoHash: "episode-two-hash",
    addonId: "comet",
    resolution: "1080p",
    releaseGroupNormalized: "FLUX",
    source: "WEB-DL",
  };
  const otherResolution = {
    infoHash: "episode-two-hash",
    addonId: "comet",
    resolution: "4K",
    releaseGroupNormalized: "NTB",
    source: "WEB-DL",
  };
  const unknownGroup = {
    infoHash: "episode-two-hash",
    addonId: "comet",
    resolution: "1080p",
    releaseGroupNormalized: null,
    source: "WEB-DL",
  };
  const entryWithoutGroup = { ...entry, releaseGroup: null };

  assert.equal(streamMatchesReleaseLineage(otherAddonSameLineage, entry), true);
  assert.equal(streamMatchesReleaseLineage(otherGroup, entry), false);
  assert.equal(streamMatchesReleaseLineage(otherResolution, entry), false);
  assert.equal(streamMatchesReleaseLineage(unknownGroup, entry), false);
  assert.equal(streamMatchesReleaseLineage(otherGroup, entryWithoutGroup), false);
});

test("streamMatchesSource does not match unrelated HTTP debrid streams lacking infoHash and bingeGroup", () => {
  const entry = {
    addonId: "stremthru",
    resolution: "4K",
    releaseGroup: "PLAYWEB",
    source: "WEB-DL",
    savedAt: Date.now(),
  };
  const differentReleaseSameAddon = {
    addonId: "stremthru",
    resolution: "4K",
    releaseGroupNormalized: "FLUX",
    source: "WEB-DL",
  };
  assert.equal(streamMatchesSource(differentReleaseSameAddon, entry), false);
  assert.equal(streamMatchesReleaseLineage(differentReleaseSameAddon, entry), false);
});

test("auto-play waits while the remembered source addon is still loading", () => {
  const entry = {
    addonId: "community.comet",
    resolution: "4K",
    source: "BluRay",
    savedAt: Date.now(),
  };
  const progress = {
    settled: 1,
    total: 2,
    queriedAddonIds: ["community.comet", "com.stremio.torrentio.addon"],
    settledAddonIds: ["com.stremio.torrentio.addon"],
  };

  assert.equal(preferredSourceAddonPending(entry, false, false, progress), true);
});

test("auto-play may fall back after the remembered source addon settles without a match", () => {
  const entry = {
    addonId: "community.comet",
    resolution: "4K",
    source: "BluRay",
    savedAt: Date.now(),
  };
  const progress = {
    settled: 2,
    total: 2,
    queriedAddonIds: ["community.comet", "com.stremio.torrentio.addon"],
    settledAddonIds: ["community.comet", "com.stremio.torrentio.addon"],
  };

  assert.equal(preferredSourceAddonPending(entry, false, false, progress), false);
});

test("auto-play does not wait once the remembered source already matched", () => {
  const entry = {
    addonId: "community.comet",
    resolution: "4K",
    source: "BluRay",
    savedAt: Date.now(),
  };
  const progress = {
    settled: 0,
    total: 1,
    queriedAddonIds: ["community.comet"],
    settledAddonIds: [],
  };

  assert.equal(preferredSourceAddonPending(entry, true, false, progress), false);
});

test("buildPlayInvite preserves sourceMetaId and tags series/anime/episodes as series mediaType", async () => {
  const { buildPlayInvite, toEpisodeRef } = await import("../src/lib/together/build-invite.ts");
  const ep = {
    season: 1,
    episode: 2,
    name: "Ep 2",
    sourceMetaId: "kitsu:12345",
  };
  const epRef = toEpisodeRef(ep);
  assert.equal(epRef.sourceMetaId, "kitsu:12345");

  const animeInvite = buildPlayInvite(
    { id: "kitsu:123", type: "anime", name: "Anime Show" } as any,
    ep,
  );
  assert.equal(animeInvite.mediaType, "series");
  assert.equal(animeInvite.episode?.sourceMetaId, "kitsu:12345");

  const movieWithEpInvite = buildPlayInvite(
    { id: "tt123", type: "movie", name: "Movie Mini" } as any,
    ep,
  );
  assert.equal(movieWithEpInvite.mediaType, "series");

  const pureMovieInvite = buildPlayInvite({
    id: "tt999",
    type: "movie",
    name: "Movie Alone",
  } as any);
  assert.equal(pureMovieInvite.mediaType, "movie");
});

test("useAutoCandidates falls back to release lineage, respects preferPacks with hostSource, and handles uncached same-source", async () => {
  const { readFileSync } = await import("node:fs");
  const ts = (await import("typescript")).default;
  const source = readFileSync(
    new URL("../src/views/play-picker/use-auto-candidates.ts", import.meta.url),
    "utf8",
  );
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const modExports: any = {};
  new Function("require", "exports", code)((name: string) => {
    if (name === "react") return { useMemo: (fn: any) => fn() };
    if (name.includes("playback-history")) {
      return {
        streamMatchesEntry,
      };
    }
    if (name.includes("same-source-match")) {
      return {
        DEFAULT_SAME_SOURCE_POLICY: {
          dynamicRangePriority: ["dv", "hdr", "sdr"],
          matchPreviousDynamicRange: true,
        },
        selectSameSourceMatches,
      };
    }
    if (name.includes("source-match")) return { buildMatchScores, MATCH_SAME_FILE };
    if (name.includes("cached")) return { isExplicitlyCached };
    if (name.includes("host-stream")) return { hostSourceStream: () => [] };
    if (name.includes("dead-streams")) return { isStreamDead: () => false };
    if (name.includes("stremio-stream"))
      return { engineP2pEligible: (s: any) => Boolean(s?.infoHash) };
    if (name.includes("picker-utils"))
      return {
        hasInstantMarker: () => false,
        isWatchHub: () => false,
        needsDownload: () => false,
        streamMatchesLangs: () => true,
      };
    if (name.includes("trust")) return { titleTokensPresent: () => true };
    if (name.includes("episode-span")) return { episodeSpanContains: () => true };
    return {};
  }, modExports);
  const { useAutoCandidates } = modExports;

  const lockedSourceEntry = {
    infoHash: "hash-ep1",
    addonId: "torrentio",
    resolution: "1080p",
    releaseGroup: "SUBSPLEASE",
    source: "WEB-DL",
    savedAt: Date.now(),
  };

  const ep2LineageStream: any = {
    infoHash: "hash-ep2", // different hash!
    addonId: "torrentio",
    resolution: "1080p",
    releaseGroupNormalized: "SUBSPLEASE",
    source: "WEB-DL",
    tier: "tier_1080p",
  };

  const hostPickedStream: any = {
    infoHash: "hash-host",
    addonId: "other",
    resolution: "1080p",
    releaseGroupNormalized: "OTHER",
    source: "WEB-DL",
    tier: "tier_1080p",
  };

  const candidates = useAutoCandidates({
    filteredPicker: {
      all: [hostPickedStream, ep2LineageStream],
      allRaw: [hostPickedStream, ep2LineageStream],
      primary: hostPickedStream,
    },
    previousPlayback: null,
    sourceEntry: lockedSourceEntry,
    isCached: () => true,
    addons: [],
    hasStrongAddon: false,
    isTorrentioStream: () => true,
    preferredLangs: [],
    hostSource: { infoHash: "hash-host" }, // hostSource present!
    preferPacks: true, // seasonLock active!
  });

  assert.ok(candidates.length > 0, "Candidates must not be empty");
  assert.equal(
    candidates[0].releaseGroupNormalized,
    "SUBSPLEASE",
    "Must select locked season release lineage as candidate 0 even when hostSource is present",
  );

  // Uncached same-source match (e.g. [PikPak 🧲]) is placed first when allowUncachedSourceMatch is true,
  // with cached non-matching streams following as fallbacks.
  const uncachedPlayweb: any = {
    url: "https://pikpak.example/uncached-sdr",
    addonId: "stremthru",
    resolution: "4K",
    hdrFormat: null,
    releaseGroupNormalized: "PLAYWEB",
    source: "WEB-DL",
    cached: {},
    tier: "4K",
  };
  const cachedOtherGroup: any = {
    url: "https://pikpak.example/cached-flux",
    addonId: "stremthru",
    resolution: "4K",
    hdrFormat: "DV",
    releaseGroupNormalized: "FLUX",
    source: "WEB-DL",
    cached: { rd: true },
    tier: "4K_DV",
  };
  const prevPlaywebEntry = {
    addonId: "stremthru",
    resolution: "4K",
    hdrFormat: null,
    releaseGroup: "PLAYWEB",
    source: "WEB-DL",
    savedAt: Date.now(),
  };

  const withUncachedAllowed = useAutoCandidates({
    filteredPicker: {
      all: [cachedOtherGroup, uncachedPlayweb],
      allRaw: [cachedOtherGroup, uncachedPlayweb],
      primary: cachedOtherGroup,
    },
    previousPlayback: null,
    sourceEntry: prevPlaywebEntry,
    allowUncachedSourceMatch: true,
    canAttemptUncached: (s: any) => Boolean(s.url),
    isCached: (s: any) => Boolean(s.cached?.rd),
    addons: [],
    hasStrongAddon: false,
    isTorrentioStream: () => false,
    preferredLangs: [],
  });
  assert.equal(withUncachedAllowed[0], uncachedPlayweb);
  assert.equal(withUncachedAllowed[1], cachedOtherGroup);

  const withoutUncachedAllowed = useAutoCandidates({
    filteredPicker: {
      all: [cachedOtherGroup, uncachedPlayweb],
      allRaw: [cachedOtherGroup, uncachedPlayweb],
      primary: cachedOtherGroup,
    },
    previousPlayback: null,
    sourceEntry: prevPlaywebEntry,
    allowUncachedSourceMatch: false,
    canAttemptUncached: (s: any) => Boolean(s.url),
    isCached: (s: any) => Boolean(s.cached?.rd),
    addons: [],
    hasStrongAddon: false,
    isTorrentioStream: () => false,
    preferredLangs: [],
  });
  assert.equal(withoutUncachedAllowed.length, 1);
  assert.equal(withoutUncachedAllowed[0], cachedOtherGroup);

  // Watch Together guest with keepSourceNextEpisode (preferPacks=false) and hostSource present:
  // guest's [PikPak ⚡] StremList [ToonsHub] source still ranks #0 ahead of host-matched HTTP links.
  const toonshubEntry = {
    addonId: "com.stremlist.addon",
    addonUrl: "https://stremlist.example/manifest.json",
    url: "http://10.0.0.2:7000/play/ep3",
    resolution: "1080p",
    releaseGroup: "TOONSHUB",
    source: "WEB-DL",
    savedAt: Date.now(),
  };
  const hdhubHostFuzzyMatch: any = {
    url: "https://r2.example/Fool.Night.S01E04.1080p.mkv",
    addonId: "hdhub",
    addonName: "HdHub",
    name: "HdHub 1080p",
    title: "Fool Night S01E04 1080p WEB-DL",
    parsedTitle: "Fool Night",
    resolution: "1080p",
    releaseGroupNormalized: "HOSTGROUP",
    source: "WEB-DL",
    cached: {},
    tier: "1080p",
    size: 1_100_000_000,
  };
  const penguHostFuzzyMatch: any = {
    url: "https://pengu.example/ep4.mp4",
    addonId: "penguplay",
    addonName: "PenguPlay",
    name: "PenguPlay 1080p",
    title: "Fool Night S01E04 1080p",
    parsedTitle: "Fool Night",
    resolution: "1080p",
    releaseGroupNormalized: "HOSTGROUP",
    source: "WEB-DL",
    cached: {},
    tier: "1080p",
    size: 1_080_000_000,
  };
  const pikpakToonshubEp4: any = {
    url: "http://10.0.0.2:7000/play/ep4",
    addonId: "com.stremlist.addon",
    addonUrl: "https://stremlist.example/manifest.json",
    addonName: "StremList (115 / PikPak)",
    name: "[PikPak ⚡ ] StremList 1080p",
    title:
      "Torrentio 1080p\n[ToonsHub] Fool Night S01 1080p NF WEB-DL [BATCH]\nFool.Night.S01E04.1080p.NF.WEB-DL-ToonsHub.mkv",
    parsedTitle: "Fool Night",
    resolution: "1080p",
    releaseGroupNormalized: "TOONSHUB",
    source: "WEB-DL",
    cached: {},
    tier: "1080p",
    size: 1_060_000_000,
  };
  const fuzzyHostSource = {
    title: "Fool Night S01E04 1080p WEB-DL HOSTGROUP",
    resolution: "1080p",
    sizeBytes: 1_100_000_000,
  };

  const wtKeepSameSource = useAutoCandidates({
    filteredPicker: {
      all: [hdhubHostFuzzyMatch, penguHostFuzzyMatch, pikpakToonshubEp4],
      allRaw: [hdhubHostFuzzyMatch, penguHostFuzzyMatch, pikpakToonshubEp4],
      primary: hdhubHostFuzzyMatch,
    },
    previousPlayback: null,
    sourceEntry: toonshubEntry,
    allowUncachedSourceMatch: true,
    canAttemptUncached: (s: any) => Boolean(s.url),
    isCached: (s: any) => isExplicitlyCached(s) || Boolean(s.url && !s.infoHash),
    addons: [],
    hasStrongAddon: false,
    isTorrentioStream: () => false,
    preferredLangs: [],
    hostSource: fuzzyHostSource,
    preferPacks: false,
  });
  assert.equal(wtKeepSameSource[0], pikpakToonshubEp4);

  // Watch Together fallback (no sourceEntry) with fuzzy hostSource:
  // explicitly cached [PikPak ⚡] stream ranks ahead of plain HTTP direct links that match hostSource better.
  const wtFallbackCachedFirst = useAutoCandidates({
    filteredPicker: {
      all: [hdhubHostFuzzyMatch, penguHostFuzzyMatch, pikpakToonshubEp4],
      allRaw: [hdhubHostFuzzyMatch, penguHostFuzzyMatch, pikpakToonshubEp4],
      primary: hdhubHostFuzzyMatch,
    },
    previousPlayback: null,
    sourceEntry: null,
    isCached: (s: any) => isExplicitlyCached(s) || Boolean(s.url && !s.infoHash),
    addons: [],
    hasStrongAddon: false,
    isTorrentioStream: () => false,
    preferredLangs: [],
    hostSource: fuzzyHostSource,
  });
  assert.equal(wtFallbackCachedFirst[0], pikpakToonshubEp4);

  // Watch Together fallback with exact infoHash hostSource match (>= MATCH_SAME_FILE):
  // exact cached host infoHash stream still ranks #0 ahead of other explicitly cached streams.
  const exactHostHashStream: any = {
    infoHash: "deadbeef12345678",
    addonId: "torrentio",
    name: "[RD+] Torrentio 1080p",
    title: "Fool.Night.S01E04.1080p.mkv",
    parsedTitle: "Fool Night",
    resolution: "1080p",
    cached: { rd: true },
    tier: "1080p",
  };
  const wtExactHostMatch = useAutoCandidates({
    filteredPicker: {
      all: [pikpakToonshubEp4, exactHostHashStream],
      allRaw: [pikpakToonshubEp4, exactHostHashStream],
      primary: pikpakToonshubEp4,
    },
    previousPlayback: null,
    sourceEntry: null,
    isCached: (s: any) => isExplicitlyCached(s) || Boolean(s.cached?.rd),
    addons: [],
    hasStrongAddon: false,
    isTorrentioStream: () => false,
    preferredLangs: [],
    hostSource: { infoHash: "deadbeef12345678", resolution: "1080p" },
  });
  assert.equal(wtExactHostMatch[0], exactHostHashStream);
});

test("PlayPicker autoActive and useRoomInvite respect roomGuestPick and guestAutoSourceReady", async () => {
  const { readFileSync } = await import("node:fs");
  const ts = (await import("typescript")).default;

  // 1. Verify PlayPicker autoActive expression allows guestAutoSourceReady (seasonLock or keepSourceNextEpisode) when roomGuestPick is true
  const pickerSource = readFileSync(
    new URL("../src/views/play-picker.tsx", import.meta.url),
    "utf8",
  );
  assert.match(pickerSource, /const guestSeasonLockReady = seasonLock && seasonLockEntry != null;/);
  assert.match(
    pickerSource,
    /const guestKeepSourceReady =\s*settings\.keepSourceNextEpisode &&\s*\(meta\.type === "series" \|\| meta\.type === "anime" \|\| isAnimeMetaId\) &&\s*lastSeriesSource != null;/,
  );
  assert.match(
    pickerSource,
    /const guestAutoSourceReady = guestSeasonLockReady \|\| guestKeepSourceReady;/,
  );
  assert.match(
    pickerSource,
    /\(wasInvitedTo\(inviteKey\) && \(!roomGuestPick \|\| guestAutoSourceReady\)\)/,
  );
  assert.match(pickerSource, /\(!roomGuestPick \|\| guestAutoSourceReady\);/);
  assert.match(pickerSource, /\(Boolean\(roomGuestPick\) && guestAutoSourceReady\)/);

  // 2. Verify TogetherInviteToast and Big Picture parity for guestPick + keepSourceNextEpisode
  const inviteToastSource = readFileSync(
    new URL("../src/components/together-invite-toast.tsx", import.meta.url),
    "utf8",
  );
  assert.match(
    inviteToastSource,
    /\(settings\.seasonSourceLock \|\| settings\.keepSourceNextEpisode\)/,
  );

  const bpPlaySource = readFileSync(
    new URL("../src/views/big-picture/use-bp-stream-play.ts", import.meta.url),
    "utf8",
  );
  assert.match(bpPlaySource, /useRoomInvite\(\{[\s\S]*?roomGuestPick,/);
  assert.match(
    bpPlaySource,
    /const guestAutoSourceReady = guestSeasonLockReady \|\| guestKeepSourceReady;/,
  );
  assert.match(bpPlaySource, /\(!roomGuestPick \|\| guestAutoSourceReady\);/);

  // 2. Verify useRoomInvite suppresses hostSourceForMedia and expectHostSource when roomGuestPick is true
  const roomInviteSource = readFileSync(
    new URL("../src/views/play-picker/use-room-invite.ts", import.meta.url),
    "utf8",
  );
  const code = ts.transpileModule(roomInviteSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const modExports: any = {};
  new Function("require", "exports", code)((name: string) => {
    if (name === "react") {
      return {
        useRef: (init: any) => ({ current: init }),
        useEffect: () => {},
      };
    }
    if (name.includes("room-derive")) {
      return { hostSourceMatchesMedia: () => true };
    }
    if (name.includes("build-invite")) {
      return { buildPlayInvite: () => ({}) };
    }
    return {};
  }, modExports);

  const { useRoomInvite } = modExports;
  const resGuestPick = useRoomInvite({
    meta: { id: "tt123", type: "series", name: "Show" },
    episode: { season: 1, episode: 2 },
    inSession: true,
    roomSnapshot: { hostClientId: "host-id" },
    clientId: "guest-id",
    hostSource: { descriptor: { infoHash: "host-hash" } },
    lastInviteProto: 2,
    roomGuestPick: true,
    roomGuestControl: false,
    wasInvitedTo: () => true,
    claimHost: () => {},
    sendInvite: () => {},
  });

  assert.equal(
    resGuestPick.hostSourceForMedia,
    null,
    "hostSourceForMedia must be null when roomGuestPick is true",
  );
  assert.equal(
    resGuestPick.expectHostSource,
    false,
    "expectHostSource must be false when roomGuestPick is true",
  );
});

test("same-source dynamic range priority disambiguates playWEB 4K SDR vs DV vs HDR10", () => {
  const prevSdrEntry = {
    addonId: "stremthru",
    addonUrl: "https://stremthru.example/1",
    resolution: "4K",
    hdrFormat: null,
    releaseGroup: "PLAYWEB",
    source: "WEB-DL",
    savedAt: Date.now(),
  };

  const ep3Dv = {
    id: "dv",
    addonId: "stremthru",
    addonUrl: "https://stremthru.example/1",
    resolution: "4K",
    hdrFormat: "DV" as const,
    releaseGroupNormalized: "PLAYWEB",
    source: "WEB-DL",
    score: 95,
    cached: true,
  };
  const ep3Hdr10 = {
    id: "hdr10",
    addonId: "stremthru",
    addonUrl: "https://stremthru.example/1",
    resolution: "4K",
    hdrFormat: "HDR10" as const,
    releaseGroupNormalized: "PLAYWEB",
    source: "WEB-DL",
    score: 90,
    cached: true,
  };
  const ep3Sdr = {
    id: "sdr",
    addonId: "stremthru",
    addonUrl: "https://stremthru.example/1",
    resolution: "4K",
    hdrFormat: null,
    releaseGroupNormalized: "PLAYWEB",
    source: "WEB-DL",
    score: 85,
    cached: true,
  };
  const streams = [ep3Dv, ep3Hdr10, ep3Sdr];

  // 1. User priority SDR > HDR > DV picks SDR even though DV has highest Harbor score
  const sdrPriority = selectSameSourceMatches(streams, prevSdrEntry, {
    isCached: (s) => s.cached,
    policy: { dynamicRangePriority: ["sdr", "hdr", "dv"], matchPreviousDynamicRange: false },
  });
  assert.equal(sdrPriority.best?.id, "sdr");

  // 2. Without SDR, priority SDR > HDR > DV picks HDR10 (3rd stream) over DV (2nd stream)
  const noSdrFallback = selectSameSourceMatches([ep3Dv, ep3Hdr10], prevSdrEntry, {
    isCached: (s) => s.cached,
    policy: { dynamicRangePriority: ["sdr", "hdr", "dv"], matchPreviousDynamicRange: false },
  });
  assert.equal(noSdrFallback.best?.id, "hdr10");

  // 3. matchPreviousDynamicRange=true overrides ["dv", "hdr", "sdr"] when SDR is present,
  //    and falls back to DV when SDR is missing
  const matchPrevOnWithSdr = selectSameSourceMatches(streams, prevSdrEntry, {
    isCached: (s) => s.cached,
    policy: { dynamicRangePriority: ["dv", "hdr", "sdr"], matchPreviousDynamicRange: true },
  });
  assert.equal(matchPrevOnWithSdr.best?.id, "sdr");

  const matchPrevOnWithoutSdr = selectSameSourceMatches([ep3Dv, ep3Hdr10], prevSdrEntry, {
    isCached: (s) => s.cached,
    policy: { dynamicRangePriority: ["dv", "hdr", "sdr"], matchPreviousDynamicRange: true },
  });
  assert.equal(matchPrevOnWithoutSdr.best?.id, "dv");

  // 4. matchPreviousDynamicRange=false strictly follows ["dv", "hdr", "sdr"]
  const matchPrevOff = selectSameSourceMatches(streams, prevSdrEntry, {
    isCached: (s) => s.cached,
    policy: { dynamicRangePriority: ["dv", "hdr", "sdr"], matchPreviousDynamicRange: false },
  });
  assert.equal(matchPrevOff.best?.id, "dv");

  // 5. Hybrid DV+HDR10 is bucketed as DV, and ranks ahead of pure DV when HDR ranks above DV
  assert.equal(dynamicRangeOf("DV+HDR10"), "dv");
  assert.equal(dynamicRangeOf("HDR10"), "hdr");
  assert.equal(dynamicRangeOf(null), "sdr");
  const ep3Hybrid = { ...ep3Dv, id: "dv-hdr10", hdrFormat: "DV+HDR10" as const, score: 92 };
  const hybridPref = selectSameSourceMatches([ep3Dv, ep3Hybrid], prevSdrEntry, {
    isCached: (s) => s.cached,
    policy: { dynamicRangePriority: ["hdr", "dv", "sdr"], matchPreviousDynamicRange: false },
  });
  assert.equal(hybridPref.best?.id, "dv-hdr10");

  // 6. Legacy PlaybackEntry without hdrFormat (undefined) must not pretend to be SDR
  const legacyEntry = { ...prevSdrEntry, hdrFormat: undefined };
  const legacySelection = selectSameSourceMatches(streams, legacyEntry, {
    isCached: (s) => s.cached,
    policy: { dynamicRangePriority: ["dv", "hdr", "sdr"], matchPreviousDynamicRange: true },
  });
  assert.equal(legacySelection.best?.id, "dv");
});

test("selectSameSourceMatches prevents uncached shadowing, prefers exact infoHash packs, and handles cross-addon affinity", () => {
  const entry = buildPlaybackEntry({
    stream: {
      infoHash: "pack-hash-1",
      addonId: "comet",
      addonUrl: "https://comet.example/rd",
      resolution: "4K",
      hdrFormat: null,
      releaseGroupNormalized: "PLAYWEB",
      source: "WEB-DL",
      behaviorHints: { bingeGroup: "comet|rd|pack" },
      cached: { rd: true },
    },
    resolvedUrl: "https://debrid.example/ep1",
    title: "Blade Runner 2099",
  });
  assert.equal(entry.hdrFormat, null);
  assert.equal(entry.addonUrl, "https://comet.example/rd");

  // Uncached higher-ranked stream before a cached match must never shadow the cached match
  const uncachedDv = {
    id: "uncached-dv",
    infoHash: "ep-hash-dv",
    addonId: "comet",
    addonUrl: "https://comet.example/rd",
    resolution: "4K",
    hdrFormat: "DV" as const,
    releaseGroupNormalized: "PLAYWEB",
    source: "WEB-DL",
    score: 100,
    cached: false,
  };
  const cachedSdrOtherAddon = {
    id: "cached-sdr-other-addon",
    infoHash: "ep-hash-sdr",
    addonId: "torrentio",
    addonUrl: "https://torrentio.example/rd",
    resolution: "4K",
    hdrFormat: null,
    releaseGroupNormalized: "PLAYWEB",
    source: "WEBRip",
    score: 70,
    cached: true,
  };
  const cachedPack = {
    id: "cached-pack",
    infoHash: "pack-hash-1",
    addonId: "comet",
    addonUrl: "https://comet.example/rd",
    resolution: "4K",
    hdrFormat: "DV" as const,
    releaseGroupNormalized: "PLAYWEB",
    source: "WEB-DL",
    score: 80,
    cached: true,
  };

  // Cached match on another addon beats uncached match on original addon
  const crossAddonCached = selectSameSourceMatches([uncachedDv, cachedSdrOtherAddon], entry, {
    isCached: (s) => s.cached,
    policy: { dynamicRangePriority: ["dv", "hdr", "sdr"], matchPreviousDynamicRange: false },
  });
  assert.equal(crossAddonCached.best?.id, "cached-sdr-other-addon");
  assert.equal(crossAddonCached.bestCached?.id, "cached-sdr-other-addon");
  assert.equal(crossAddonCached.bestUncached?.id, "uncached-dv");

  // Exact season-pack infoHash beats lineage dynamic-range preference
  const exactPackWins = selectSameSourceMatches([cachedSdrOtherAddon, cachedPack], entry, {
    isCached: (s) => s.cached,
    policy: { dynamicRangePriority: ["sdr", "hdr", "dv"], matchPreviousDynamicRange: true },
  });
  assert.equal(exactPackWins.best?.id, "cached-pack");
  assert.equal(exactPackWins.matchKind, "exact");

  // Normalize dynamic range priority handles malformed/partial values
  assert.deepEqual(normalizeDynamicRangePriority(["sdr", "bogus", "sdr"]), ["sdr", "dv", "hdr"]);
  assert.deepEqual(
    dynamicRangeRank("HDR10", null, {
      dynamicRangePriority: ["sdr", "hdr", "dv"],
      matchPreviousDynamicRange: true,
    }),
    [2, 0],
  );
});

test("audit regressions: DV+HDR10 vs DV exact sub-format match, uncached auto-attempt transport guard, and PlayPicker/BP parity", async () => {
  const { readFileSync } = await import("node:fs");
  const ts = (await import("typescript")).default;

  // I15: matchPreviousDynamicRange=true prefers exact DV+HDR10 over pure DV (and pure DV over DV+HDR10)
  const prevHybrid = {
    addonId: "stremthru",
    resolution: "4K",
    hdrFormat: "DV+HDR10" as const,
    releaseGroup: "PLAYWEB",
    source: "WEB-DL",
    savedAt: Date.now(),
  };
  const dvPure = {
    id: "dv-pure",
    addonId: "stremthru",
    resolution: "4K",
    hdrFormat: "DV" as const,
    releaseGroupNormalized: "PLAYWEB",
    source: "WEB-DL",
    score: 100,
    cached: true,
  };
  const dvHybrid = {
    ...dvPure,
    id: "dv-hybrid",
    hdrFormat: "DV+HDR10" as const,
    score: 80,
  };
  const hybridSel = selectSameSourceMatches([dvPure, dvHybrid], prevHybrid, {
    isCached: (s) => s.cached,
    policy: { dynamicRangePriority: ["dv", "hdr", "sdr"], matchPreviousDynamicRange: true },
  });
  assert.equal(hybridSel.best?.id, "dv-hybrid");

  const prevPure = { ...prevHybrid, hdrFormat: "DV" as const };
  const pureSel = selectSameSourceMatches([dvHybrid, dvPure], prevPure, {
    isCached: (s) => s.cached,
    policy: { dynamicRangePriority: ["hdr", "dv", "sdr"], matchPreviousDynamicRange: true },
  });
  assert.equal(pureSel.best?.id, "dv-pure");

  // C5: canAutoAttemptUncachedStream rejects externalUrl/ytId and uncached-marker debrid streams
  const pickerUtilsSrc = readFileSync(
    new URL("../src/views/play-picker/picker-utils.ts", import.meta.url),
    "utf8",
  );
  const code = ts.transpileModule(pickerUtilsSrc, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const mod = { exports: {} as any };
  new Function("require", "module", "exports", code)(
    (id: string) => {
      if (id === "@/lib/streams/cached") {
        return {
          hasCachedMarker: () => false,
          hasUncachedMarker: (s: any) => s.uncached === true,
          hasDebridMarker: () => false,
          isCached: () => false,
          isExplicitlyUncached: () => false,
          isPromoCard: () => false,
        };
      }
      if (id === "@/lib/torrent/stremio-stream") {
        return { engineP2pEligible: (s: any) => Boolean(s.infoHash) };
      }
      return {};
    },
    mod,
    mod.exports,
  );
  const { canAutoAttemptUncachedStream } = mod.exports;
  assert.equal(
    canAutoAttemptUncachedStream(
      { externalUrl: "https://ext" },
      { hasDebrids: true, p2pAutoConsent: false },
    ),
    false,
  );
  assert.equal(
    canAutoAttemptUncachedStream(
      { infoHash: "abc", uncached: true },
      { hasDebrids: true, p2pAutoConsent: false },
    ),
    false,
  );
  assert.equal(
    canAutoAttemptUncachedStream(
      { infoHash: "abc", uncached: false },
      { hasDebrids: true, p2pAutoConsent: false },
    ),
    true,
  );
  assert.equal(
    canAutoAttemptUncachedStream(
      { url: "https://cdn/ep2.mkv" },
      { hasDebrids: false, p2pAutoConsent: false },
    ),
    true,
  );

  // C6 / C7: Verify useStreamSwitcher uses srcRef and PlayPicker/BP pass matching preferredSource args
  const switcherSrc = readFileSync(
    new URL("../src/views/player/hooks/use-stream-switcher.ts", import.meta.url),
    "utf8",
  );
  assert.match(switcherSrc, /const srcRef = useRef\(src\);\s*srcRef\.current = src;/);
  assert.match(switcherSrc, /const curSrc = srcRef\.current;/);

  const pickerSrc = readFileSync(new URL("../src/views/play-picker.tsx", import.meta.url), "utf8");
  assert.match(pickerSrc, /preferredSourceStream:\s*sameSourceSelection\.best/);

  const bpPlaySrc = readFileSync(
    new URL("../src/views/big-picture/use-bp-stream-play.ts", import.meta.url),
    "utf8",
  );
  assert.match(
    bpPlaySrc,
    /const previousMatch = s\.previousPlayback \? s\.rememberedStream : null;/,
  );
  assert.match(bpPlaySrc, /previousMatch != null \|\|/);
});

test("clearMatchingPlayback clears failed multi-ID direct-link candidates without erasing previous episode history", async () => {
  localStorage.clear();

  const pikpakEntry = buildPlaybackEntry({
    stream: {
      addonId: "com.stremlist.addon",
      addonUrl: "https://stremlist.example/manifest.json",
      parsedTitle: "Fool Night",
      resolution: "1080p",
      releaseGroupNormalized: "TOONSHUB",
      source: "WEB-DL",
    },
    resolvedUrl: "http://10.0.0.2:7000/play/ep3",
    title: "Fool Night",
  });
  savePlayback("kitsu:50792", pikpakEntry, 1, 3);
  savePlayback("tt43613803", pikpakEntry, 1, 3);

  // Ensure E4 receives a strictly newer Date.now() timestamp than E3.
  await new Promise((resolve) => setTimeout(resolve, 5));

  // Failed E4 direct-link candidate (no infoHash or bingeGroup) written before mpv failed.
  const failedDirectEntry = buildPlaybackEntry({
    stream: {
      addonId: "hdhub",
      addonUrl: "https://hdhub.example/manifest.json",
      parsedTitle: "Fool Night",
      resolution: "1080p",
      source: "WEB-DL",
    },
    resolvedUrl: "https://r2.example/failed-ep4.mkv",
    title: "Fool Night",
  });
  savePlayback("kitsu:50792", failedDirectEntry, 1, 4);
  savePlayback("tt43613803", failedDirectEntry, 1, 4);

  assert.equal(
    readLastSeriesPlayback("kitsu:50792", { altIds: ["tt43613803"], title: "Fool Night" })?.addonId,
    "hdhub",
    "Failed E4 entry should have shadowed E3 before cleanup",
  );

  // Simulate auto-retry cleanup with URL-only candidate (plus streamRef fields if present)
  clearMatchingPlayback(
    ["kitsu:50792", "tt43613803"],
    { url: "https://r2.example/failed-ep4.mkv" },
    1,
    4,
  );

  assert.equal(readPlayback("kitsu:50792", 1, 4), null);
  assert.equal(readPlayback("tt43613803", 1, 4), null);
  assert.equal(
    readLastSeriesPlayback("kitsu:50792", { altIds: ["tt43613803"], title: "Fool Night" })?.addonId,
    "com.stremlist.addon",
    "Clearing failed E4 candidate must restore E3 PikPak StremList as last series playback",
  );
});

test("mpv loadfile fallback resets suppressEndFileUntil before recreating mpv session", async () => {
  const { readFileSync } = await import("node:fs");
  const mpvSource = readFileSync(new URL("../src/lib/player/mpv.ts", import.meta.url), "utf8");
  assert.match(
    mpvSource,
    /loadfile reload failed, falling back to recreate[\s\S]*?suppressEndFileUntil = 0;/,
  );
  assert.match(
    mpvSource,
    /suppressEndFileUntil = 0;\s*retainedMpv = null;\s*await invoke\("mpv_start"/,
  );
});
