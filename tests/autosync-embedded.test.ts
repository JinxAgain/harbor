// @ts-expect-error Node test types are intentionally outside the browser-only tsconfig.
import assert from "node:assert/strict";
// @ts-expect-error Node test types are intentionally outside the browser-only tsconfig.
import { readFileSync } from "node:fs";
// @ts-expect-error Node test types are intentionally outside the browser-only tsconfig.
import test from "node:test";
import { parseStoredSettings } from "../src/lib/settings/load.ts";
import { hasSensitiveRequestHeaders } from "../src/lib/fetch-fallback-policy.ts";
import { takePreparedSubtitle } from "../src/lib/subtitles/prepared-registry.ts";
import {
  collectSameLanguageCandidates,
  formatAutoSyncSyncedLabel,
  formatSyncShift,
  resolveAutoSyncScope,
  trackAutoSyncKey,
} from "../src/lib/subtitles/autosync/embedded-sync.ts";
import {
  buildRestoreMetadata,
  commitSyncedSubtitleTrack,
  EMPTY_APPLIED_STATE,
  matchesCommittedSyncedTrack,
  resolveAutoSyncRunTarget,
  restoreRevertedSubtitleTrack,
  shouldResetAutoSyncOnTrackChange,
  summarizeDualAutoSyncNotice,
  type AppliedAutoSyncState,
  type SlotAutoSyncSnapshot,
} from "../src/views/player/hooks/use-auto-sync.helpers.ts";
import {
  adoptSecondarySubTrackId,
  getSecondarySubSelectionOrigin,
  resetSecondarySub,
  setSecondarySub,
} from "../src/lib/player/secondary-sub.ts";
import type { TrackInfo } from "../src/lib/player/bridge.ts";

test("resolveAutoSyncScope matches Nuvio candidate scope policy", () => {
  assert.equal(resolveAutoSyncScope("manual", "automatic"), "selected_only");
  assert.equal(resolveAutoSyncScope("manual", "restore"), "selected_only");
  assert.equal(resolveAutoSyncScope("manual", "manual"), "selected_only");
  assert.equal(resolveAutoSyncScope("automatic", "automatic"), "startup_search");
  assert.equal(resolveAutoSyncScope("automatic", "restore"), "selected_then_search");
  assert.equal(resolveAutoSyncScope("automatic", "manual"), "selected_only");
});

test("trackAutoSyncKey distinguishes same-language external tracks by source URL", () => {
  const first = trackAutoSyncKey({
    id: "ext-1",
    url: "https://subs.example/en-1.srt",
    originalUrl: "https://subs.example/en-1.srt",
  });
  const second = trackAutoSyncKey({
    id: "ext-2",
    url: "https://subs.example/en-2.srt",
    originalUrl: "https://subs.example/en-2.srt",
  });
  assert.notEqual(first, second);
  assert.equal(
    trackAutoSyncKey({
      id: "3",
      url: undefined,
      originalUrl: undefined,
      externalFilename: undefined,
    }),
    "id:3",
  );
});

test("collectSameLanguageCandidates filters by normalized language, deduplicates, and honors limit", () => {
  const selected = {
    lang: "eng",
    url: "https://subs.example/selected.srt",
    originalUrl: "https://subs.example/selected.srt",
  };
  const tracks = [
    {
      id: "1",
      label: "Embedded",
      lang: "en",
      kind: "subtitle" as const,
      selected: false,
      external: false,
      url: "https://media.example/embedded.mkv",
    },
    {
      id: "2",
      label: "Selected",
      lang: "en",
      kind: "subtitle" as const,
      selected: true,
      external: true,
      url: "https://subs.example/selected.srt",
      originalUrl: "https://subs.example/selected.srt",
    },
    {
      id: "3",
      label: "Alt EN",
      lang: "English",
      kind: "subtitle" as const,
      selected: false,
      external: true,
      url: "https://subs.example/alt-en.srt",
      originalUrl: "https://subs.example/alt-en.srt",
      format: "srt",
    },
    {
      id: "4",
      label: "French",
      lang: "fr",
      kind: "subtitle" as const,
      selected: false,
      external: true,
      url: "https://subs.example/alt-fr.srt",
    },
  ];
  const available = [
    {
      id: "r1",
      url: "https://subs.example/alt-en.srt",
      lang: "en",
      source: "opensubtitles",
    },
    {
      id: "r2",
      url: "https://subs.example/res-en-2.srt",
      lang: "eng",
      source: "subdl",
    },
    {
      id: "r3",
      url: "https://subs.example/res-es.srt",
      lang: "es",
      source: "subdl",
    },
    {
      id: "r4",
      url: "https://subs.example/res-en-3.srt",
      lang: "en",
      source: "subsource",
    },
  ];

  const cands = collectSameLanguageCandidates(selected, available, tracks, 2);
  assert.deepEqual(
    cands.map((c) => c.url),
    ["https://subs.example/alt-en.srt", "https://subs.example/res-en-2.srt"],
  );
});

test("formatSyncShift formats sub-50ms, sub-second, and second shifts cleanly", () => {
  assert.equal(formatSyncShift(0), "0s");
  assert.equal(formatSyncShift(24), "0s");
  assert.equal(formatSyncShift(250), "+250ms");
  assert.equal(formatSyncShift(-480), "-480ms");
  assert.equal(formatSyncShift(-1460), "-1.5s");
  assert.equal(formatSyncShift(12400), "+12s");
});

test("settings sanitize autoSyncMode and autoSyncToleranceMs with defaults", () => {
  const defaults = parseStoredSettings(null);
  assert.equal(defaults.subtitleAutoSync, false);
  assert.equal(defaults.autoSyncMode, "thorough");
  assert.equal(defaults.autoSyncToleranceMs, 0);

  const custom = parseStoredSettings(
    JSON.stringify({
      subtitleAutoSync: true,
      autoSyncMode: "quick",
      autoSyncToleranceMs: 300,
    }),
  );
  assert.equal(custom.subtitleAutoSync, true);
  assert.equal(custom.autoSyncMode, "quick");
  assert.equal(custom.autoSyncToleranceMs, 300);

  const invalid = parseStoredSettings(
    JSON.stringify({
      autoSyncMode: "ultra",
      autoSyncToleranceMs: 250,
    }),
  );
  assert.equal(invalid.autoSyncMode, "thorough");
  assert.equal(invalid.autoSyncToleranceMs, 0);
});

test("collectSameLanguageCandidates rejects unknown-language candidates when target language is known", () => {
  const selected = {
    lang: "en",
    url: "https://subs.example/selected.srt",
    originalUrl: "https://subs.example/selected.srt",
  };
  const tracks: TrackInfo[] = [
    {
      id: "t-unknown",
      label: "Unknown external",
      lang: undefined,
      kind: "subtitle",
      selected: false,
      external: true,
      url: "https://subs.example/unknown-track.srt",
    },
  ];
  const available = [
    {
      id: "r-unknown",
      url: "https://subs.example/unknown-res.srt",
      lang: "",
      source: "opensubtitles",
    },
    {
      id: "r-en",
      url: "https://subs.example/known-en.srt",
      lang: "eng",
      source: "opensubtitles",
    },
  ];

  const cands = collectSameLanguageCandidates(selected, available, tracks);
  assert.deepEqual(
    cands.map((c) => c.url),
    ["https://subs.example/known-en.srt"],
  );
});

