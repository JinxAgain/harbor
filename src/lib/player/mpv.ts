import { invoke } from "@tauri-apps/api/core";
import { SubtitlePreparationError, prepareSubtitle } from "@/lib/subtitles/prepare";
import { subtitleTrackDownloadHeaders } from "@/lib/subtitles/provider-auth";
import { takePreparedSubtitle } from "@/lib/subtitles/prepared-registry";
import { markLimitReached } from "@/lib/subtitles/limit-signal";
import { clearPendingSub, markPendingSub } from "@/lib/subtitles/pending-subs";
import { registerTranslationJob } from "@/lib/subtitles/translation-jobs";
import { mpvFailureSnapshot } from "./mpv-failure";
import { isLinuxDesktop, isMacDesktop, isWindowsDesktop } from "@/lib/platform";
import type { MonitorInfo } from "@/lib/monitors";
import { makeSafeTauriUnlisten } from "@/lib/tauri-unlisten";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { SubtitleLoadMetadata } from "@/lib/subtitles/types";
import type { SubCue } from "@/lib/subtitles/parser";
import {
  invalidateMpvSubtitleFpsContext,
  markMpvSubtitleFpsSessionRecreated,
  resetMpvSubtitleFpsForTransition,
} from "./mpv-properties";
import { SUBTITLE_FPS_TRANSITION_FAILED_EVENT } from "./subtitle-fps";
import { finishPlaybackTrace, markPlaybackTrace } from "@/lib/perf/playback-trace";
import { PreparedSubtitleCleanupRegistry } from "./prepared-subtitle-cleanups";
import { SubtitleSelectionCoordinator } from "./subtitle-selection";
import { PreparedSubtitleSeedBatch } from "@/lib/subtitles/seed-batch";
import { isSafeProviderSubtitleUrl } from "@/lib/subtitles/provider-url";
import { resetSubStyleCache } from "./sub-style";
import { createMpvRateController, hasCustomAudioPitchCorrection } from "./mpv-rate";
import {
  initialPlayerSnapshot,
  type PlayerBridge,
  type PlayerEmbedRect,
  type PlayerCapabilities,
  type PlayerSeekPrecision,
  type PlayerSnapshot,
  type PlayerSource,
  type TrackInfo,
} from "./bridge";

export type MpvProbe = {
  available: boolean;
  binary: string | null;
  version: string | null;
  error: string | null;
};

let mpvProbePromise: Promise<MpvProbe> | null = null;

type RetainedMpv = {
  configKey: string;
  isLive: boolean;
  startupProfile: "standard" | "high-bitrate";
};
let retainedMpv: RetainedMpv | null = null;
let retainedMpvRelease: Promise<void> | null = null;

export function probeMpv(): Promise<MpvProbe> {
  if (mpvProbePromise) return mpvProbePromise;
  mpvProbePromise = runMpvProbe();
  return mpvProbePromise;
}