test("shouldResetAutoSyncOnTrackChange protects in-flight commits and clears stale synced revert state", () => {
  const mediaKey = "m1";
  const scope = { mediaKey, trackId: "t1" };
  const appliedSyncedA: AppliedAutoSyncState = {
    ...EMPTY_APPLIED_STATE,
    originalTrackId: "t1",
    originalTrackKey: "https://subs.example/a.srt",
    committedTrackId: "t1-synced",
    committedTrackKey: "https://subs.example/a-synced.srt",
    scope,
    changed: true,
  };

  // mpv transient selected === null while committing replacement
  assert.equal(
    shouldResetAutoSyncOnTrackChange({
      mediaKey,
      selected: null,
      selectedSynced: false,
      committingScope: scope,
      statusScope: scope,
      applied: EMPTY_APPLIED_STATE,
    }),
    false,
  );

  // HTML5 synchronous selectedSynced === true while committing replacement
  const syncedTrackA: TrackInfo = {
    id: "t1-synced",
    label: "A",
    kind: "subtitle",
    selected: true,
    external: true,
    autoSynced: true,
    url: "https://subs.example/a-synced.srt",
  };
  assert.equal(
    shouldResetAutoSyncOnTrackChange({
      mediaKey,
      selected: syncedTrackA,
      selectedSynced: true,
      committingScope: scope,
      statusScope: scope,
      applied: appliedSyncedA,
    }),
    false,
  );

  // Switching from synced track A to a different synced track B must clear A's stale revert state
  const syncedTrackB: TrackInfo = {
    id: "t2-synced",
    label: "B",
    kind: "subtitle",
    selected: true,
    external: true,
    autoSynced: true,
    url: "https://subs.example/b-synced.srt",
  };
  assert.equal(
    shouldResetAutoSyncOnTrackChange({
      mediaKey,
      selected: syncedTrackB,
      selectedSynced: true,
      committingScope: null,
      statusScope: null,
      applied: appliedSyncedA,
    }),
    true,
  );
});

test("commitSyncedSubtitleTrack and restoreRevertedSubtitleTrack handle mpv and HTML5 lifecycles", async () => {
  // 1. mpv simulation: addSubtitle emits transient selected=null mid-replace, then resolves.
  const mpvOriginal: TrackInfo = {
    id: "ext-0",
    label: "English",
    lang: "en",
    kind: "subtitle",
    selected: true,
    external: true,
    url: "https://subs.example/orig.srt",
    originalUrl: "https://subs.example/orig.srt",
  };
  let mpvTracks: TrackInfo[] = [mpvOriginal];
  let mpvDelay = 1.25;
  let mpvAdds = 0;

  const mpvCommit = await commitSyncedSubtitleTrack({
    bridge: {
      async addSubtitle(url, lang, title, select, metadata) {
        mpvAdds += 1;
        // Simulate mpv_sub_remove clearing selected before mpv_sub_add
        mpvTracks = [];
        const nextTrack: TrackInfo = {
          id: "ext-1",
          label: title ?? "Synced",
          lang,
          kind: "subtitle",
          selected: Boolean(select),
          external: true,
          url,
          externalFilename: url,
          originalUrl: metadata?.originalUrl,
          autoSynced: metadata?.autoSynced,
          prepared: metadata?.prepared,
        };
        mpvTracks = [nextTrack];
        return true;
      },
      setSubDelay(sec) {
        mpvDelay = sec;
      },
    },
    engine: "mpv",
    chosenUrl: "https://subs.example/orig.srt",
    retimedPath: "C:/temp/autosync_123.srt",
    retimedText: "1\n00:00:02,000 --> 00:00:04,000\nRetimed\n",
    format: "srt",
    lang: "en",
    title: "English",
    baseMetadata: buildRestoreMetadata(mpvOriginal),
    replaceExisting: true,
    replaceTrackId: "ext-0",
    commitOrigin: "automatic",
    getCurrentTracks: () => mpvTracks,
    isStillCurrent: () => true,
  });

  assert.equal(mpvAdds, 1);
  assert.equal(mpvCommit.ok, true);
  assert.equal(mpvCommit.committedTrackId, "ext-1");
  assert.equal(mpvDelay, 0);
  const preparedMpv = takePreparedSubtitle("C:/temp/autosync_123.srt");
  assert.equal(preparedMpv?.text.includes("Retimed"), true);

  // 2. HTML5 simulation with revoked blob + revert from local originalBackupText (zero network).
  const htmlOriginal: TrackInfo = {
    id: "html-0",
    label: "English",
    lang: "en",
    kind: "subtitle",
    selected: true,
    external: true,
    url: "blob:https://harbor.local/revoked-original-blob",
    originalUrl: "https://subs.example/orig.srt",
  };
  let htmlTracks: TrackInfo[] = [htmlOriginal];
  let htmlDelay = -0.8;
  const restoredUrls: string[] = [];

  const htmlBridge = {
    async addSubtitle(
      url: string,
      lang?: string,
      title?: string,
      select?: boolean,
      metadata?: Record<string, unknown>,
    ) {
      restoredUrls.push(url);
      htmlTracks = [
        {
          id: "html-next",
          label: title ?? "Sub",
          lang,
          kind: "subtitle",
          selected: Boolean(select),
          external: true,
          url,
          originalUrl: metadata?.originalUrl as string | undefined,
          autoSynced: metadata?.autoSynced as boolean | undefined,
        },
      ];
      return true;
    },
    setSubtitleTrack() {},
    setSubDelay(sec: number) {
      htmlDelay = sec;
    },
  };

  const htmlCommit = await commitSyncedSubtitleTrack({
    bridge: htmlBridge,
    engine: "html5",
    chosenUrl: "https://subs.example/orig.srt",
    retimedPath: null,
    retimedText: "1\n00:00:02,000 --> 00:00:04,000\nSynced\n",
    format: "srt",
    lang: "en",
    title: "English",
    baseMetadata: buildRestoreMetadata(htmlOriginal),
    replaceExisting: true,
    replaceTrackId: "html-0",
    commitOrigin: "automatic",
    getCurrentTracks: () => htmlTracks,
    isStillCurrent: () => true,
  });

  assert.equal(htmlCommit.ok, true);
  assert.equal(htmlDelay, 0);
  assert.equal(restoredUrls[0]?.startsWith("blob:"), true);
  takePreparedSubtitle(restoredUrls[0])?.cleanup();

  const reverted = await restoreRevertedSubtitleTrack({
    bridge: htmlBridge,
    applied: {
      originalTrack: htmlOriginal,
      replacedSelected: true,
      originalTrackId: htmlOriginal.id,
      originalTrackKey: "https://subs.example/orig.srt",
      committedTrackId: htmlCommit.committedTrackId,
      committedTrackKey: htmlCommit.committedTrackKey,
      originalBackupPath: null,
      originalBackupText: "1\n00:00:01,000 --> 00:00:03,000\nOriginal\n",
      originalBackupFormat: "srt",
      subDelayBefore: -0.8,
      scope: { mediaKey: "m1", trackId: "html-0" },
      changed: true,
    },
    currentSelected: htmlTracks[0],
    engine: "html5",
    commitOrigin: "automatic",
  });

  assert.equal(reverted, true);
  assert.equal(htmlDelay, -0.8);
  assert.equal(restoredUrls[1]?.startsWith("blob:"), true);
  assert.notEqual(restoredUrls[1], htmlOriginal.url);
  assert.equal(htmlTracks[0]?.autoSynced, false);
  takePreparedSubtitle(restoredUrls[1])?.cleanup();
});