async function runMpvProbe(): Promise<MpvProbe> {
  try {
    return await invoke<MpvProbe>("mpv_probe");
  } catch (e) {
    return {
      available: false,
      binary: null,
      version: null,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

export type MpvAudioDevice = { name: string; description: string };

export async function listMpvAudioDevices(): Promise<MpvAudioDevice[]> {
  try {
    return await invoke<MpvAudioDevice[]>("mpv_audio_devices");
  } catch {
    return [];
  }
}

type MpvEvent =
  | {
      event: "property-change";
      id?: number;
      name: string;
      data: unknown;
    }
  | { event: "end-file"; reason?: string }
  | { event: "playback-restart" }
  | { event: "file-loaded" }
  | { event: string; [k: string]: unknown };

type ExternalSubtitleMetadata = {
  url: string;
  lang?: string;
  title?: string;
  cues?: SubCue[];
  originalUrl?: string;
  downloadAuth?: SubtitleLoadMetadata["downloadAuth"];
  format?: SubtitleLoadMetadata["format"];
  release?: string;
  provider?: string;
  providerDerived?: boolean;
  localTrusted?: boolean;
  fps?: number;
  downloads?: number;
  author?: string;
  uploadedAt?: string;
  rating?: SubtitleLoadMetadata["rating"];
  productionType?: string;
  releaseType?: string;
  hearingImpaired?: boolean;
  forced?: boolean;
  foreignOnly?: boolean;
  machineTranslated?: boolean;
  fromTrusted?: boolean;
  providerMatch?: SubtitleLoadMetadata["providerMatch"];
  timingStatus?: SubtitleLoadMetadata["timingStatus"];
  timingMeasurementStatus?: SubtitleLoadMetadata["timingMeasurementStatus"];
  matchExplanation?: SubtitleLoadMetadata["matchExplanation"];
  prepared?: boolean;
  autoSelectionEligible?: boolean;
  matchScore?: number;
  matchConfidence?: SubtitleLoadMetadata["matchConfidence"];
  matchReasons?: string[];
  subId?: string;
  autoSynced?: boolean;
};

type ReloadSubtitleEntry = {
  mpvUrl: string;
  meta: ExternalSubtitleMetadata;
  lang?: string;
  title?: string;
  selected: boolean;
  secondary: boolean;
};

type ReloadSubtitleSnapshot = {
  loadId: number;
  externalTracks: ReloadSubtitleEntry[];
  embeddedSelectedId: string | null;
  embeddedSecondaryId: string | null;
  subtitlesManuallyOff: boolean;
  selectedAudioId: string | null;
  subDelaySec: number;
};

export type MpvRect = PlayerEmbedRect;

export type MpvOptions = {
  anime4k: boolean;
  hdrToSdr: boolean;
  rtxHdr?: boolean;
  rtxVsr?: boolean;
  embed?: boolean;
  anime4kShaders?: string[];
  d3d11Flip?: boolean;
  macEdr?: boolean;
  renderer?: "gpu-next" | "gpu";
  forceYuv420p?: boolean;
  extraOptions?: string;
  fullDownload?: boolean;
  separateDisplay?: MonitorInfo | null;
  separateCoverTaskbar?: boolean;
  getEmbedRect?: () => Promise<MpvRect | null> | MpvRect | null;
};

function mpvReuseConfigKey(options: MpvOptions | undefined, hdrToSdr: boolean): string {
  return JSON.stringify({
    anime4k: options?.anime4k === true,
    hdrToSdr,
    rtxHdr: options?.rtxHdr === true,
    rtxVsr: options?.rtxVsr === true,
    embed: options?.embed === true,
    anime4kShaders: options?.anime4kShaders ?? [],
    d3d11Flip: options?.d3d11Flip === true,
    macEdr: options?.macEdr === true,
    renderer: options?.renderer ?? "gpu-next",
    forceYuv420p: options?.forceYuv420p === true,
    extraOptions: options?.extraOptions ?? "",
    fullDownload: options?.fullDownload === true,
  });
}

const AUDIO_PROFILE_AF: Record<string, string> = {
  bass: "lavfi=[bass=g=7:f=110:w=0.6]",
  voice: "lavfi=[equalizer=f=300:t=q:w=1:g=-3,equalizer=f=2800:t=q:w=1:g=5]",
  "bass-reduce": "lavfi=[bass=g=-8:f=110:w=0.6]",
  night: "lavfi=[acompressor=ratio=3:threshold=-20dB:attack=20:release=300:makeup=4dB]",
};

const DEFAULT_UA = "VLC/3.0.20 LibVLC/3.0.20";

type BufferPhase = "startup" | "steady";

function hasCustomBufferPolicy(extraOptions: string | undefined): boolean {
  return /(?:^|\n)\s*(?:cache(?:-[\w-]+)?|demuxer-(?:max|readahead)[\w-]*|stream-buffer-size)\s*=/im.test(
    extraOptions ?? "",
  );
}

function defaultVodBufferProperties(
  profile: "standard" | "high-bitrate",
  phase: BufferPhase,
): Array<[string, string]> {
  const highBitrate = profile === "high-bitrate";
  if (phase === "startup") {
    return [
      ["cache-secs", highBitrate ? "45" : "30"],
      ["cache-pause-wait", highBitrate ? "2" : "1"],
      ["demuxer-max-bytes", highBitrate ? "256MiB" : "128MiB"],
      ["demuxer-max-back-bytes", highBitrate ? "64MiB" : "32MiB"],
      ["demuxer-readahead-secs", highBitrate ? "45" : "30"],
      ["stream-buffer-size", highBitrate ? "32MiB" : "16MiB"],
    ];
  }
  return [
    ["cache-secs", "300"],
    ["cache-pause-wait", highBitrate ? "2" : "1"],
    ["demuxer-max-bytes", highBitrate ? "768MiB" : "512MiB"],
    ["demuxer-max-back-bytes", "64MiB"],
    ["demuxer-readahead-secs", "300"],
    ["stream-buffer-size", highBitrate ? "64MiB" : "32MiB"],
  ];
}

async function resetSubtitleFpsBeforeMpvTransition(): Promise<void> {
  await resetMpvSubtitleFpsForTransition();
}

let appliedAudioDevice: string | null = null;

async function applyAudioDevice(want: string): Promise<void> {
  let target = want;
  if (target !== "auto") {
    try {
      const devices = await invoke<Array<{ name: string }>>("mpv_audio_devices");
      if (devices.length > 0 && !devices.some((d) => d.name === target)) {
        console.warn(`[audio] device "${target}" is no longer present, falling back to auto`);
        target = "auto";
        appliedAudioDevice = "auto";
      }
    } catch {
      /* device list unavailable, try the stored value anyway */
    }
  }
  try {
    await invoke("mpv_set_property", { name: "audio-device", value: target });
  } catch (e) {
    if (target === "auto") return;
    console.warn(`[audio] could not select "${target}", falling back to auto`, e);
    appliedAudioDevice = "auto";
    await invoke("mpv_set_property", { name: "audio-device", value: "auto" }).catch(() => {});
  }
}

async function applyHeaderProps(headers?: Record<string, string>): Promise<void> {
  let ua = DEFAULT_UA;
  const fields: string[] = [];
  for (const [k, v] of Object.entries(headers ?? {})) {
    if (k.toLowerCase() === "user-agent") ua = v;
    else fields.push(`${k}: ${v}`);
  }
  await invoke("mpv_set_property", { name: "user-agent", value: ua }).catch(() => {});
  await invoke("mpv_set_property", { name: "http-header-fields", value: fields.join(",") }).catch(
    () => {},
  );
}

function normalizeMediaPath(path: string): string {
  return path.replace(/\\/g, "/");
}

export function createMpvBridge(mpvOptions?: MpvOptions): PlayerBridge {
  let host: HTMLElement | null = null;
  let snap: PlayerSnapshot = initialPlayerSnapshot();
  let profileAf = "";
  let lastAppliedAf: string | null = null;
  let hdrToSdr = mpvOptions?.hdrToSdr ?? true;
  const rateController = createMpvRateController(
    (name, value) => invoke("mpv_set_property", { name, value }),
    hasCustomAudioPitchCorrection(mpvOptions?.extraOptions),
  );
  let expectedRate: number | null = null;
  let expectedRateSettleUntil = 0;
  const applyAudioFilters = () => {
    if (!mpvStarted) return;
    const parts: string[] = [];
    if (snap.audioNormalize) parts.push("dynaudnorm=f=500:g=31:p=0.9:m=4:b=1");
    if (profileAf) parts.push(profileAf);
    if (parts.length > 0) parts.push("lavfi=[alimiter=limit=0.97]");
    const target = parts.join(",");
    if (target === lastAppliedAf) return;
    lastAppliedAf = target;
    invoke("mpv_command", { cmd: ["af", "set", target] }).catch(() => {});
  };
  const listeners = new Set<(s: PlayerSnapshot) => void>();
  let unlistenEvent: UnlistenFn | null = null;
  let unlistenLog: UnlistenFn | null = null;
  let pendingTracks: Record<string, unknown[]> = {};
  let stopGeometryTracking: (() => void) | null = null;
  let moveEmbeddedSurface: PlayerBridge["moveEmbeddedSurface"];
  let geomKickHandler: ((e?: Event) => void) | null = null;
  let geomForceHandler: (() => void) | null = null;
  let geomResizeObserver: ResizeObserver | null = null;
  let geomTauriUnlisten: Array<() => void> = [];
  let mpvStarted = false;
  let currentIsLive: boolean | null = null;
  let currentStartupProfile: "standard" | "high-bitrate" | null = null;
  let mediaLoadId = 0;
  let steadyBufferLoadId = 0;
  let activeTraceId: string | null = null;
  let expectedMediaPath: string | null = null;
  let observedMediaPath: string | null = null;
  let mediaRevision = 0;
  let suppressEndFileUntil = 0;
  let svpFilterFailed = false;
  let secondarySid: string | null = null;
  let primarySubtitleOff = false;
  const confirmPrimarySubtitleVisibility = (off: boolean) => {
    primarySubtitleOff = off;
    if (off) {
      // mpv may not deliver an empty sub-text event when the track is disabled.
      snap.subText = "";
      snap.subStartSec = 0;
    }
  };
  let subtitleAddSelectionId = 0;
  const mainSubtitleSelection = new SubtitleSelectionCoordinator();
  const secondarySubtitleSelection = new SubtitleSelectionCoordinator();
  let pendingSubtitlePick: { id: string | null; origin: string } | null = null;
  let subtitleTransitionQueue: Promise<void> = Promise.resolve();
  const enqueueSubtitleTransition = <T>(task: () => Promise<T>): Promise<T> => {
    const result = subtitleTransitionQueue.then(task, task);
    subtitleTransitionQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
  const invalidateSubtitleSelections = () => {
    mainSubtitleSelection.invalidate();
    secondarySubtitleSelection.invalidate();
    pendingSubtitlePick = null;
  };
  let observedPaused: boolean | null = null;
  const applyDefaultVodBufferPhase = async (
    profile: "standard" | "high-bitrate",
    phase: BufferPhase,
  ) => {
    if (mpvOptions?.fullDownload || hasCustomBufferPolicy(mpvOptions?.extraOptions)) return;
    await Promise.all(
      defaultVodBufferProperties(profile, phase).map(async ([name, value]) => {
        try {
          await invoke("mpv_set_property", { name, value });
        } catch (error) {
          console.warn(`[mpv] could not set ${name} for the ${phase} buffer phase`, error);
        }
      }),
    );
  };
  const urlByExternalFilename = new Map<string, ExternalSubtitleMetadata>();
  const preparedSubtitleCleanups = new PreparedSubtitleCleanupRegistry();
  const clearPreparedSubtitles = () => preparedSubtitleCleanups.clearAll();
  let lastRequestedSeek: { sec: number; at: number } | null = null;
  let lastRequestedAudioId: string | null = null;
  let pendingReloadSubtitles: ReloadSubtitleSnapshot | null = null;
  let lastReloadSnapshot: { url: string; snapshot: ReloadSubtitleSnapshot } | null = null;
  let restoringReloadLoadId: number | null = null;
  let pendingReloadSecondaryUrl: string | null = null;
  let lastCachedEnd: number | null = null;
  let lastSeekableRanges: Array<{ start: number; end: number }> = [];
  let awaitingFileLoaded = false;
  let hasActiveFile = false;

  const computeBufferedSec = (currentPos: number): number => {
    if (lastSeekableRanges.length > 0) {
      for (const r of lastSeekableRanges) {
        if (currentPos >= r.start - 1.5 && currentPos <= r.end + 0.5) {
          return Math.max(0, r.end - currentPos);
        }
      }
      for (const r of lastSeekableRanges) {
        if (r.start >= currentPos - 0.5) {
          return Math.max(0, r.end - currentPos);
        }
      }
    }
    if (typeof lastCachedEnd === "number" && lastCachedEnd >= currentPos) {
      return Math.max(0, lastCachedEnd - currentPos);
    }
    return 0;
  };

  const restoreReloadSubtitles = async (snapshot: ReloadSubtitleSnapshot) => {
    if (snapshot.loadId !== mediaLoadId || !hasActiveFile) return;
    restoringReloadLoadId = snapshot.loadId;
    try {
      let secondaryUrl: string | null = null;
      const hasExternalPrimary = snapshot.externalTracks.some((entry) => entry.selected);
      // Claim manual subtitle selection synchronously before any await so useTrackAutoload
      // cannot race during mpv_sub_add IPC calls and overwrite the restored choice or OFF state.
      if (
        snapshot.embeddedSelectedId != null ||
        hasExternalPrimary ||
        snapshot.subtitlesManuallyOff
      ) {
        mainSubtitleSelection.claim(mediaRevision, "manual");
      }
      if (snapshot.selectedAudioId != null && snapshot.loadId === mediaLoadId && hasActiveFile) {
        await invoke("mpv_set_property", {
          name: "aid",
          value: Number(snapshot.selectedAudioId) || snapshot.selectedAudioId,
        }).catch(() => {});
      }
      let attachedExternalPrimary = false;
      for (const entry of snapshot.externalTracks) {
        if (snapshot.loadId !== mediaLoadId || !hasActiveFile) return;
        urlByExternalFilename.set(entry.mpvUrl, entry.meta);
        if (entry.secondary) secondaryUrl = entry.mpvUrl;
        try {
          await invoke("mpv_sub_add", {
            url: entry.mpvUrl,
            lang: entry.lang ?? null,
            title: entry.title ?? null,
            select: entry.selected,
          });
          if (entry.selected) attachedExternalPrimary = true;
        } catch (error) {
          console.warn("[mpv] reload subtitle re-attach failed", error);
        }
      }
      if (snapshot.loadId !== mediaLoadId || !hasActiveFile) return;
      // Restore primary sid before secondary-sid so mpv_sub_add's "auto" flag
      // neither turns subtitles ON when the user had them OFF nor collides with secondary-sid.
      if (snapshot.embeddedSelectedId != null) {
        confirmPrimarySubtitleVisibility(false);
        await invoke("mpv_set_property", {
          name: "sid",
          value: Number(snapshot.embeddedSelectedId) || snapshot.embeddedSelectedId,
        }).catch(() => {});
      } else if (attachedExternalPrimary) {
        confirmPrimarySubtitleVisibility(false);
      } else {
        confirmPrimarySubtitleVisibility(true);
        await invoke("mpv_set_property", { name: "sid", value: "no" }).catch(() => {});
      }
      if (snapshot.loadId !== mediaLoadId || !hasActiveFile) return;
      if (secondaryUrl) {
        const existingSecondary = snap.subtitleTracks.find(
          (t) => t.external && t.externalFilename?.replace(/\\/g, "/") === secondaryUrl,
        );
        if (existingSecondary) {
          secondarySid = existingSecondary.id;
          await invoke("mpv_set_property", {
            name: "secondary-sid",
            value: Number(existingSecondary.id) || existingSecondary.id,
          }).catch(() => {});
        } else {
          pendingReloadSecondaryUrl = secondaryUrl;
        }
      } else if (snapshot.embeddedSecondaryId != null) {
        secondarySid = snapshot.embeddedSecondaryId;
        await invoke("mpv_set_property", {
          name: "secondary-sid",
          value: Number(snapshot.embeddedSecondaryId) || snapshot.embeddedSecondaryId,
        }).catch(() => {});
      }
      if (snapshot.subDelaySec !== 0 && snapshot.loadId === mediaLoadId && hasActiveFile) {
        await invoke("mpv_set_property", {
          name: "sub-delay",
          value: snapshot.subDelaySec,
        }).catch(() => {});
        await invoke("mpv_set_property", {
          name: "secondary-sub-delay",
          value: snapshot.subDelaySec,
        }).catch(() => {});
      }
    } finally {
      if (restoringReloadLoadId === snapshot.loadId) {
        restoringReloadLoadId = null;
      }
    }
  };

  const addSeedSubtitles = async (
    subtitles: PlayerSource["subtitles"],
    expectedLoadId: number,
    skipUrls?: ReadonlySet<string>,
  ) => {
    const orderedSeeds = subtitles ?? [];
    const seedBatch = new PreparedSubtitleSeedBatch(orderedSeeds);
    const metadataBySeed = new Map<(typeof orderedSeeds)[number], ExternalSubtitleMetadata>();
    for (const subtitle of orderedSeeds) {
      if (expectedLoadId !== mediaLoadId) return;
      const originalUrl = subtitle.url;
      if (skipUrls?.has(originalUrl)) continue;
      if (subtitle.trustedSource !== true && !isSafeProviderSubtitleUrl(originalUrl)) continue;
      let mpvUrl = originalUrl;
      let cleanup: (() => void) | null = null;
      let preparedFormat: SubtitleLoadMetadata["format"];
      let preparedCues: SubCue[] | undefined;
      if (/^https?:/i.test(mpvUrl)) {
        try {
          const prepared = await prepareSubtitle({
            url: mpvUrl,
            language: subtitle.lang,
            requestHeaders: subtitleTrackDownloadHeaders(
              undefined,
              mpvUrl,
              subtitle.trustedSource !== true,
            ),
          });
          mpvUrl = prepared.playableUrl;
          cleanup = prepared.cleanup;
          preparedFormat = prepared.format;
          preparedCues = prepared.cues;
        } catch (error) {
          console.warn("[mpv] seed subtitle preparation failed", {
            error: error instanceof Error ? error.name : "unknown",
          });
          continue;
        }
      }
      if (expectedLoadId !== mediaLoadId) {
        cleanup?.();
        return;
      }
      mpvUrl = mpvUrl.replace(/\\/g, "/");
      const externalMetadata: ExternalSubtitleMetadata = {
        url: originalUrl,
        lang: subtitle.lang,
        cues: preparedCues,
        originalUrl,
        format: preparedFormat,
        prepared: cleanup != null,
        autoSelectionEligible: false,
      };
      metadataBySeed.set(subtitle, externalMetadata);
      urlByExternalFilename.set(mpvUrl, externalMetadata);
      try {
        await invoke("mpv_sub_add", {
          url: mpvUrl,
          lang: subtitle.lang ?? null,
          title: null,
          select: false,
        });
        if (expectedLoadId !== mediaLoadId) {
          if (urlByExternalFilename.get(mpvUrl) === externalMetadata) {
            urlByExternalFilename.delete(mpvUrl);
          }
          cleanup?.();
          return;
        }
        if (cleanup) {
          preparedSubtitleCleanups.register(cleanup, expectedLoadId);
        }
        seedBatch.markReady(subtitle);
      } catch {
        if (urlByExternalFilename.get(mpvUrl) === externalMetadata) {
          urlByExternalFilename.delete(mpvUrl);
        }
        cleanup?.();
        /* one unavailable subtitle must not block media startup */
      }
    }
    seedBatch.commit(
      () => expectedLoadId === mediaLoadId,
      (readySeeds) => {
        const readyMetadata = new Set(
          readySeeds
            .map((subtitle) => metadataBySeed.get(subtitle))
            .filter((metadata): metadata is ExternalSubtitleMetadata => metadata != null),
        );
        for (const metadata of readyMetadata) {
          metadata.prepared = true;
          metadata.autoSelectionEligible = true;
        }
        snap.subtitleTracks = snap.subtitleTracks.map((track) => {
          const externalFilename = track.externalFilename?.replace(/\\/g, "/");
          const metadata = externalFilename
            ? urlByExternalFilename.get(externalFilename)
            : undefined;
          return metadata && readyMetadata.has(metadata)
            ? { ...track, prepared: true, autoSelectionEligible: true }
            : track;
        });
        emit();
      },
    );
  };

  const ensureGeometryTracking = async (opts: MpvOptions) => {
    if (!opts.embed || !opts.getEmbedRect || geomKickHandler != null || isLinuxDesktop()) return;

    let lastRect: MpvRect | null = null;
    let frame: number | null = null;
    let active = true;
    let inFlight = false;
    let queued = false;
    let force = false;
    let pendingMove: { rect: MpvRect; commit: () => void } | null = null;
    const schedule = () => {
      if (!active) return;
      queued = true;
      if (inFlight || frame != null) return;
      frame = window.requestAnimationFrame(() => {
        frame = null;
        void tick();
      });
    };
    const tick = async () => {
      if (!active) return;
      if (inFlight) {
        queued = true;
        return;
      }
      inFlight = true;
      queued = false;
      const forced = force;
      force = false;
      const move = pendingMove;
      pendingMove = null;
      try {
        const r = move?.rect ?? (await opts.getEmbedRect!());
        if (!active || !r) return;
        if (
          !forced &&
          lastRect &&
          lastRect.cssLeft === r.cssLeft &&
          lastRect.cssTop === r.cssTop &&
          lastRect.cssWidth === r.cssWidth &&
          lastRect.cssHeight === r.cssHeight &&
          lastRect.cssViewW === r.cssViewW &&
          lastRect.cssViewH === r.cssViewH
        ) {
          move?.commit();
          return;
        }
        await invoke("mpv_set_geometry", { geom: r });
        if (active) {
          lastRect = r;
          move?.commit();
        }
      } catch {
        lastRect = null;
      } finally {
        inFlight = false;
        if (active && queued) void tick();
      }
    };

    // A trailing debounce never runs during a continuous drag. Coalesce frames,
    // with one native write in flight and the latest bounds queued behind it.
    // Dock movement is already batched by useDockDrag. Send its new bounds in
    // that same frame instead of making native video trail the chrome by a frame.
    geomKickHandler = () => {
      void tick();
    };
    moveEmbeddedSurface = (rect, commit) => {
      if (!active) return false;
      pendingMove = { rect, commit };
      void tick();
      return true;
    };
    geomForceHandler = () => {
      force = true;
      schedule();
    };
    stopGeometryTracking = () => {
      active = false;
      queued = false;
      pendingMove = null;
      moveEmbeddedSurface = undefined;
      if (frame != null) window.cancelAnimationFrame(frame);
      frame = null;
    };
    window.addEventListener("resize", geomKickHandler);
    window.addEventListener("harbor:mpv-refresh-geom", geomKickHandler);
    window.addEventListener("harbor:mpv-force-geom", geomForceHandler);
    if (host && typeof ResizeObserver !== "undefined") {
      try {
        geomResizeObserver = new ResizeObserver(schedule);
        geomResizeObserver.observe(host);
      } catch {
        /* noop */
      }
    }
    try {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      const win = getCurrentWindow();
      const unResized = await win.onResized(() => geomForceHandler?.());
      const unMoved = await win.onMoved(() => geomForceHandler?.());
      if (!active) {
        unResized();
        unMoved();
        return;
      }
      geomTauriUnlisten.push(makeSafeTauriUnlisten(unResized), makeSafeTauriUnlisten(unMoved));
    } catch {
      /* noop */
    }

    // A retained Windows mpv child was hidden when the previous player view
    // unmounted. Reapplying geometry also makes that native surface visible.
    await tick();
  };

  const handleSvpFilterFailure = () => {
    if (svpFilterFailed) return;
    if (!(mpvOptions?.extraOptions ?? "").includes("vapoursynth")) return;
    svpFilterFailed = true;
    invoke("mpv_command", { cmd: ["vf", "remove", "@harbor-svp"] }).catch(() => {});
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("harbor:svp-failed"));
    }
  };

  const emit = () => {
    const next: PlayerSnapshot = { ...snap };
    listeners.forEach((l) => l(next));
  };

  // mpv's WASAPI output re-roots to the OS default audio device via its own
  // hotplug notification. For device-topology changes (e.g. HDMI <-> Bluetooth,
  // which differ in sample rate and format) that internal reload is unreliable
  // and can leave audio routed to a now-unavailable endpoint, producing silence
  // until the stream is restarted. When `audio-device-list` changes (mpv fires
  // a property-change on every hotplug / default-device switch) we re-assert the
  // device and force an `ao-reload`, which re-initializes the audio output onto
  // the current default device — the same re-init a stream restart performs.
  //
  // After screensaver / system sleep, Windows can release the WASAPI endpoint
  // without firing a hotplug event, leaving mpv with a stale device ID.  The
  // `visibilitychange` listener below catches that case: when the app becomes
  // visible again we schedule the same device re-assertion + ao-reload and
  // re-select whichever audio track was active before the failure.
  let audioDeviceReloadTimer: number | null = null;
  const scheduleAudioDeviceReload = () => {
    if (!isWindowsDesktop()) return;
    if (!mpvStarted) return;
    if (snap.status !== "playing" && snap.status !== "paused") return;
    if (audioDeviceReloadTimer != null) window.clearTimeout(audioDeviceReloadTimer);
    audioDeviceReloadTimer = window.setTimeout(() => {
      audioDeviceReloadTimer = null;
      void (async () => {
        // Remember the selected audio track so we can restore it after the
        // output reload deselects it (mpv drops the track on ao init failure).
        const prevAid = snap.audioTracks.find((t) => t.selected)?.id ?? null;
        await applyAudioDevice(appliedAudioDevice ?? "auto").catch(() => {});
        await invoke("mpv_command", { cmd: ["ao-reload"] }).catch(() => {});
        if (prevAid) {
          await invoke("mpv_set_property", { name: "aid", value: prevAid }).catch(() => {});
        }
      })();
    }, 300);
  };

  // After screensaver / system sleep Windows may silently release the WASAPI
  // audio endpoint without firing a device-list hotplug event.  When the app
  // becomes visible again we schedule an audio output reload so mpv re-binds
  // to the current default device and restores audio.
  const onVisibilityRestore = () => {
    if (document.visibilityState !== "visible") return;
    scheduleAudioDeviceReload();
  };
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityRestore);
  }

  // A Windows screensaver paints over the window without hiding the document,
  // so `visibilitychange` never fires for it. Dismissing the screensaver does
  // return activation to the app window, so a refocus after a long absence is
  // the wake signal here. The absence gate keeps ordinary alt-tab returns
  // from paying for an `ao-reload` they don't need.
  const FOCUS_RELOAD_MIN_ABSENT_MS = 60_000;
  let lastWindowBlur = Date.now();
  const onWindowBlur = () => {
    lastWindowBlur = Date.now();
  };
  const onWindowFocusRestore = () => {
    if (Date.now() - lastWindowBlur < FOCUS_RELOAD_MIN_ABSENT_MS) return;
    if (snap.status === "playing") return;
    scheduleAudioDeviceReload();
  };
  if (typeof window !== "undefined") {
    window.addEventListener("blur", onWindowBlur);
    window.addEventListener("focus", onWindowFocusRestore);
  }

  const handleEvent = (raw: MpvEvent) => {
    if (raw.event === "log") {
      const prefix = String((raw as { prefix?: unknown }).prefix ?? "");
      const level = String((raw as { level?: unknown }).level ?? "");
      const text = String((raw as { text?: unknown }).text ?? "");
      if (
        text.includes("Creating filter 'vapoursynth' failed") ||
        (prefix.includes("vapoursynth") && (level === "fatal" || level === "error"))
      ) {
        handleSvpFilterFailure();
      }
      return;
    }
    if (raw.event === "player-failure") {
      awaitingFileLoaded = false;
      hasActiveFile = false;
      pendingReloadSubtitles = null;
      lastReloadSnapshot = null;
      restoringReloadLoadId = null;
      pendingReloadSecondaryUrl = null;
      lastRequestedSeek = null;
      lastRequestedAudioId = null;
      const reason = String((raw as { reason?: unknown }).reason ?? "");
      snap = mpvFailureSnapshot(snap, reason);
      snap.buffering = false;
      snap.firstFrameReady = false;
      snap.durationSec = 0;
      snap.positionSec = 0;
      snap.bufferedSec = 0;
      lastCachedEnd = null;
      lastSeekableRanges = [];
      mediaRevision += 1;
      invalidateSubtitleSelections();
      clearPreparedSubtitles();
      void rateController.reset({ restoreNative: false });
      expectedRate = null;
      expectedRateSettleUntil = 0;
      snap.rate = 1;
      mpvStarted = false;
      finishPlaybackTrace(activeTraceId, "failed");
      activeTraceId = null;
      invoke("mpv_stop").catch(() => {});
      emit();
    } else if (raw.event === "property-change") {
      const name = raw.name;
      const data = raw.data;
      if (name === "pause" && typeof data === "boolean") {
        observedPaused = data;
      }
      if (
        awaitingFileLoaded &&
        (name === "time-pos" || name === "duration" || name === "pause" || name === "eof-reached")
      ) {
        return;
      }
      if (name === "time-pos" && typeof data === "number") {
        snap.positionSec = data;
        if (
          hasActiveFile &&
          !awaitingFileLoaded &&
          lastRequestedSeek &&
          Math.abs(data - lastRequestedSeek.sec) <= 2.0
        ) {
          lastRequestedSeek = null;
        }
        if (lastSeekableRanges.length > 0 || lastCachedEnd != null) {
          snap.bufferedSec = computeBufferedSec(data);
        }
      }
      if (name === "path" && typeof data === "string") observedMediaPath = data;
      if (name === "duration" && typeof data === "number") snap.durationSec = data;
      if (name === "pause" && typeof data === "boolean") {
        observedPaused = data;
        // Never allow pause property changes on an idle/dead mpv instance to resurrect
        // error/ended status back into active playback.
        if (hasActiveFile && snap.status !== "error" && snap.status !== "ended") {
          snap.status = data ? "paused" : "playing";
        }
      }
      if (name === "eof-reached" && data === true) snap.status = "ended";
      if (name === "volume" && typeof data === "number") snap.volume = data / 100;
      if (name === "mute" && typeof data === "boolean") snap.muted = data;
      if (
        name === "speed" &&
        typeof data === "number" &&
        Number.isFinite(data) &&
        !rateController.isBusy()
      ) {
        const now = Date.now();
        if (expectedRate !== null) {
          if (Math.abs(data - expectedRate) <= 0.005 || now >= expectedRateSettleUntil) {
            snap.rate = data;
            expectedRate = null;
            expectedRateSettleUntil = 0;
          }
        } else {
          snap.rate = data;
        }
      }
      if (name === "audio-device-list") scheduleAudioDeviceReload();
      if (name === "track-list" && Array.isArray(data)) {
        const list = data as Array<Record<string, unknown>>;
        pendingTracks["track-list"] = list;
        const audio: TrackInfo[] = [];
        const subs: TrackInfo[] = [];
        for (const t of list) {
          const type = String(t.type ?? "");
          const id = String(t.id ?? "");
          const lang = (t.lang ?? t.language) as string | undefined;
          const title = t.title as string | undefined;
          const codecDesc =
            (t["codec-desc"] as string | undefined) || (t.codec as string | undefined);
          const channels = t["demux-channels"] as string | undefined;
          const channelCount =
            typeof t["demux-channel-count"] === "number"
              ? (t["demux-channel-count"] as number)
              : undefined;
          const external = t.external === true;
          const externalFilename = t["external-filename"] as string | undefined;
          const forced = t.forced === true;
          const isDefault = t.default === true;
          const hearingImpaired = t["hearing-impaired"] === true;
          const mainSelection =
            typeof t["main-selection"] === "number" ? (t["main-selection"] as number) : null;
          const isSecondary =
            type === "sub" &&
            t.selected === true &&
            (mainSelection === 1 || (mainSelection == null && id === secondarySid));
          const selected = t.selected === true && !isSecondary;
          const codec = codecDesc ? codecDesc.toUpperCase() : undefined;
          const baseLabel = title || lang || `${type} ${id}`;
          const tags: string[] = [];
          if (codec) tags.push(codec);
          if (type === "audio" && channels) tags.push(channels);
          if (forced) tags.push("Forced");
          if (hearingImpaired) tags.push("SDH");
          if (external) tags.push("External");
          const label = tags.length > 0 ? `${baseLabel} · ${tags.join(" · ")}` : baseLabel;
          const extMeta =
            external && externalFilename
              ? urlByExternalFilename.get(externalFilename.replace(/\\/g, "/"))
              : undefined;
          const info: TrackInfo = {
            id,
            label,
            // A prepared file can lose (or mis-detect) the provider's language.
            lang: extMeta?.lang || lang,
            kind: type === "audio" ? "audio" : "subtitle",
            selected,
            codec,
            channels,
            channelCount,
            title: extMeta?.title || title,
            external,
            prepared: extMeta?.prepared,
            autoSelectionEligible: extMeta?.autoSelectionEligible,
            externalFilename,
            forced: forced || extMeta?.forced === true,
            default: isDefault,
            hearingImpaired: hearingImpaired || extMeta?.hearingImpaired === true,
            secondary: isSecondary,
            url: external && externalFilename ? extMeta?.url : undefined,
            originalUrl: extMeta?.originalUrl,
            downloadAuth: extMeta?.downloadAuth,
            format: extMeta?.format,
            release: extMeta?.release,
            provider: extMeta?.provider,
            providerDerived: extMeta?.providerDerived,
            localTrusted: extMeta?.localTrusted,
            fps: extMeta?.fps,
            downloads: extMeta?.downloads,
            author: extMeta?.author,
            uploadedAt: extMeta?.uploadedAt,
            rating: extMeta?.rating,
            productionType: extMeta?.productionType,
            releaseType: extMeta?.releaseType,
            foreignOnly: extMeta?.foreignOnly,
            machineTranslated: extMeta?.machineTranslated,
            fromTrusted: extMeta?.fromTrusted,
            providerMatch: extMeta?.providerMatch,
            timingStatus: extMeta?.timingStatus,
            timingMeasurementStatus: extMeta?.timingMeasurementStatus,
            matchExplanation: extMeta?.matchExplanation,
            matchScore: extMeta?.matchScore,
            matchConfidence: extMeta?.matchConfidence,
            matchReasons: extMeta?.matchReasons,
            subId: extMeta?.subId,
            autoSynced: extMeta?.autoSynced,
          };
          if (type === "audio") audio.push(info);
          else if (type === "sub") subs.push(info);
        }
        snap.audioTracks = audio;
        if (
          lastRequestedAudioId != null &&
          audio.some((t) => t.selected && t.id === lastRequestedAudioId)
        ) {
          lastRequestedAudioId = null;
        }
        snap.subtitleTracks = subs;
        // Do not wipe lastReloadSnapshot on the initial embedded-only track-list that
        // arrives before restoreReloadSubtitles finishes attaching external tracks.
        if (
          lastReloadSnapshot &&
          pendingReloadSubtitles == null &&
          restoringReloadLoadId !== mediaLoadId &&
          (lastReloadSnapshot.snapshot.externalTracks.length === 0 || subs.some((t) => t.external))
        ) {
          lastReloadSnapshot = null;
        }
        confirmPrimarySubtitleVisibility(!subs.some((track) => track.selected));
        if (pendingReloadSecondaryUrl && hasActiveFile) {
          let match: TrackInfo | undefined;
          for (let i = subs.length - 1; i >= 0; i--) {
            const t = subs[i]!;
            if (
              t.external &&
              t.externalFilename?.replace(/\\/g, "/") === pendingReloadSecondaryUrl
            ) {
              match = t;
              break;
            }
          }
          if (match) {
            pendingReloadSecondaryUrl = null;
            secondarySid = match.id;
            invoke("mpv_set_property", {
              name: "secondary-sid",
              value: Number(match.id) || match.id,
            }).catch(() => {});
          }
        }
      }
      if (name === "sub-delay" && typeof data === "number") snap.subDelaySec = data;
      if (name === "audio-delay" && typeof data === "number") snap.audioDelaySec = data;
      if (name === "sub-text") {
        snap.subText = !primarySubtitleOff && typeof data === "string" ? data : "";
      }
      if (name === "sub-start") {
        snap.subStartSec = !primarySubtitleOff && typeof data === "number" ? data : 0;
      }
      if (name === "secondary-sub-text") {
        snap.secondarySubText = typeof data === "string" ? data : "";
      }
      if (name === "dwidth" && typeof data === "number") snap.videoWidth = data;
      if (name === "dheight" && typeof data === "number") snap.videoHeight = data;
      if (name === "video-params/gamma" && typeof data === "string" && data) snap.hdrGamma = data;
      if (name === "demuxer-cache-state" && data && typeof data === "object") {
        const state = data as Record<string, unknown>;
        const rawRanges = Array.isArray(state["seekable-ranges"])
          ? (state["seekable-ranges"] as Array<Record<string, unknown>>)
          : null;
        const cacheEnd = typeof state["cache-end"] === "number" ? state["cache-end"] : null;
        if (rawRanges) {
          const parsed = rawRanges
            .map((r) => ({
              start: typeof r.start === "number" ? r.start : 0,
              end: typeof r.end === "number" ? r.end : 0,
            }))
            .filter((r) => r.end >= r.start);
          if (parsed.length > 0 || lastSeekableRanges.length === 0) {
            lastSeekableRanges = parsed;
          }
        }
        if (typeof cacheEnd === "number" && cacheEnd >= 0) {
          lastCachedEnd = cacheEnd;
        }
        if (lastSeekableRanges.length > 0 || lastCachedEnd != null) {
          snap.bufferedSec = computeBufferedSec(snap.positionSec);
        }
      }
      if (name === "demuxer-cache-duration" && typeof data === "number") {
        if (lastSeekableRanges.length === 0 && lastCachedEnd == null) {
          snap.bufferedSec = data;
        }
      }
      if (name === "paused-for-cache" && typeof data === "boolean") snap.buffering = data;
      if (name === "af") {
        const repr = typeof data === "string" ? data : JSON.stringify(data ?? "");
        snap.audioNormalize = repr.includes("dynaudnorm");
      }
      if (name === "chapter-list" && Array.isArray(data)) {
        const list = data as Array<Record<string, unknown>>;
        snap.chapters = list
          .map((c) => ({
            title: typeof c.title === "string" ? c.title : "",
            startSec: typeof c.time === "number" ? c.time : 0,
          }))
          .filter((c) => Number.isFinite(c.startSec) && c.startSec >= 0)
          .sort((a, b) => a.startSec - b.startSec);
      }
      emit();
    } else if (raw.event === "end-file") {
      const reason = (raw as { reason?: string }).reason?.toLowerCase();
      if (reason === "stop" || reason === "quit" || reason === "redirect") return;
      if (Date.now() < suppressEndFileUntil) return;
      // Ignore a stale EOF left over from the previous file while loadfile is still opening
      // the new URL; fast load errors (reason === "error") must always surface immediately.
      if (awaitingFileLoaded && reason === "eof") return;
      hasActiveFile = false;
      snap.buffering = false;
      if (reason && reason !== "eof") {
        snap.status = "error";
        snap.errorCode = "decode";
        snap.errorMessage = `mpv ended playback: ${reason}`;
        snap.firstFrameReady = false;
        snap.durationSec = 0;
        snap.positionSec = 0;
        snap.bufferedSec = 0;
        lastCachedEnd = null;
        lastSeekableRanges = [];
      } else {
        snap.status = "ended";
      }
      emit();
    } else if (raw.event === "file-loaded") {
      awaitingFileLoaded = false;
      hasActiveFile = true;
      markPlaybackTrace(activeTraceId, "file-loaded");
      snap.status = observedPaused === true ? "paused" : "playing";
      snap.errorCode = null;
      snap.errorMessage = null;
      if (pendingReloadSubtitles && pendingReloadSubtitles.loadId === mediaLoadId) {
        const toRestore = pendingReloadSubtitles;
        pendingReloadSubtitles = null;
        void restoreReloadSubtitles(toRestore);
      }
      emit();
    } else if (raw.event === "playback-restart") {
      awaitingFileLoaded = false;
      if (
        expectedMediaPath &&
        observedMediaPath &&
        normalizeMediaPath(expectedMediaPath) !== normalizeMediaPath(observedMediaPath)
      ) {
        return;
      }
      hasActiveFile = true;
      snap.status = observedPaused === true ? "paused" : "playing";
      snap.buffering = false; // Playback recovered, including when the user remains paused.
      snap.firstFrameReady = true;
      if (currentIsLive === false && currentStartupProfile && steadyBufferLoadId !== mediaLoadId) {
        steadyBufferLoadId = mediaLoadId;
        const profile = currentStartupProfile;
        void applyDefaultVodBufferPhase(profile, "steady");
      }
      markPlaybackTrace(activeTraceId, "first-frame");
      finishPlaybackTrace(activeTraceId, "ready");
      activeTraceId = null;
      snap.errorCode = null;
      snap.errorMessage = null;
      emit();
    }
  };

  return {
    moveEmbeddedSurface: (rect, commit) => moveEmbeddedSurface?.(rect, commit) ?? false,
    attach(h) {
      host = h;
      const embed = mpvOptions?.embed === true;
      const placeholder = document.createElement("div");
      placeholder.style.width = "100%";
      placeholder.style.height = "100%";
      if (embed) {
        placeholder.style.background = "transparent";
      } else {
        placeholder.style.background = "black";
        placeholder.style.display = "flex";
        placeholder.style.alignItems = "center";
        placeholder.style.justifyContent = "center";
        placeholder.style.color = "rgba(255,255,255,0.45)";
        placeholder.style.fontFamily = "Inter, system-ui, sans-serif";
        placeholder.style.fontSize = "13px";
        placeholder.textContent = "mpv plays in its own window. Controls remain here.";
      }
      h.appendChild(placeholder);
    },
    detach() {
      if (host) {
        while (host.firstChild) host.removeChild(host.firstChild);
      }
      host = null;
    },
    async load(src: PlayerSource) {
      const activeLoadId = ++mediaLoadId;
      if (activeTraceId && activeTraceId !== src.traceId) {
        finishPlaybackTrace(activeTraceId, "replaced");
      }
      activeTraceId = src.traceId ?? null;
      markPlaybackTrace(activeTraceId, "bridge-load");
      if (retainedMpvRelease) await retainedMpvRelease;
      const nextIsLive = src.isLive === true;
      const nextStartupProfile =
        src.startupProfile ?? currentStartupProfile ?? retainedMpv?.startupProfile ?? "standard";
      const reuseConfigKey = mpvReuseConfigKey(mpvOptions, hdrToSdr);
      const canRetain = isWindowsDesktop() && mpvOptions?.embed === true;
      if (
        !mpvStarted &&
        canRetain &&
        retainedMpv?.configKey === reuseConfigKey &&
        retainedMpv.isLive === nextIsLive
      ) {
        mpvStarted = true;
        lastAppliedAf = null;
        applyAudioFilters();
        currentIsLive = nextIsLive;
        currentStartupProfile = nextStartupProfile;
        retainedMpv = null;
      } else if (mpvStarted && currentIsLive != null && currentIsLive !== nextIsLive) {
        mpvStarted = false;
      }
      const normalizedNextUrl = normalizeMediaPath(src.url);
      const isSameUrl =
        expectedMediaPath != null && normalizeMediaPath(expectedMediaPath) === normalizedNextUrl;
      const shouldPreserveSubs = src.preserveSubtitles === true && isSameUrl;
      if (!isSameUrl) {
        lastReloadSnapshot = null;
        lastRequestedAudioId = null;
      }
      restoringReloadLoadId = null;
      pendingReloadSecondaryUrl = null;
      if (shouldPreserveSubs) {
        const externalTracks: ReloadSubtitleEntry[] = [];
        for (const t of snap.subtitleTracks) {
          if (!t.external || !t.externalFilename) continue;
          const mpvUrl = t.externalFilename.replace(/\\/g, "/");
          const existingMeta = urlByExternalFilename.get(mpvUrl);
          const meta: ExternalSubtitleMetadata = existingMeta ?? {
            url: t.url ?? t.originalUrl ?? mpvUrl,
            lang: t.lang,
            title: t.title,
            originalUrl: t.originalUrl ?? t.url ?? mpvUrl,
            downloadAuth: t.downloadAuth,
            format: t.format,
            release: t.release,
            provider: t.provider,
            providerDerived: t.providerDerived,
            localTrusted: t.localTrusted,
            fps: t.fps,
            downloads: t.downloads,
            author: t.author,
            uploadedAt: t.uploadedAt,
            rating: t.rating,
            productionType: t.productionType,
            releaseType: t.releaseType,
            hearingImpaired: t.hearingImpaired,
            forced: t.forced,
            foreignOnly: t.foreignOnly,
            machineTranslated: t.machineTranslated,
            fromTrusted: t.fromTrusted,
            providerMatch: t.providerMatch,
            timingStatus: t.timingStatus,
            timingMeasurementStatus: t.timingMeasurementStatus,
            matchExplanation: t.matchExplanation,
            prepared: t.prepared,
            autoSelectionEligible: t.autoSelectionEligible,
            matchScore: t.matchScore,
            matchConfidence: t.matchConfidence,
            matchReasons: t.matchReasons,
            subId: t.subId,
            autoSynced: t.autoSynced,
          };
          externalTracks.push({
            mpvUrl,
            meta,
            lang: meta.lang ?? t.lang,
            title: meta.title ?? t.title,
            selected: t.selected === true,
            secondary: t.secondary === true,
          });
        }
        const embeddedSelectedId =
          snap.subtitleTracks.find((t) => !t.external && t.selected)?.id ?? null;
        const embeddedSecondaryId =
          snap.subtitleTracks.find((t) => !t.external && t.secondary)?.id ?? null;
        const subtitlesManuallyOff =
          primarySubtitleOff && mainSubtitleSelection.currentOrigin(mediaRevision) === "manual";
        const selectedAudioId =
          lastRequestedAudioId ?? snap.audioTracks.find((t) => t.selected)?.id ?? null;
        const subDelaySec = Number.isFinite(snap.subDelaySec) ? snap.subDelaySec : 0;
        const prevSnap =
          lastReloadSnapshot && lastReloadSnapshot.url === normalizedNextUrl
            ? lastReloadSnapshot.snapshot
            : null;
        if (prevSnap && snap.subtitleTracks.length === 0 && snap.audioTracks.length === 0) {
          pendingReloadSubtitles = {
            ...prevSnap,
            loadId: activeLoadId,
            selectedAudioId: lastRequestedAudioId ?? prevSnap.selectedAudioId,
          };
          lastReloadSnapshot = { url: normalizedNextUrl, snapshot: pendingReloadSubtitles };
        } else {
          const carriedExternal =
            externalTracks.length > 0 ? externalTracks : (prevSnap?.externalTracks ?? []);
          const mergedEmbeddedSelectedId =
            embeddedSelectedId ??
            (externalTracks.length === 0 ? (prevSnap?.embeddedSelectedId ?? null) : null);
          const mergedEmbeddedSecondaryId =
            embeddedSecondaryId ??
            (externalTracks.length === 0 ? (prevSnap?.embeddedSecondaryId ?? null) : null);
          const mergedSubtitlesManuallyOff =
            subtitlesManuallyOff ||
            (externalTracks.length === 0 && (prevSnap?.subtitlesManuallyOff ?? false));
          const mergedSubDelaySec = subDelaySec !== 0 ? subDelaySec : (prevSnap?.subDelaySec ?? 0);
          const mergedAudioId = selectedAudioId ?? prevSnap?.selectedAudioId ?? null;
          pendingReloadSubtitles =
            carriedExternal.length > 0 ||
            mergedEmbeddedSelectedId != null ||
            mergedEmbeddedSecondaryId != null ||
            mergedSubtitlesManuallyOff ||
            mergedAudioId != null ||
            mergedSubDelaySec !== 0
              ? {
                  loadId: activeLoadId,
                  externalTracks: carriedExternal,
                  embeddedSelectedId: mergedEmbeddedSelectedId,
                  embeddedSecondaryId: mergedEmbeddedSecondaryId,
                  subtitlesManuallyOff: mergedSubtitlesManuallyOff,
                  selectedAudioId: mergedAudioId,
                  subDelaySec: mergedSubDelaySec,
                }
              : null;
          lastReloadSnapshot = pendingReloadSubtitles
            ? { url: normalizedNextUrl, snapshot: pendingReloadSubtitles }
            : null;
        }
      } else {
        pendingReloadSubtitles = null;
      }
      const preserveExternalCleanups =
        pendingReloadSubtitles != null && pendingReloadSubtitles.externalTracks.length > 0;
      const preservedSubtitleUrls = new Set<string>();
      for (const entry of pendingReloadSubtitles?.externalTracks ?? []) {
        preservedSubtitleUrls.add(entry.mpvUrl);
        if (entry.meta.url) preservedSubtitleUrls.add(entry.meta.url);
        if (entry.meta.originalUrl) preservedSubtitleUrls.add(entry.meta.originalUrl);
      }
      lastRequestedSeek = null;
      expectedMediaPath = src.url;
      mediaRevision += 1;
      invalidateSubtitleSelections();
      svpFilterFailed = false;
      hasActiveFile = false;
      awaitingFileLoaded = true;
      snap.status = "loading";
      snap.errorCode = null;
      snap.errorMessage = null;
      snap.audioTracks = [];
      snap.subtitleTracks = [];
      primarySubtitleOff = false;
      snap.subText = "";
      snap.subStartSec = 0;
      snap.secondarySubText = "";
      secondarySid = null;
      snap.positionSec = 0;
      snap.durationSec = 0;
      snap.videoWidth = 0;
      snap.videoHeight = 0;
      lastCachedEnd = null;
      lastSeekableRanges = [];
      snap.bufferedSec = 0;
      snap.buffering = false;
      snap.firstFrameReady = false;
      snap.hdrGamma = "";
      pendingTracks = {};
      urlByExternalFilename.clear();
      emit();
      try {
        const speedReset = await rateController.reset({
          restoreNative: mpvStarted,
          resetSpeedToOne: false,
        });
        if (speedReset) {
          snap.rate = 1;
        }
        expectedRate = null;
        expectedRateSettleUntil = 0;
        await resetSubtitleFpsBeforeMpvTransition();
      } catch (error) {
        console.warn(
          "[mpv] could not reset subtitle FPS before loading media; recreating the mpv session",
          error,
        );
        markMpvSubtitleFpsSessionRecreated();
        mpvStarted = false;
      }
      if (!unlistenEvent) {
        unlistenEvent = makeSafeTauriUnlisten(
          await listen<MpvEvent>("mpv://event", (ev) => handleEvent(ev.payload)),
        );
      }
      if (!unlistenLog) {
        unlistenLog = makeSafeTauriUnlisten(await listen<string>("mpv://log", () => {}));
      }
      try {
        const opts = mpvOptions ?? { anime4k: false, hdrToSdr: true };
        if (mpvStarted) {
          try {
            suppressEndFileUntil = Date.now() + 1500;
            await invoke("mpv_command", { cmd: ["stop"] });
            secondarySid = null;
            await Promise.all([
              invoke("mpv_set_property", { name: "sid", value: "no" }),
              invoke("mpv_set_property", { name: "secondary-sid", value: "no" }),
            ]);
            if (!nextIsLive) {
              await applyDefaultVodBufferPhase(nextStartupProfile, "startup");
            }
            await applyHeaderProps(src.headers);
            const startAt =
              typeof src.startAtSec === "number" && src.startAtSec > 0 ? src.startAtSec : 0;
            await invoke("mpv_set_property", {
              name: "start",
              value: startAt > 0 ? String(startAt) : "0",
            }).catch(() => {});
            const cmd: Array<string | number> = [
              "loadfile",
              src.url,
              "replace",
              0,
              `start=${startAt}`,
            ];
            // Only suppress end-file events emitted by the stop command above, never fast
            // load failures (e.g. HTTP 403/404) from the incoming loadfile request.
            suppressEndFileUntil = 0;
            await invoke("mpv_command", { cmd });
            if (preserveExternalCleanups) {
              preparedSubtitleCleanups.promoteBefore(activeLoadId);
            } else {
              preparedSubtitleCleanups.clearBefore(activeLoadId);
            }
            currentIsLive = nextIsLive;
            currentStartupProfile = nextStartupProfile;
            markPlaybackTrace(activeTraceId, "loadfile-accepted");
            await invoke("mpv_restore_media_surface");
            await ensureGeometryTracking(opts);
            void addSeedSubtitles(src.subtitles, activeLoadId, preservedSubtitleUrls);
            window.dispatchEvent(new Event("harbor:mpv-refresh-geom"));
            return;
          } catch (err) {
            console.warn("[mpv] loadfile reload failed, falling back to recreate", err);
            suppressEndFileUntil = 0;
            mpvStarted = false;
          }
        }
        suppressEndFileUntil = 0;
        retainedMpv = null;
        await invoke("mpv_start", {
          args: {
            url: src.url,
            startAtSec: src.startAtSec ?? null,
            subtitles: [],
            anime4k: opts.anime4k,
            hdrToSdr,
            rtxHdr: opts.rtxHdr === true,
            rtxVsr: opts.rtxVsr === true,
            embed: opts.embed === true,
            anime4kShaders: opts.anime4kShaders ?? [],
            d3d11Flip: opts.d3d11Flip === true,
            macEdr: opts.macEdr === true,
            isLive: src.isLive === true,
            fullDownload: opts.fullDownload === true,
            startupProfile: nextStartupProfile,
            headers: src.headers ?? null,
            renderer: opts.renderer ?? "gpu-next",
            forceYuv420p: opts.forceYuv420p === true,
            extraOptions: opts.extraOptions || undefined,
            separateDisplay: opts.embed === true ? null : (opts.separateDisplay ?? null),
            separateCoverTaskbar: opts.separateCoverTaskbar ?? true,
          },
        });
        if (preserveExternalCleanups) {
          preparedSubtitleCleanups.promoteBefore(activeLoadId);
        } else {
          preparedSubtitleCleanups.clearBefore(activeLoadId);
        }
        markPlaybackTrace(activeTraceId, "loadfile-accepted");
        mpvStarted = true;
        resetSubStyleCache();
        lastAppliedAf = "";
        applyAudioFilters();
        currentIsLive = nextIsLive;
        currentStartupProfile = nextStartupProfile;
        void addSeedSubtitles(src.subtitles, activeLoadId, preservedSubtitleUrls);
        if (opts.embed) {
          await invoke("mpv_set_property", { name: "sub-visibility", value: false }).catch(
            () => {},
          );
        }
        await ensureGeometryTracking(opts);
      } catch (e) {
        finishPlaybackTrace(activeTraceId, "failed");
        activeTraceId = null;
        snap.status = "error";
        snap.errorCode = "source";
        snap.errorMessage = e instanceof Error ? e.message : String(e);
        emit();
      }
    },
    async play() {
      observedPaused = false;
      await invoke("mpv_set_property", { name: "pause", value: false }).catch(() => {});
    },
    pause() {
      observedPaused = true;
      invoke("mpv_set_property", { name: "pause", value: true }).catch(() => {});
    },
    seek(sec, precision: PlayerSeekPrecision = "exact") {
      lastRequestedSeek = { sec, at: Date.now() };
      snap.subText = "";
      snap.subStartSec = 0;
      snap.secondarySubText = "";
      emit();
      const flags = precision === "keyframes" ? "absolute+keyframes" : "absolute+exact";
      invoke("mpv_command", { cmd: ["seek", sec, flags] }).catch(() => {});
    },
    getLastSeekTarget() {
      return lastRequestedSeek;
    },
    frameStep(dir) {
      invoke("mpv_command", { cmd: [dir > 0 ? "frame-step" : "frame-back-step"] }).catch(() => {});
    },
    setVolume(v) {
      snap.volume = v;
      if (v > 0) snap.muted = false;
      emit();
      invoke("mpv_set_property", { name: "volume", value: Math.round(v * 100) }).catch(() => {});
    },
    setMuted(m) {
      snap.muted = m;
      emit();
      invoke("mpv_set_property", { name: "mute", value: m }).catch(() => {});
    },
    setRate(r, options) {
      snap.rate = r;
      expectedRate = r;
      expectedRateSettleUntil = Date.now() + 600;
      emit();
      void rateController.setRate(r, options).finally(() => {
        if (expectedRate === r) {
          expectedRateSettleUntil = Date.now() + 600;
        }
      });
    },
    setAudioTrack(id) {
      lastRequestedAudioId = id;
      invoke("mpv_set_property", { name: "aid", value: Number(id) || id }).catch(() => {});
    },
    canAutoSelectSubtitle: () => mainSubtitleSelection.canAutoSelect(mediaRevision),
    getSubtitleSelectionOrigin: () => mainSubtitleSelection.currentOrigin(mediaRevision),
    setSubtitleTrack(id, origin = "manual") {
      if (!mainSubtitleSelection.claim(mediaRevision, origin)) return;
      const requestMediaRevision = mediaRevision;
      mainSubtitleSelection.begin(
        requestMediaRevision,
        id ?? "__harbor-subtitles-off__",
        snap.subtitleTracks.find((track) => track.selected)?.id ?? null,
      );
      if (pendingSubtitlePick?.id === id && pendingSubtitlePick.origin === origin) return;
      const pick = { id, origin };
      pendingSubtitlePick = pick;
      const canCommit = () =>
        requestMediaRevision === mediaRevision &&
        (origin === "manual" || mainSubtitleSelection.canAutoSelect(mediaRevision));
      void enqueueSubtitleTransition(async () => {
        if (!canCommit()) return;
        await resetSubtitleFpsBeforeMpvTransition();
        if (!canCommit()) return;
        await invoke("mpv_set_property", {
          name: "sid",
          value: id == null ? "no" : Number(id) || id,
        });
        if (requestMediaRevision !== mediaRevision) return;
        const selectedSid = await invoke<string | number | boolean>("mpv_get_property", {
          name: "sid",
        });
        if (requestMediaRevision !== mediaRevision) return;
        confirmPrimarySubtitleVisibility(
          selectedSid === false ||
            selectedSid === "no" ||
            selectedSid === "" ||
            selectedSid == null,
        );
        snap.subtitleTracks = snap.subtitleTracks.map((track) => ({
          ...track,
          selected: track.id === String(selectedSid),
        }));
        emit();
      })
        .catch((error) => {
          if (requestMediaRevision === mediaRevision) {
            console.warn("[mpv] could not select a subtitle after resetting subtitle FPS", error);
            window.dispatchEvent(new Event(SUBTITLE_FPS_TRANSITION_FAILED_EVENT));
          }
        })
        .finally(() => {
          if (pendingSubtitlePick === pick) pendingSubtitlePick = null;
        });
    },
    setSecondarySubtitleTrack(id) {
      pendingReloadSecondaryUrl = null;
      const requestMediaRevision = mediaRevision;
      const previousSecondarySid = secondarySid;
      const request = secondarySubtitleSelection.begin(
        requestMediaRevision,
        id ?? "__harbor-secondary-subtitles-off__",
        previousSecondarySid,
      );
      snap.secondarySubText = "";
      emit();
      void enqueueSubtitleTransition(async () => {
        if (requestMediaRevision !== mediaRevision) return;
        await resetSubtitleFpsBeforeMpvTransition();
        if (requestMediaRevision !== mediaRevision) return;
        secondarySid = id;
        try {
          await invoke("mpv_set_property", {
            name: "secondary-sid",
            value: id == null ? "no" : Number(id) || id,
          });
        } catch (error) {
          if (secondarySubtitleSelection.isCurrent(request, mediaRevision)) {
            secondarySid = previousSecondarySid;
          }
          throw error;
        }
      }).catch((error) => {
        if (secondarySubtitleSelection.isCurrent(request, mediaRevision)) {
          console.warn(
            "[mpv] could not select a secondary subtitle after resetting subtitle FPS",
            error,
          );
          window.dispatchEvent(new Event(SUBTITLE_FPS_TRANSITION_FAILED_EVENT));
        }
      });
    },
    setSubVisible(on) {
      invoke("mpv_set_property", { name: "sub-visibility", value: on }).catch(() => {});
    },
    setSubDelay(sec) {
      invoke("mpv_set_property", { name: "sub-delay", value: sec }).catch(() => {});
      invoke("mpv_set_property", { name: "secondary-sub-delay", value: sec }).catch(() => {});
    },
    setAudioDelay(sec) {
      invoke("mpv_set_property", { name: "audio-delay", value: sec }).catch(() => {});
    },
    setPanscan(value) {
      const v = Math.max(0, Math.min(1, value));
      invoke("mpv_set_property", { name: "panscan", value: v }).catch(() => {});
    },
    setVideoZoom(log2) {
      invoke("mpv_set_property", { name: "video-zoom", value: log2 }).catch(() => {});
    },
    setAspectOverride(ratio) {
      invoke("mpv_set_property", {
        name: "video-aspect-override",
        value: ratio === "-1" ? "no" : ratio,
      }).catch(() => {});
    },
    setStretch(on) {
      invoke("mpv_set_property", { name: "keepaspect", value: !on }).catch(() => {});
    },
    setVideoEq(name, value) {
      invoke("mpv_set_property", { name, value }).catch(() => {});
    },
    setAnime4kShaders(shaders) {
      const sep = isWindowsDesktop() ? ";" : ":";
      const value = shaders
        .filter(Boolean)
        .map((s) => s.replace(/\\/g, "/"))
        .join(sep);
      invoke("mpv_set_property", { name: "glsl-shaders", value }).catch((e) =>
        console.warn("[shaders] glsl-shaders apply failed", e),
      );
    },
    setShaderProps(props) {
      for (const [name, value] of Object.entries(props)) {
        invoke("mpv_set_property", { name, value }).catch((e) =>
          console.warn("[shaders] companion prop failed", name, e),
        );
      }
    },
    async addSubtitle(url, lang, title, select, metadata, origin = "manual"): Promise<boolean> {
      const requestMediaRevision = mediaRevision;
      const requestLoadId = mediaLoadId;
      const requestedSelect = select ?? true;
      const wantsSecondary = metadata?.selectSecondary === true && requestedSelect === false;
      const wantsSelection =
        !wantsSecondary && requestedSelect && mainSubtitleSelection.claim(mediaRevision, origin);
      const selectionRequest = wantsSelection
        ? mainSubtitleSelection.begin(
            mediaRevision,
            `__harbor-added-subtitle-${++subtitleAddSelectionId}__`,
            snap.subtitleTracks.find((track) => track.selected)?.id ?? null,
          )
        : null;
      const secondaryRequest = wantsSecondary
        ? secondarySubtitleSelection.begin(
            mediaRevision,
            `__harbor-added-secondary-subtitle-${++subtitleAddSelectionId}__`,
            secondarySid,
          )
        : null;
      let mpvUrl = url;
      const transferredPrepared = takePreparedSubtitle(url);
      if (metadata?.replaceExisting === true && requestedSelect && !selectionRequest) {
        transferredPrepared?.cleanup();
        return false;
      }
      if (metadata?.replaceExisting === true && wantsSecondary && !secondaryRequest) {
        transferredPrepared?.cleanup();
        return false;
      }
      const providerDerived = metadata?.providerDerived ?? Boolean(metadata?.provider);
      if (!transferredPrepared && providerDerived && !isSafeProviderSubtitleUrl(url)) {
        return false;
      }
      // A provider subtitle can be re-fetched (e.g. a translating addon that only serves
      // the finished file later). Replace the previous track for the same source rather
      // than stacking a duplicate. mpv's sub-remove only touches external subtitle files,
      // which is the only case that can match here.
      const sourceUrl = metadata?.originalUrl ?? url;
      const shouldReplace = !transferredPrepared || metadata?.replaceExisting === true;
      let preparedCleanup: (() => void) | null = transferredPrepared?.cleanup ?? null;
      let preparedCues: SubCue[] | undefined = transferredPrepared?.cues;
      let registeredMetadata: ExternalSubtitleMetadata | null = null;
      if (/^https?:/i.test(url) && !transferredPrepared) {
        try {
          const prepared = await prepareSubtitle({
            url,
            language: lang,
            format: metadata?.format,
            encoding: metadata?.encoding,
            release: metadata?.release,
            filename: metadata?.rawFilename,
            allowLocalNetwork: metadata?.localTrusted === true,
            translation: metadata?.translation === true,
            requestHeaders: subtitleTrackDownloadHeaders(
              metadata?.downloadAuth,
              url,
              providerDerived,
            ),
          });
          mpvUrl = prepared.playableUrl;
          preparedCleanup = prepared.cleanup;
          preparedCues = prepared.cues;
          metadata = {
            ...metadata,
            format: prepared.format,
            encoding: prepared.encoding,
            rawFilename: prepared.rawFilename,
            archive: prepared.archive,
            prepared: true,
          };
          clearPendingSub(url);
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          console.warn("[mpv] subtitle preparation failed", {
            error: e instanceof Error ? e.name : "unknown",
          });
          preparedCleanup?.();
          if (/status 429/.test(message)) {
            markLimitReached(url);
          }
          if (
            metadata?.translation === true &&
            e instanceof SubtitlePreparationError &&
            e.reason === "translation-pending"
          ) {
            // Only explicit translation-pending responses from translation offers register a
            // pending job; corrupt/HTML failures from ordinary addons are treated as normal errors.
            markPendingSub(url);
            registerTranslationJob({ url, lang, title, metadata });
          }
          return false;
        }
      }
      if (requestMediaRevision !== mediaRevision) {
        preparedCleanup?.();
        return false;
      }
      mpvUrl = mpvUrl.replace(/\\/g, "/");
      let restorePreviousMetadata: (() => void) | undefined;
      try {
        const externalMetadata: ExternalSubtitleMetadata = {
          url: metadata?.originalUrl ?? url,
          lang,
          title,
          cues: preparedCues,
          originalUrl: metadata?.originalUrl ?? url,
          downloadAuth: metadata?.downloadAuth,
          format: metadata?.format,
          release: metadata?.release,
          provider: metadata?.provider,
          providerDerived: metadata?.providerDerived,
          localTrusted: metadata?.localTrusted,
          fps: metadata?.fps,
          downloads: metadata?.downloads,
          author: metadata?.author,
          uploadedAt: metadata?.uploadedAt,
          rating: metadata?.rating,
          productionType: metadata?.productionType,
          releaseType: metadata?.releaseType,
          hearingImpaired: metadata?.hearingImpaired,
          forced: metadata?.forced,
          foreignOnly: metadata?.foreignOnly,
          machineTranslated: metadata?.machineTranslated,
          fromTrusted: metadata?.fromTrusted,
          providerMatch: metadata?.providerMatch,
          timingStatus: metadata?.timingStatus,
          timingMeasurementStatus: metadata?.timingMeasurementStatus,
          matchExplanation: metadata?.matchExplanation,
          prepared: metadata?.prepared ?? (transferredPrepared != null ? true : undefined),
          autoSelectionEligible: metadata?.autoSelectionEligible,
          matchScore: metadata?.matchScore,
          matchConfidence: metadata?.matchConfidence,
          matchReasons: metadata?.matchReasons,
          subId: metadata?.subId,
          autoSynced: metadata?.autoSynced,
        };
        const previousMetadata = urlByExternalFilename.get(mpvUrl);
        restorePreviousMetadata = () => {
          if (urlByExternalFilename.get(mpvUrl) === externalMetadata) {
            if (previousMetadata !== undefined) {
              urlByExternalFilename.set(mpvUrl, previousMetadata);
            } else {
              urlByExternalFilename.delete(mpvUrl);
            }
          }
        };
        urlByExternalFilename.set(mpvUrl, externalMetadata);
        registeredMetadata = externalMetadata;
        const addToMpv = async (): Promise<boolean> => {
          if (requestMediaRevision !== mediaRevision) return false;
          // Capture the superseded track right before adding the replacement so a failed
          // prepare/load never removes the working previous track.
          const prior = shouldReplace
            ? snap.subtitleTracks.find(
                (track) =>
                  track.kind === "subtitle" &&
                  track.external === true &&
                  (metadata?.replaceTrackId
                    ? track.id === metadata.replaceTrackId
                    : track.originalUrl === sourceUrl || track.url === sourceUrl),
              )
            : undefined;
          let selectAtCommit = false;
          if (
            selectionRequest &&
            mainSubtitleSelection.isCurrent(selectionRequest, mediaRevision)
          ) {
            await resetSubtitleFpsBeforeMpvTransition();
            if (requestMediaRevision !== mediaRevision) return false;
            selectAtCommit = mainSubtitleSelection.isCurrent(selectionRequest, mediaRevision);
          }
          if (metadata?.replaceExisting === true && selectionRequest && !selectAtCommit) {
            return false;
          }
          if (wantsSecondary) {
            const secondaryCurrent =
              secondaryRequest != null &&
              secondarySubtitleSelection.isCurrent(secondaryRequest, mediaRevision);
            if (!secondaryCurrent) {
              return false;
            }
            const addedTrackId = await invoke<string | null>("mpv_sub_add", {
              url: mpvUrl,
              lang: lang ?? null,
              title: title ?? null,
              select: false,
              secondary: true,
            });
            if (
              requestMediaRevision === mediaRevision &&
              secondaryRequest != null &&
              secondarySubtitleSelection.isCurrent(secondaryRequest, mediaRevision)
            ) {
              if (typeof addedTrackId === "string" && addedTrackId.length > 0) {
                pendingReloadSecondaryUrl = null;
                const previousSecondarySid = secondarySid;
                secondarySid = addedTrackId;
                try {
                  await invoke("mpv_set_property", {
                    name: "secondary-sid",
                    value: Number(addedTrackId) || addedTrackId,
                  });
                } catch {
                  secondarySid = previousSecondarySid;
                  return false;
                }
              } else {
                pendingReloadSecondaryUrl = mpvUrl;
              }
            }
          } else {
            await invoke("mpv_sub_add", {
              url: mpvUrl,
              lang: lang ?? null,
              title: title ?? null,
              select: selectAtCommit,
            });
          }
          if (prior && requestMediaRevision === mediaRevision) {
            try {
              await invoke("mpv_sub_remove", { id: prior.id });
            } catch {
              // Track already gone; replacement is already added.
            }
            const priorFile = prior.externalFilename?.replace(/\\/g, "/");
            if (priorFile && priorFile !== mpvUrl) urlByExternalFilename.delete(priorFile);
          }
          return true;
        };
        const added =
          selectionRequest || secondaryRequest
            ? await enqueueSubtitleTransition(addToMpv)
            : await addToMpv();
        if (!added) {
          restorePreviousMetadata();
          preparedCleanup?.();
          return false;
        }
        if (requestMediaRevision !== mediaRevision) {
          restorePreviousMetadata();
          preparedCleanup?.();
          return false;
        }
        if (preparedCleanup) preparedSubtitleCleanups.register(preparedCleanup, requestLoadId);
        return true;
      } catch (e) {
        if (registeredMetadata) {
          restorePreviousMetadata?.();
        }
        preparedCleanup?.();
        console.warn("[mpv] sub-add failed", e);
        return false;
      }
    },
    getSelectedTrackCues() {
      const selected = snap.subtitleTracks.find((track) => track.selected);
      if (!selected?.externalFilename) return null;
      return urlByExternalFilename.get(selected.externalFilename.replace(/\\/g, "/"))?.cues ?? null;
    },
    getSecondaryTrackCues() {
      const secondary = snap.subtitleTracks.find((track) => track.secondary);
      if (!secondary?.externalFilename) return null;
      return (
        urlByExternalFilename.get(secondary.externalFilename.replace(/\\/g, "/"))?.cues ?? null
      );
    },
    getSelectedTrackUrl() {
      const sel = snap.subtitleTracks.find((t) => t.selected);
      if (!sel || !sel.external) return null;
      if (sel.prepared && sel.externalFilename) return sel.externalFilename;
      return sel.url ?? sel.externalFilename ?? null;
    },
    setAudioNormalize(on) {
      snap.audioNormalize = on;
      applyAudioFilters();
      emit();
    },
    setAudioProfile(profile) {
      profileAf = AUDIO_PROFILE_AF[profile] ?? "";
      applyAudioFilters();
    },
    setHdrToSdr(on, oled) {
      hdrToSdr = on;
      const properties: Array<[string, string]> = on
        ? [
            ["tone-mapping", "spline"],
            ["gamut-mapping-mode", "perceptual"],
            ["hdr-compute-peak", "yes"],
            ["hdr-contrast-recovery", "0.30"],
            ["hdr-peak-percentile", "99.995"],
            ["dither-depth", "auto"],
            ["target-trc", "bt.1886"],
            ["target-prim", "bt.709"],
            ["target-contrast", oled ? "inf" : "auto"],
          ]
        : [
            ["tone-mapping", "auto"],
            ["gamut-mapping-mode", "auto"],
            ["hdr-compute-peak", "auto"],
            ["hdr-contrast-recovery", "0"],
            ["hdr-peak-percentile", "0"],
            ["dither-depth", "auto"],
            ["target-trc", "auto"],
            ["target-prim", "auto"],
            ["target-contrast", "auto"],
          ];
      if (isWindowsDesktop() || isMacDesktop()) {
        properties.push(["target-colorspace-hint", "yes"]);
      }
      for (const [name, value] of properties) {
        void invoke("mpv_set_property", { name, value }).catch(() => {});
      }
    },
    setAudioDevice(name) {
      const want = name && name !== "auto" ? name : "auto";
      if (want === appliedAudioDevice) return;
      appliedAudioDevice = want;
      void applyAudioDevice(want);
    },
    setMediaInfo(info) {
      invoke("mpv_set_property", { name: "force-media-title", value: info.title }).catch(() => {});
    },
    async screenshot(path) {
      try {
        const out = await invoke<string>("mpv_save_screenshot", { path });
        return { ok: true, path: out };
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    },
    setAbLoop(a, b) {
      invoke("mpv_set_property", { name: "ab-loop-a", value: a == null ? "no" : a }).catch(
        () => {},
      );
      invoke("mpv_set_property", { name: "ab-loop-b", value: b == null ? "no" : b }).catch(
        () => {},
      );
    },
    async requestPiP() {},
    async exitPiP() {},
    async requestFullscreen() {
      await invoke("mpv_set_property", { name: "fullscreen", value: true }).catch(() => {});
    },
    async exitFullscreen() {
      await invoke("mpv_set_property", { name: "fullscreen", value: false }).catch(() => {});
    },
    capabilities(): PlayerCapabilities {
      return {
        engine: "mpv",
        pictureInPicture: true,
        airplay: false,
        chromecast: true,
        hdrPassthrough: false,
        hardwareDecode: true,
      };
    },
    subscribe(l) {
      listeners.add(l);
      l({ ...snap });
      return () => {
        listeners.delete(l);
      };
    },
    destroy() {
      suppressEndFileUntil = 0;
      pendingReloadSubtitles = null;
      lastReloadSnapshot = null;
      restoringReloadLoadId = null;
      pendingReloadSecondaryUrl = null;
      lastRequestedSeek = null;
      lastRequestedAudioId = null;
      stopGeometryTracking?.();
      stopGeometryTracking = null;
      mediaRevision += 1;
      invalidateSubtitleSelections();
      clearPreparedSubtitles();
      finishPlaybackTrace(activeTraceId, "aborted");
      activeTraceId = null;
      expectedRate = null;
      expectedRateSettleUntil = 0;
      const keepNativeSession =
        mpvStarted && currentIsLive != null && isWindowsDesktop() && mpvOptions?.embed === true;
      if (keepNativeSession) {
        invalidateMpvSubtitleFpsContext();
        const retained: RetainedMpv = {
          configKey: mpvReuseConfigKey(mpvOptions, hdrToSdr),
          isLive: currentIsLive!,
          startupProfile: currentStartupProfile ?? "standard",
        };
        const release = rateController
          .reset({ restoreNative: true, resetSpeedToOne: true })
          .then((speedReset) => {
            if (speedReset) snap.rate = 1;
            return invoke<boolean>("mpv_release_media");
          })
          .then(async (kept) => {
            if (kept) {
              retainedMpv = retained;
              return;
            }
            retainedMpv = null;
            markMpvSubtitleFpsSessionRecreated();
            await invoke("mpv_stop").catch(() => {});
          })
          .catch(async () => {
            retainedMpv = null;
            markMpvSubtitleFpsSessionRecreated();
            await invoke("mpv_stop").catch(() => {});
          });
        retainedMpvRelease = release;
        void release.finally(() => {
          if (retainedMpvRelease === release) retainedMpvRelease = null;
        });
      } else {
        void rateController.reset({ restoreNative: false });
        snap.rate = 1;
        retainedMpv = null;
        markMpvSubtitleFpsSessionRecreated();
        invoke("mpv_stop").catch(() => {});
      }
      if (geomKickHandler) {
        window.removeEventListener("resize", geomKickHandler);
        window.removeEventListener("harbor:mpv-refresh-geom", geomKickHandler);
        geomKickHandler = null;
      }
      if (geomForceHandler) {
        window.removeEventListener("harbor:mpv-force-geom", geomForceHandler);
        geomForceHandler = null;
      }
      if (geomResizeObserver) {
        try {
          geomResizeObserver.disconnect();
        } catch {
          /* noop */
        }
        geomResizeObserver = null;
      }
      for (const u of geomTauriUnlisten) {
        try {
          u();
        } catch {
          /* noop */
        }
      }
      geomTauriUnlisten = [];
      document.removeEventListener("visibilitychange", onVisibilityRestore);
      window.removeEventListener("blur", onWindowBlur);
      window.removeEventListener("focus", onWindowFocusRestore);
      if (audioDeviceReloadTimer != null) {
        window.clearTimeout(audioDeviceReloadTimer);
        audioDeviceReloadTimer = null;
      }
      mpvStarted = false;
      currentIsLive = null;
      currentStartupProfile = null;
      if (unlistenEvent) {
        unlistenEvent();
        unlistenEvent = null;
      }
      if (unlistenLog) {
        unlistenLog();
        unlistenLog = null;
      }
      if (host) {
        while (host.firstChild) host.removeChild(host.firstChild);
      }
      host = null;
      listeners.clear();
    },
  };
}