test("HTML5 deferred snapshot commit pre-seeds committedTrackKey so matchesCommittedSyncedTrack holds", async () => {
  const preCommitTrack: TrackInfo = {
    id: "html-0",
    label: "English",
    lang: "en",
    kind: "subtitle",
    selected: true,
    external: true,
    url: "blob:https://harbor.local/pre-commit",
    originalUrl: "https://subs.example/deferred.srt",
  };
  const addedBlobs: string[] = [];
  let renderedTracks: TrackInfo[] = [preCommitTrack];
  let deferredNextTrack: TrackInfo | null = null;

  const commit = await commitSyncedSubtitleTrack({
    bridge: {
      async addSubtitle(url, lang, title, select, metadata) {
        addedBlobs.push(url);
        // Simulate HTML5 emit()->setSnap() committing only after current microtask:
        deferredNextTrack = {
          id: "html-synced-1",
          label: title ?? "Sub",
          lang,
          kind: "subtitle",
          selected: Boolean(select),
          external: true,
          url,
          originalUrl: metadata?.originalUrl,
          autoSynced: metadata?.autoSynced,
        };
        return true;
      },
      setSubDelay() {},
    },
    engine: "html5",
    chosenUrl: "https://subs.example/deferred.srt",
    retimedPath: null,
    retimedText: "1\n00:00:02,000 --> 00:00:04,000\nSynced\n",
    format: "srt",
    lang: "en",
    title: "English",
    baseMetadata: buildRestoreMetadata(preCommitTrack),
    replaceExisting: true,
    replaceTrackId: "html-0",
    commitOrigin: "automatic",
    getCurrentTracks: () => renderedTracks,
    isStillCurrent: () => true,
  });

  assert.equal(commit.ok, true);
  assert.equal(commit.committedTrackId, null);
  assert.equal(commit.committedTrackKey, "https://subs.example/deferred.srt");

  assert.ok(deferredNextTrack);
  renderedTracks = [deferredNextTrack];
  assert.equal(
    matchesCommittedSyncedTrack(
      {
        changed: true,
        committedTrackId: commit.committedTrackId,
        committedTrackKey: commit.committedTrackKey,
      },
      renderedTracks[0],
    ),
    true,
  );
  takePreparedSubtitle(addedBlobs[0])?.cleanup();
});

test("resolveAutoSyncRunTarget uses original backup and delay on Re-sync, never retimed temp files", () => {
  const originalTrack: TrackInfo = {
    id: "sub-orig",
    label: "English",
    lang: "en",
    kind: "subtitle",
    selected: false,
    external: true,
    url: "https://subs.example/show-s02e07.srt",
    originalUrl: "https://subs.example/show-s02e07.srt",
    release: "Show.S02E07.1080p.WEB-DL",
    externalFilename: "C:\\tmp\\show-s02e07.srt",
    prepared: true,
  };
  const syncedTrack: TrackInfo = {
    id: "sub-synced-1",
    label: "English",
    lang: "en",
    kind: "subtitle",
    selected: true,
    external: true,
    url: "C:\\tmp\\autosync_aaa_111.srt",
    originalUrl: "https://subs.example/show-s02e07.srt",
    externalFilename: "C:\\tmp\\autosync_aaa_111.srt",
    prepared: true,
    autoSynced: true,
  };
  const applied: AppliedAutoSyncState = {
    originalTrack,
    replacedSelected: true,
    originalTrackId: originalTrack.id,
    originalTrackKey: "https://subs.example/show-s02e07.srt",
    committedTrackId: syncedTrack.id,
    committedTrackKey: "https://subs.example/show-s02e07.srt",
    originalBackupPath: "C:\\tmp\\autosync_orig_aaa_000.srt",
    originalBackupText: "1\n00:00:01,000 --> 00:00:02,000\nOriginal\n",
    originalBackupFormat: "srt",
    subDelayBefore: 1.5,
    scope: { mediaKey: "m-s02e07", trackId: originalTrack.id },
    changed: true,
  };

  const target = resolveAutoSyncRunTarget({
    currentSelected: syncedTrack,
    applied,
    currentMediaKey: "m-s02e07",
    season: 2,
    episode: 7,
  });
  assert.ok(target);
  assert.equal(target.sourceTrack.id, "sub-orig");
  assert.equal(target.replaceTrackId, "sub-synced-1");
  assert.equal(target.preservedApplied, applied);
  assert.equal(target.selectedInput.localPath, "C:\\tmp\\autosync_orig_aaa_000.srt");
  assert.equal(target.selectedInput.inlineText, applied.originalBackupText);
  assert.equal(target.selectedInput.season, 2);
  assert.equal(target.selectedInput.episode, 7);

  // Alternative synced track (replacedSelected: false): strips autosync_* localPath, keeps originalUrl.
  const altSynced: TrackInfo = {
    ...syncedTrack,
    id: "sub-alt-synced",
    originalUrl: "https://subs.example/alt-s02e07.srt",
    externalFilename: "/tmp/autosync_alt_222.srt",
  };
  const altTarget = resolveAutoSyncRunTarget({
    currentSelected: altSynced,
    applied: {
      ...applied,
      replacedSelected: false,
      committedTrackId: altSynced.id,
      committedTrackKey: "https://subs.example/alt-s02e07.srt",
    },
    currentMediaKey: "m-s02e07",
    season: 2,
    episode: 7,
  });
  assert.ok(altTarget);
  assert.equal(altTarget.selectedInput.url, "https://subs.example/alt-s02e07.srt");
  assert.equal(altTarget.selectedInput.localPath, undefined);
});

test("collectSameLanguageCandidates forwards episode and release metadata for ZIP selection", () => {
  const selected: TrackInfo = {
    id: "t0",
    label: "English",
    lang: "en",
    kind: "subtitle",
    selected: true,
    external: true,
    url: "https://subs.example/selected.srt",
    originalUrl: "https://subs.example/selected.srt",
  };
  const cands = collectSameLanguageCandidates(
    selected,
    [
      {
        id: "r1",
        url: "https://subs.example/pack.zip",
        lang: "en",
        release: "Show.S03E09.1080p.NF.WEB-DL",
      },
    ],
    [
      {
        id: "t1",
        label: "English Alt",
        lang: "en",
        kind: "subtitle",
        selected: false,
        external: true,
        url: "https://subs.example/alt.zip",
        originalUrl: "https://subs.example/alt.zip",
        release: "Show.S03E09.BLURAY",
        externalFilename: "Show.S03E09.en.zip",
      },
    ],
    12,
    { season: 3, episode: 9 },
  );
  assert.equal(cands.length, 2);
  assert.equal(cands[0].release, "Show.S03E09.BLURAY");
  assert.equal(cands[0].filename, "Show.S03E09.en.zip");
  assert.equal(cands[0].season, 3);
  assert.equal(cands[0].episode, 9);
  assert.equal(cands[1].release, "Show.S03E09.1080p.NF.WEB-DL");
  assert.equal(cands[1].season, 3);
  assert.equal(cands[1].episode, 9);
});

test("regression contracts: deferred replacement removal, popover held reset, restore guard, desktop gate", () => {
  const mpvSrc = readFileSync(new URL("../src/lib/player/mpv.ts", import.meta.url), "utf8");
  const mpvAddBlock = mpvSrc.slice(
    mpvSrc.indexOf("async addSubtitle"),
    mpvSrc.indexOf("getSelectedTrackCues"),
  );
  assert.ok(mpvAddBlock.indexOf('"mpv_sub_add"') > 0);
  assert.ok(mpvAddBlock.indexOf('"mpv_sub_remove"') > mpvAddBlock.indexOf('"mpv_sub_add"'));

  const htmlSrc = readFileSync(
    new URL("../src/lib/player/html5/bridge.ts", import.meta.url),
    "utf8",
  );
  const htmlAddBlock = htmlSrc.slice(
    htmlSrc.indexOf("async addSubtitle"),
    htmlSrc.indexOf("getSelectedTrackCues"),
  );
  assert.ok(htmlAddBlock.indexOf("await ensureLoaded(track)") > 0);
  assert.ok(
    htmlAddBlock.indexOf("if (loaded) removeSupersededTrack()") >
      htmlAddBlock.indexOf("await ensureLoaded(track)"),
  );

  const popoverSrc = readFileSync(
    new URL("../src/components/player/autosync/autosync-popover.tsx", import.meta.url),
    "utf8",
  );
  assert.ok(
    popoverSrc.includes("if (!visible) {\n      setHeld(false);") ||
      popoverSrc.includes("if (!visible)"),
  );
  assert.ok((popoverSrc.match(/setHeld\(false\)/g) ?? []).length >= 5);

  const autoloadSrc = readFileSync(
    new URL("../src/views/player/hooks/use-track-autoload.ts", import.meta.url),
    "utf8",
  );
  assert.ok(autoloadSrc.includes("t.autoSynced === true"));
  assert.ok(autoloadSrc.includes("satisfiedKey: restoreKey"));

  const hookSrc = readFileSync(
    new URL("../src/views/player/hooks/use-auto-sync.ts", import.meta.url),
    "utf8",
  );
  assert.ok(hookSrc.includes("isDesktopTauri()"));
  assert.ok(!hookSrc.includes("isNativeTauri"));
  assert.ok(hookSrc.includes('case "container_unavailable":'));
  // Revert waits for restoreRevertedSubtitleTrack outcome and surfaces errors instead of dropping state eagerly.
  assert.ok(hookSrc.includes("Could not restore original subtitle track."));

  // HDR overlay forwards mediaKey on autosync actions, memoizes on primitives, and validates mediaKey on the bridge.
  const hdrAppSrc = readFileSync(
    new URL("../src/views/hdr-overlay-app.tsx", import.meta.url),
    "utf8",
  );
  assert.ok(hdrAppSrc.includes("mediaKey: currentMediaKey"));
  assert.ok(hdrAppSrc.includes("hasAutoSync,\n    asStatus,"));
  const hdrBridgeSrc = readFileSync(
    new URL("../src/views/player/hdr-stage-bridge.tsx", import.meta.url),
    "utf8",
  );
  const autoSyncBindSlice = hdrBridgeSrc.slice(
    hdrBridgeSrc.indexOf("await bind(HDR_STAGE_AUTOSYNC_RUN"),
  );
  assert.equal((autoSyncBindSlice.match(/isCurrentMediaRequest\(/g) ?? []).length, 5);

  // AutosyncPopover dwell timer depends on noticeKey/status primitives rather than handle object identity, and translates handle.errorMessage.
  assert.ok(popoverSrc.includes("}, [visible, held, noticeKey, handle.status]);"));
  assert.ok(
    popoverSrc
      .replace(/\s+/g, " ")
      .includes('handle.errorMessage ? tr(handle.errorMessage) : tr("Auto-sync failed")'),
  );

  // Subtitle menus gate Auto sync on desktop runtime.
  const menuHeaderSrc = readFileSync(
    new URL("../src/components/player/subtitle-menu/menu-header.tsx", import.meta.url),
    "utf8",
  );
  assert.ok(menuHeaderSrc.includes("isDesktopTauri()"));
  const bpSubSrc = readFileSync(
    new URL("../src/views/big-picture/player/bp-player-subtitles.tsx", import.meta.url),
    "utf8",
  );
  assert.ok(bpSubSrc.includes("isDesktopTauri()"));

  // Legacy opensubtitlesApiKey is removed from Settings type/defaults and stripped on load.
  const migrated = parseStoredSettings(
    JSON.stringify({ opensubtitlesApiKey: "legacy-key", subtitleAutoSync: true }),
  );
  assert.equal("opensubtitlesApiKey" in (migrated as unknown as Record<string, unknown>), false);
});

test("audit regression behaviors: restore guard, stale commit, lang/providerDerived, blob rejection, and headers", async () => {
  // 1. restoreRevertedSubtitleTrack does not touch subDelay when addSubtitle fails or revert is cancelled.
  const calls: string[] = [];
  let failAdd = true;
  let cancelled = false;
  const applied: AppliedAutoSyncState = {
    originalTrack: {
      id: "ext-orig",
      lang: "en",
      title: "Orig",
      kind: "subtitle",
      selected: false,
      external: true,
      originalUrl: "https://subs.example/orig.srt",
      url: "https://subs.example/orig.srt",
    },
    replacedSelected: true,
    originalTrackId: "ext-orig",
    originalTrackKey: "https://subs.example/orig.srt",
    committedTrackId: "ext-synced",
    committedTrackKey: "https://subs.example/orig.srt",
    originalBackupPath: null,
    originalBackupText: "1\n00:00:01,000 --> 00:00:02,000\nHi\n",
    originalBackupFormat: "srt",
    subDelayBefore: -1.5,
    scope: { mediaKey: "m1", trackId: "ext-orig" },
    changed: true,
  };
  const bridge = {
    async addSubtitle() {
      calls.push("add");
      return !failAdd;
    },
    setSubtitleTrack(id: string | null) {
      calls.push(`select:${id}`);
    },
    setSubDelay(sec: number) {
      calls.push(`delay:${sec}`);
    },
  };
  const availableTracks = [
    {
      id: "ext-synced",
      lang: "en",
      title: "Synced",
      kind: "subtitle" as const,
      selected: true,
      external: true,
      autoSynced: true,
    },
  ];
  const failedRestore = await restoreRevertedSubtitleTrack({
    bridge,
    applied,
    currentSelected: null,
    availableTracks,
    engine: "html5",
    commitOrigin: "manual",
  });
  assert.equal(failedRestore, false);
  assert.deepEqual(calls, ["add"]);

  failAdd = false;
  cancelled = true;
  calls.length = 0;
  const cancelledRestore = await restoreRevertedSubtitleTrack({
    bridge,
    applied,
    currentSelected: null,
    availableTracks,
    engine: "html5",
    commitOrigin: "manual",
    isCancelled: () => cancelled,
  });
  assert.equal(cancelledRestore, true);
  assert.deepEqual(calls, ["add"]);

  // When replacedSelected === false, missing originalTrackId returns false without calling setSubtitleTrack/setSubDelay.
  calls.length = 0;
  const missingOrig = await restoreRevertedSubtitleTrack({
    bridge,
    applied: { ...applied, replacedSelected: false, originalTrackId: "gone-track" },
    currentSelected: null,
    availableTracks,
    engine: "mpv",
    commitOrigin: "manual",
  });
  assert.equal(missingOrig, false);
  assert.deepEqual(calls, []);

  // 2. commitSyncedSubtitleTrack preserves staleCommit without calling setSubDelay(0).
  calls.length = 0;
  const staleRes = await commitSyncedSubtitleTrack({
    bridge,
    engine: "html5",
    chosenUrl: "https://subs.example/orig.srt",
    retimedPath: null,
    retimedText: "1\n00:00:02,000 --> 00:00:03,000\nHi\n",
    format: "srt",
    lang: "en",
    title: "Synced",
    baseMetadata: {},
    replaceExisting: true,
    replaceTrackId: "ext-orig",
    commitOrigin: "automatic",
    getCurrentTracks: () => [
      {
        id: "ext-synced",
        lang: "en",
        kind: "subtitle",
        selected: true,
        external: true,
        autoSynced: true,
      },
    ],
    isStillCurrent: () => false,
  });
  assert.equal(staleRes.ok, true);
  assert.equal(staleRes.staleCommit, true);
  assert.deepEqual(calls, ["add"]);

  // 3. collectSameLanguageCandidates requires a non-empty target language and sets providerDerived from localTrusted.
  assert.deepEqual(
    collectSameLanguageCandidates(
      { lang: "", url: "https://subs.example/a.srt" },
      [
        {
          id: "sub-1",
          url: "https://subs.example/b.srt",
          lang: "en",
          format: "srt",
        },
      ],
      [],
    ),
    [],
  );
  const picked = collectSameLanguageCandidates(
    { lang: "en", url: "https://subs.example/a.srt" },
    [
      {
        id: "trusted-local",
        url: "http://127.0.0.1:8080/local.srt",
        lang: "en",
        format: "srt",
        localTrusted: true,
        downloadAuth: { provider: "opensubtitles", token: "tok" },
      },
      {
        id: "remote-provider",
        url: "https://subs.example/remote.srt",
        lang: "en",
        format: "srt",
        downloadAuth: { provider: "opensubtitles", token: "tok" },
      },
    ],
    [],
  );
  assert.equal(picked.length, 2);
  assert.equal(picked.find((c) => c.subId === "trusted-local")?.localTrusted, true);
  assert.equal(picked.find((c) => c.subId === "remote-provider")?.localTrusted, false);

  // 4. resolveAutoSyncRunTarget rejects bare blob:/data: tracks lacking localPath/inlineText.
  assert.equal(
    resolveAutoSyncRunTarget({
      currentSelected: {
        id: "b1",
        lang: "en",
        kind: "subtitle",
        selected: true,
        external: true,
        url: "blob:https://app.invalid/1234",
      },
      applied: EMPTY_APPLIED_STATE,
      currentMediaKey: "m1",
    }),
    null,
  );
  assert.equal(
    resolveAutoSyncRunTarget({
      currentSelected: {
        id: "d1",
        lang: "en",
        kind: "subtitle",
        selected: true,
        external: true,
        url: "data:text/plain;base64,MQo=",
      },
      applied: EMPTY_APPLIED_STATE,
      currentMediaKey: "m1",
    }),
    null,
  );

  // 5. X-Harbor-Public-Network-Only is flagged as a sensitive header for redirect stripping.
  assert.equal(hasSensitiveRequestHeaders({ "X-Harbor-Public-Network-Only": "1" }), true);

  // 6. Contract checks for mpv abort, FPS manual-timing suspension, nav desktop gate, URL validation, and i18n keys.
  const mpvSrc = readFileSync(new URL("../src/lib/player/mpv.ts", import.meta.url), "utf8");
  assert.ok(
    mpvSrc.includes(
      "if (metadata?.replaceExisting === true && selectionRequest && !selectAtCommit)",
    ),
  );

  const fpsControlSrc = readFileSync(
    new URL("../src/components/player/subtitle-menu/subtitle-fps-control.tsx", import.meta.url),
    "utf8",
  );
  assert.ok(fpsControlSrc.includes("autoSync?.suspendForManualTiming ?? autoSync?.stop"));

  const navSrc = readFileSync(new URL("../src/views/settings/nav.tsx", import.meta.url), "utf8");
  assert.ok(navSrc.includes('isDesktopTauri() && settings.subtitleAutoSync ? "sync" : null'));

  const gestdownSrc = readFileSync(
    new URL("../src/lib/subtitles/autosync/sub-source-gestdown.ts", import.meta.url),
    "utf8",
  );
  assert.ok(gestdownSrc.includes("resolveSubtitleDownloadUrl("));
  const podnapisiSrc = readFileSync(
    new URL("../src/lib/subtitles/autosync/sub-source-podnapisi.ts", import.meta.url),
    "utf8",
  );
  assert.ok(podnapisiSrc.includes("resolveSubtitleDownloadUrl("));
});

test("inline-cue fallback, popover noticeSeq, reverting state, manual commit origin, and unmount-only store cleanup", async () => {
  const { hookHarness, flushPromises } = await import("./helpers/hook-harness.ts");
  const helpers = await import("../src/views/player/hooks/use-auto-sync.helpers.ts");
  const subtitleFps = await import("../src/lib/player/subtitle-fps.ts");
  const embeddedSync = await import("../src/lib/subtitles/autosync/embedded-sync.ts");
  const serialize = await import("../src/lib/subtitles/serialize.ts");
  const { emptySnapshot } = await import("../src/lib/player/bridge.ts");

  // 1. HTML5 blob: track with inline cues resolves via getInlineCues before hasUsableSource.
  const blobTrack = {
    id: "b1",
    kind: "subtitle" as const,
    label: "Blob Sub",
    lang: "en",
    selected: true,
    external: true,
    url: "blob:https://app.invalid/1234",
  };
  const inlineTarget = helpers.resolveAutoSyncRunTarget({
    currentSelected: blobTrack,
    applied: helpers.EMPTY_APPLIED_STATE,
    currentMediaKey: "m1",
    getInlineCues: () => [{ start: 1, end: 3, text: "Hello inline" }],
  });
  assert.ok(inlineTarget);
  assert.equal(inlineTarget.selectedInput.format, "srt");
  assert.ok(inlineTarget.selectedInput.inlineText?.includes("Hello inline"));

  // 2. mpv addSubtitle catch path invokes restorePreviousMetadata?.() instead of unconditional delete.
  const mpvSrc = readFileSync(new URL("../src/lib/player/mpv.ts", import.meta.url), "utf8");
  assert.ok(mpvSrc.includes("let restorePreviousMetadata: (() => void) | undefined;"));
  assert.ok(mpvSrc.includes("restorePreviousMetadata?.();"));

  // 3. usePlayerMedia separates publishAutoSync(null) into an unmount-only effect.
  const playerMediaSrc = readFileSync(
    new URL("../src/views/player/hooks/use-player-media.ts", import.meta.url),
    "utf8",
  );
  assert.ok(playerMediaSrc.includes("useEffect(() => () => publishAutoSync(null), []);"));

  // 4. useAutoSync: manual run forces commitOrigin='manual', failed Re-sync dismiss does not bump noticeSeq
  // and preserves offsetMs, and revert() enters 'reverting' where stop() is ignored.
  const origWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window: unknown }).window = {
    __TAURI_INTERNALS__: {},
    setTimeout: () => 1,
    clearTimeout: () => {},
  };
  try {
    const addOrigins: string[] = [];
    let alignResult: any = {
      outcome: "synced",
      chosenUrl: "https://subs.example/en.srt",
      retimedPath: "C:/temp/autosync_1.srt",
      retimedText: "1\n00:00:01,000 --> 00:00:02,000\nHi\n",
      format: "srt",
      medianOffsetMs: 420,
      scale: 1,
    };
    let resolveRestore!: (ok: boolean) => void;
    const extTrack = {
      id: "ext-1",
      kind: "subtitle" as const,
      label: "English",
      lang: "en",
      selected: true,
      external: true,
      url: "https://subs.example/en.srt",
    };
    const snap = { ...emptySnapshot, durationSec: 1200, subtitleTracks: [extTrack] as any[] };
    const bridge = {
      getSubtitleSelectionOrigin: () => "automatic" as const,
      getSelectedTrackCues: () => null,
      addSubtitle: async (
        url: string,
        lang: unknown,
        title: unknown,
        select: unknown,
        meta: any,
        origin: string,
      ) => {
        addOrigins.push(origin);
        if (select) {
          snap.subtitleTracks = [
            {
              id: meta?.autoSynced ? "synced-1" : "ext-1",
              kind: "subtitle",
              label: String(title ?? "English"),
              lang: typeof lang === "string" ? lang : "en",
              selected: true,
              external: true,
              url: meta?.originalUrl ?? url,
              originalUrl: meta?.originalUrl ?? url,
              externalFilename: url,
              autoSynced: meta?.autoSynced === true,
              prepared: meta?.prepared === true,
            },
          ];
        }
        return true;
      },
      setSubDelay: () => {},
      setSubtitleTrack: () => {},
    };
    const harness = hookHarness(
      new URL("../src/views/player/hooks/use-auto-sync.ts", import.meta.url).pathname.replace(
        /^\/([A-Za-z]:)/,
        "$1",
      ),
      "useAutoSync",
      {
        "@/lib/player/local-url": { isLocalUrl: () => false },
        "@/lib/player/mpv-properties": { resetMpvSubtitleFpsForTransition: async () => {} },
        "@/lib/player/secondary-sub": {
          adoptSecondarySubTrackId: () => {},
          getSecondarySubSelectionOrigin: () => "automatic",
        },
        "@/lib/player/sub-format": { canBeSecondarySub: () => true, isImageSubTrack: () => false },
        "@/lib/player/subtitle-fps": subtitleFps,
        "@/lib/platform": { isDesktopTauri: () => true },
        "@/lib/debug": { dwarn: () => {} },
        "@/lib/subtitles/autosync/embedded-sync": {
          ...embeddedSync,
          alignSubtitlesAgainstEmbedded: async () => alignResult,
          cancelSubtitleAutoSync: async () => {},
          prefetchEmbeddedSubtitles: async () => {},
        },
        "@/lib/subtitles/serialize": serialize,
        "./use-auto-sync.helpers": {
          ...helpers,
          restoreRevertedSubtitleTrack: () =>
            new Promise<boolean>((resolve) => {
              resolveRestore = resolve;
            }),
        },
      },
    );
    const props = {
      bridgeRef: { current: bridge },
      src: { url: "https://cdn.example/movie.mkv", meta: { id: "tt1", name: "Movie" } },
      snap,
      engine: "mpv" as const,
      settings: { subtitleAutoSync: false, autoSyncMode: "offset", autoSyncToleranceMs: 80 },
      subtitlePreflightSettled: true,
      availableSubtitles: [],
    };
    let handle = harness.render(props);
    handle.run();
    await flushPromises();
    handle = harness.render(props);
    assert.equal(handle.status, "synced");
    assert.equal(handle.offsetMs, 420);
    assert.deepEqual(addOrigins, ["manual"]);
    const seqAfterSync = handle.noticeSeq;

    // Failed Re-sync -> dismiss() returns to "synced" with offsetMs preserved and NO noticeSeq bump.
    alignResult = { outcome: "no_fit" };
    handle.run();
    await flushPromises();
    handle = harness.render(props);
    assert.equal(handle.status, "no-fit");
    const seqAfterNoFit = handle.noticeSeq;
    assert.ok(seqAfterNoFit > seqAfterSync);

    handle.dismiss();
    handle = harness.render(props);
    assert.equal(handle.status, "synced");
    assert.equal(handle.offsetMs, 420);
    assert.equal(handle.noticeSeq, seqAfterNoFit);

    // revert() uses "reverting" status and stop() does not cancel an in-flight revert.
    handle.revert();
    handle = harness.render(props);
    assert.equal(handle.status, "reverting");
    handle.stop();
    handle = harness.render(props);
    assert.equal(handle.status, "reverting");
    resolveRestore(true);
    await flushPromises();
    handle = harness.render(props);
    assert.equal(handle.status, "idle");
    harness.unmount();
  } finally {
    (globalThis as { window?: unknown }).window = origWindow;
  }
});

test("commitSyncedSubtitleTrack and restoreRevertedSubtitleTrack for secondary preserve sub-delay", async () => {
  const addCalls: Array<{ select?: boolean; metadata?: Record<string, unknown> }> = [];
  const delayCalls: number[] = [];
  const secondarySetCalls: Array<string | null> = [];
  const tracks: TrackInfo[] = [
    {
      id: "sec-1",
      label: "German",
      lang: "de",
      kind: "subtitle",
      selected: false,
      secondary: true,
      external: true,
      url: "https://subs.example/de.srt",
      originalUrl: "https://subs.example/de.srt",
    },
  ];
  const bridge = {
    async addSubtitle(
      _url: string,
      _lang?: string,
      _title?: string,
      select?: boolean,
      metadata?: Record<string, unknown>,
    ) {
      addCalls.push({ select, metadata });
      if (metadata?.autoSynced === true) {
        tracks.splice(0, tracks.length, {
          id: "sec-2",
          label: "German",
          lang: "de",
          kind: "subtitle",
          selected: false,
          secondary: true,
          external: true,
          autoSynced: true,
          url: "https://subs.example/de.srt",
          originalUrl: "https://subs.example/de.srt",
        });
      }
      return true;
    },
    setSubtitleTrack() {},
    setSecondarySubtitleTrack(id: string | null) {
      secondarySetCalls.push(id);
    },
    setSubDelay(sec: number) {
      delayCalls.push(sec);
    },
  };

  const commit = await commitSyncedSubtitleTrack({
    bridge,
    engine: "mpv",
    role: "secondary",
    chosenUrl: "https://subs.example/de.srt",
    retimedPath: "/tmp/autosync_de.srt",
    retimedText: "1\n00:00:01,000 --> 00:00:02,000\nHallo\n",
    format: "srt",
    lang: "de",
    title: "German",
    baseMetadata: { originalUrl: "https://subs.example/de.srt" },
    replaceExisting: true,
    replaceTrackId: "sec-1",
    commitOrigin: "automatic",
    getCurrentTracks: () => tracks,
    isStillCurrent: () => true,
  });

  assert.equal(commit.ok, true);
  assert.equal(commit.committedTrackId, "sec-2");
  assert.equal(addCalls[0].select, false);
  assert.equal(addCalls[0].metadata?.selectSecondary, true);
  assert.equal(addCalls[0].metadata?.autoSynced, true);
  assert.deepEqual(delayCalls, []);

  const applied: AppliedAutoSyncState = {
    ...EMPTY_APPLIED_STATE,
    originalTrack: {
      id: "sec-1",
      label: "German",
      lang: "de",
      kind: "subtitle",
      selected: false,
      secondary: true,
      external: true,
      url: "https://subs.example/de.srt",
      originalUrl: "https://subs.example/de.srt",
    },
    replacedSelected: true,
    originalTrackId: "sec-1",
    originalTrackKey: "https://subs.example/de.srt",
    committedTrackId: "sec-2",
    committedTrackKey: "https://subs.example/de.srt",
    originalBackupPath: "/tmp/autosync_orig_de.srt",
    originalBackupText: "1\n00:00:02,000 --> 00:00:03,000\nHallo\n",
    originalBackupFormat: "srt",
    subDelayBefore: 1.5,
    changed: true,
    referenceKind: "primary",
  };

  const reverted = await restoreRevertedSubtitleTrack({
    bridge,
    applied,
    currentSelected: tracks[0],
    availableTracks: tracks,
    engine: "mpv",
    role: "secondary",
    commitOrigin: "manual",
  });
  assert.equal(reverted, true);
  assert.equal(addCalls[1].select, false);
  assert.equal(addCalls[1].metadata?.selectSecondary, true);
  assert.equal(addCalls[1].metadata?.autoSynced, false);
  assert.deepEqual(delayCalls, []);
  assert.deepEqual(secondarySetCalls, []);
});

test("collectSameLanguageCandidates honors excludeUrls and filterTrack", () => {
  const selected = {
    lang: "de",
    url: "https://subs.example/de-1.srt",
    originalUrl: "https://subs.example/de-1.srt",
  };
  const tracks: TrackInfo[] = [
    {
      id: "1",
      label: "Primary DE",
      lang: "de",
      kind: "subtitle",
      selected: true,
      external: true,
      url: "https://subs.example/primary-de.srt",
      originalUrl: "https://subs.example/primary-de.srt",
    },
    {
      id: "2",
      label: "Bitmap DE",
      lang: "de",
      kind: "subtitle",
      selected: false,
      external: true,
      codec: "PGS",
      url: "https://subs.example/pgs-de.sup",
      originalUrl: "https://subs.example/pgs-de.sup",
    },
    {
      id: "3",
      label: "Text DE",
      lang: "de",
      kind: "subtitle",
      selected: false,
      external: true,
      codec: "SUBRIP",
      url: "https://subs.example/text-de.srt",
      originalUrl: "https://subs.example/text-de.srt",
    },
  ];
  const out = collectSameLanguageCandidates(selected, [], tracks, 12, {
    excludeUrls: ["https://subs.example/primary-de.srt"],
    filterTrack: (t) => t.codec !== "PGS",
  });
  assert.deepEqual(
    out.map((c) => c.url),
    ["https://subs.example/text-de.srt"],
  );
});

test("summarizeDualAutoSyncNotice merges primary and secondary batch outcomes", () => {
  const idle: SlotAutoSyncSnapshot = {
    status: "idle",
    offsetMs: null,
    scale: null,
    withinTolerance: false,
    canRevert: false,
    errorMessage: null,
    errorAction: "run",
    referenceKind: null,
  };
  const both = summarizeDualAutoSyncNotice({
    primary: {
      ...idle,
      status: "synced",
      offsetMs: 1200,
      canRevert: true,
      referenceKind: "embedded",
    },
    secondary: {
      ...idle,
      status: "synced",
      offsetMs: -800,
      canRevert: true,
      referenceKind: "embedded",
    },
    batchSlots: new Set(["primary", "secondary"]),
  });
  assert.equal(both.status, "synced");
  assert.equal(both.syncedTarget, "both");
  assert.equal(both.offsetMs, 1200);
  assert.equal(both.secondaryOffsetMs, -800);

  const fallbackPrimary = summarizeDualAutoSyncNotice({
    primary: { ...idle, status: "no-embedded" },
    secondary: {
      ...idle,
      status: "synced",
      offsetMs: -500,
      canRevert: true,
      referenceKind: "primary",
    },
    batchSlots: new Set(["primary", "secondary"]),
  });
  assert.equal(fallbackPrimary.status, "synced");
  assert.equal(fallbackPrimary.syncedTarget, "secondary");
  assert.equal(fallbackPrimary.referenceKind, "primary");
  assert.equal(fallbackPrimary.secondaryOffsetMs, -500);

  const primaryOkSecFail = summarizeDualAutoSyncNotice({
    primary: {
      ...idle,
      status: "synced",
      offsetMs: 400,
      canRevert: true,
      referenceKind: "embedded",
    },
    secondary: { ...idle, status: "no-fit" },
    batchSlots: new Set(["primary", "secondary"]),
  });
  assert.equal(primaryOkSecFail.status, "synced");
  assert.equal(primaryOkSecFail.syncedTarget, "primary");
  assert.equal(primaryOkSecFail.secondaryFailed, true);
});

test("secondary-sub store tracks selection origin and adopts replacement IDs", () => {
  resetSecondarySub();
  assert.equal(getSecondarySubSelectionOrigin(), "automatic");
  adoptSecondarySubTrackId("5", "12");
  assert.equal(getSecondarySubSelectionOrigin(), "automatic");

  setSecondarySub("5");
  assert.equal(getSecondarySubSelectionOrigin(), "manual");
  adoptSecondarySubTrackId("5", "12");
  assert.equal(getSecondarySubSelectionOrigin(), "manual");
  resetSecondarySub();
});

test("mpv bridge mirrors sub-delay to secondary-sub-delay", () => {
  const mpvSource = readFileSync(new URL("../src/lib/player/mpv.ts", import.meta.url), "utf8");
  assert.match(mpvSource, /setSubDelay\(sec\)[\s\S]*?"sub-delay"[\s\S]*?"secondary-sub-delay"/);
});

test("mpv_sub_add uses auto flag for secondary tracks and guards primary sid", () => {
  const mpvRs = readFileSync(new URL("../src-tauri/src/mpv.rs", import.meta.url), "utf8");
  const flagFnStart = mpvRs.indexOf("fn sub_add_flag(");
  assert.ok(flagFnStart >= 0, "sub_add_flag helper must exist");
  const flagFnEnd = mpvRs.indexOf("\n}", flagFnStart);
  assert.ok(flagFnEnd > flagFnStart, "sub_add_flag body must terminate");
  const flagFnBody = mpvRs.slice(flagFnStart, flagFnEnd).replace(/\/\/[^\n]*/g, "");
  assert.doesNotMatch(flagFnBody, /"cached"/);
  assert.match(flagFnBody, /"auto"/);
  assert.match(mpvRs, /let flag = sub_add_flag\(select, secondary\);/);
  assert.match(mpvRs, /secondary_sub_add_sid_restore_target\(/);
});

test("formatAutoSyncSyncedLabel preserves secondary shift when primary shift is 0s", async () => {
  const embeddedSync = await import("../src/lib/subtitles/autosync/embedded-sync.ts");
  const tr = (key: string, params?: Record<string, string | number>) =>
    key.replace(/\{(\w+)\}/g, (_, k) => String(params?.[k] ?? ""));
  assert.equal(
    embeddedSync.formatAutoSyncSyncedLabel(
      { offsetMs: 0, secondaryOffsetMs: -800, syncedTarget: "both" },
      tr,
    ),
    "Subtitles synced (0s · 2nd -800ms)",
  );
  assert.equal(
    embeddedSync.formatAutoSyncSyncedLabel(
      {
        offsetMs: -500,
        secondaryOffsetMs: -500,
        syncedTarget: "secondary",
        referenceKind: "primary",
      },
      tr,
    ),
    "2nd subtitle synced to primary (-500ms)",
  );
});

test("dual-slot useAutoSync: Live Sync save re-aligns secondary with tolerance 0 and Undo works after manual timing", async () => {
  const { hookHarness, flushPromises } = await import("./helpers/hook-harness.ts");
  const helpers = await import("../src/views/player/hooks/use-auto-sync.helpers.ts");
  const subtitleFps = await import("../src/lib/player/subtitle-fps.ts");
  const embeddedSync = await import("../src/lib/subtitles/autosync/embedded-sync.ts");
  const serialize = await import("../src/lib/subtitles/serialize.ts");
  const origWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };
  try {
    const alignCalls: Array<{
      selectedUrl: string;
      toleranceMs: number;
      scope: string;
      skipEmbedded?: boolean;
      fallbackUrl?: string;
    }> = [];
    const restoreCalls: Array<{ role?: string; backupText?: string | null }> = [];
    let currentChoice: string | null | "auto" = "sec-1";
    const adopted: Array<[string | null, string | null]> = [];
    const snap = {
      status: "playing",
      positionSec: 10,
      durationSec: 1200,
      bufferedSec: 60,
      buffering: false,
      firstFrameReady: true,
      volume: 1,
      muted: false,
      rate: 1,
      audioTracks: [],
      subtitleTracks: [
        {
          id: "pri-1",
          kind: "subtitle" as const,
          label: "Chinese",
          lang: "zh",
          selected: true,
          external: true,
          url: "https://subs.example/zh.srt",
          originalUrl: "https://subs.example/zh.srt",
        },
        {
          id: "sec-1",
          kind: "subtitle" as const,
          label: "German",
          lang: "de",
          selected: false,
          secondary: true,
          external: true,
          url: "https://subs.example/de.srt",
          originalUrl: "https://subs.example/de.srt",
        },
      ],
      chapters: [],
      subDelaySec: 0,
      audioDelaySec: 0,
      subText: "",
      subStartSec: 0,
      secondarySubText: "",
      audioNormalize: false,
      videoWidth: 1920,
      videoHeight: 1080,
      hdrGamma: "",
      errorMessage: null,
      errorCode: null,
    };
    const bridge = {
      getSubtitleSelectionOrigin: () => "manual",
      getSelectedTrackCues: () => null,
      getSecondaryTrackCues: () => null,
      addSubtitle: async (
        url: string,
        lang?: string,
        title?: string,
        select?: boolean,
        meta?: Record<string, unknown>,
      ) => {
        if (meta?.selectSecondary) {
          snap.subtitleTracks = [
            snap.subtitleTracks[0]!,
            {
              id: meta.autoSynced ? "sec-synced-1" : "sec-restored-1",
              kind: "subtitle",
              label: String(title ?? "German"),
              lang: typeof lang === "string" ? lang : "de",
              selected: false,
              secondary: true,
              external: true,
              url: String(meta.originalUrl ?? url),
              originalUrl: String(meta.originalUrl ?? url),
              externalFilename: url,
              autoSynced: meta.autoSynced === true,
              prepared: meta.prepared === true,
            },
          ];
        } else if (select) {
          snap.subtitleTracks = [
            {
              ...snap.subtitleTracks[0]!,
              id: meta?.autoSynced ? "pri-synced-1" : "pri-1",
              autoSynced: meta?.autoSynced === true,
            },
            snap.subtitleTracks[1]!,
          ];
        }
        return true;
      },
      setSubDelay: () => {},
      setSubtitleTrack: () => {},
      setSecondarySubtitleTrack: () => {},
    };
    const harness = hookHarness(
      new URL("../src/views/player/hooks/use-auto-sync.ts", import.meta.url).pathname.replace(
        /^\/([A-Za-z]:)/,
        "$1",
      ),
      "useAutoSync",
      {
        "@/lib/player/local-url": { isLocalUrl: () => false },
        "@/lib/player/mpv-properties": { resetMpvSubtitleFpsForTransition: async () => {} },
        "@/lib/player/secondary-sub": {
          adoptSecondarySubTrackId: (prev: string | null, next: string | null) => {
            adopted.push([prev, next]);
            if (currentChoice === prev && next != null) currentChoice = next;
          },
          getSecondarySubSelectionOrigin: () => (currentChoice === "auto" ? "automatic" : "manual"),
        },
        "@/lib/player/sub-format": { canBeSecondarySub: () => true, isImageSubTrack: () => false },
        "@/lib/player/subtitle-fps": subtitleFps,
        "@/lib/platform": { isDesktopTauri: () => true },
        "@/lib/debug": { dwarn: () => {} },
        "@/lib/subtitles/autosync/embedded-sync": {
          ...embeddedSync,
          alignSubtitlesAgainstEmbedded: async (req: {
            selectedTrack: { url: string };
            toleranceMs: number;
            scope: string;
            skipEmbedded?: boolean;
            fallbackReferenceTrack?: { url: string };
          }) => {
            alignCalls.push({
              selectedUrl: req.selectedTrack.url,
              toleranceMs: req.toleranceMs,
              scope: req.scope,
              skipEmbedded: req.skipEmbedded,
              fallbackUrl: req.fallbackReferenceTrack?.url,
            });
            if (req.selectedTrack.url.includes("zh.srt")) {
              return { outcome: "no_subtitle_tracks" };
            }
            return {
              outcome: "synced",
              chosenUrl: req.selectedTrack.url,
              chosenSubId: null,
              retimedPath: "/tmp/autosync_de.srt",
              retimedText: "1\n00:00:01,000 --> 00:00:02,000\nHallo\n",
              format: "srt",
              selectedOriginalPath: "/tmp/autosync_orig_de.srt",
              selectedOriginalText: "1\n00:00:03,000 --> 00:00:04,000\nHallo\n",
              selectedOriginalFormat: "srt",
              medianOffsetMs: req.skipEmbedded ? 0 : -2000,
              maxShiftMs: req.skipEmbedded ? 0 : 2000,
              scale: 1,
              withinTolerance: false,
              matchedCueCount: 20,
              totalCueCount: 20,
              referenceTrackLabel: "Chinese",
              referenceKind: "primary",
            };
          },
          cancelSubtitleAutoSync: async () => {},
          prefetchEmbeddedSubtitles: async () => {},
        },
        "@/lib/subtitles/serialize": serialize,
        "./use-auto-sync.helpers": {
          ...helpers,
          restoreRevertedSubtitleTrack: async (params: {
            role?: string;
            applied: { originalBackupText?: string | null };
          }) => {
            restoreCalls.push({
              role: params.role,
              backupText: params.applied.originalBackupText,
            });
            return true;
          },
        },
      },
    );
    const props = {
      bridgeRef: { current: bridge },
      src: { url: "https://cdn.example/no-embedded.mp4", meta: { id: "tt2", name: "Movie" } },
      snap,
      engine: "mpv" as const,
      settings: { subtitleAutoSync: true, autoSyncMode: "quick", autoSyncToleranceMs: 200 },
      subtitlePreflightSettled: true,
      availableSubtitles: [],
    };
    let handle = harness.render(props);
    await flushPromises();
    await flushPromises();
    handle = harness.render(props);
    assert.equal(handle.status, "synced");
    assert.equal(handle.syncedTarget, "secondary");
    assert.equal(handle.referenceKind, "primary");

    // Simulate entering Live Sync (suspends manual timing) and saving a new primary file.
    handle.suspendForManualTiming();
    handle = harness.render(props);
    assert.equal(handle.status, "idle");

    alignCalls.length = 0;
    handle.onLiveSyncPrimarySaved({
      source: "C:/saved/synced-zh.srt",
      url: "C:/saved/synced-zh.srt",
      format: "srt",
      lang: "zh",
      title: "Synced (SRT) · Chinese",
    });
    await flushPromises();
    await flushPromises();
    handle = harness.render(props);

    assert.equal(alignCalls.length, 1);
    assert.equal(alignCalls[0]!.skipEmbedded, true);
    assert.equal(alignCalls[0]!.scope, "selected_only");
    assert.equal(alignCalls[0]!.toleranceMs, 0);
    assert.equal(alignCalls[0]!.fallbackUrl, "C:/saved/synced-zh.srt");
    assert.equal(handle.status, "synced");
    assert.equal(handle.canRevert, true);

    // Undo after Live Sync MUST revert using the preserved original backup despite manualTimingMediaRef.
    handle.revert();
    await flushPromises();
    assert.equal(restoreCalls.length, 1);
    assert.equal(restoreCalls[0]!.role, "secondary");
    assert.equal(restoreCalls[0]!.backupText, "1\n00:00:03,000 --> 00:00:04,000\nHallo\n");
    assert.ok(adopted.length >= 1);

    harness.unmount();
  } finally {
    (globalThis as { window?: unknown }).window = origWindow;
  }
});

test("noFitReason incompatible propagates through dual summary and label formatting", () => {
  const summary = summarizeDualAutoSyncNotice({
    primary: {
      status: "synced",
      offsetMs: 500,
      scale: 1,
      withinTolerance: false,
      canRevert: true,
      errorMessage: null,
      errorAction: "run",
      referenceKind: "embedded",
      noFitReason: null,
    },
    secondary: {
      status: "no-fit",
      offsetMs: null,
      scale: null,
      withinTolerance: false,
      canRevert: false,
      errorMessage: null,
      errorAction: "run",
      referenceKind: null,
      noFitReason: "incompatible",
    },
    batchSlots: new Set(["primary", "secondary"]),
  });
  assert.equal(summary.status, "synced");
  assert.equal(summary.secondaryFailed, true);
  assert.equal(summary.noFitReason, "incompatible");

  const label = formatAutoSyncSyncedLabel(summary, (k, p) =>
    p ? k.replace("{shift}", String(p.shift)) : k,
  );
  assert.equal(label, "Subtitles synced (+500ms) · 2nd release mismatch");
});
