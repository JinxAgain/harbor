export type RateSetOptions = {
  preservePitch?: boolean;
};

export type MpvRateResetOptions = {
  restoreNative?: boolean;
  resetSpeedToOne?: boolean;
};

export type MpvPropertySetter = (name: string, value: string | number | boolean) => Promise<void>;

export type MpvRateController = {
  setRate: (rate: number, options?: RateSetOptions) => Promise<void>;
  isBusy: () => boolean;
  reset: (options?: MpvRateResetOptions | boolean) => Promise<boolean>;
};

export function hasCustomAudioPitchCorrection(extraOptions: string | undefined): boolean {
  if (!extraOptions) return false;
  for (const rawLine of extraOptions.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("//")) continue;
    const stripped = line.startsWith("--") ? line.slice(2).trimStart() : line;
    if (/^audio-pitch-correction(?:\s*=|\s+|$)/i.test(stripped)) {
      return true;
    }
  }
  return false;
}

/**
 * Serializes mpv speed and audio-pitch-correction writes using a latest-wins queue.
 * Prevents out-of-order IPC updates and avoids inserting scaletempo2 during pure-resample sync.
 */
export function createMpvRateController(
  setProp: MpvPropertySetter,
  hasCustomPitchCorrection = false,
): MpvRateController {
  let pending: { rate: number; preservePitch: boolean } | null = null;
  let pendingReset: {
    restoreNative: boolean;
    resetSpeedToOne: boolean;
    resolve: (didResetSpeed: boolean) => void;
  } | null = null;
  let inFlight = false;
  let pitchSuppressed = false;
  let lastAppliedRate = 1;
  let activeFlush: Promise<void> | null = null;

  const trySet = async (name: string, value: string | number | boolean): Promise<boolean> => {
    try {
      await setProp(name, value);
      return true;
    } catch {
      return false;
    }
  };

  const flush = (): Promise<void> => {
    if (activeFlush) return activeFlush;
    inFlight = true;
    let settled = false;
    activeFlush = (async () => {
      try {
        while (pendingReset !== null || pending !== null) {
          if (pendingReset !== null) {
            const req = pendingReset;
            pendingReset = null;
            if (req.restoreNative) {
              let didResetSpeed = false;
              const shouldResetSpeed = req.resetSpeedToOne
                ? Math.abs(lastAppliedRate - 1) >= 0.001 || pitchSuppressed
                : pitchSuppressed;
              if (shouldResetSpeed && (await trySet("speed", 1))) {
                lastAppliedRate = 1;
                didResetSpeed = true;
              }
              if (pitchSuppressed && !hasCustomPitchCorrection) {
                if (await trySet("audio-pitch-correction", true)) {
                  pitchSuppressed = false;
                }
              }
              req.resolve(didResetSpeed);
            } else {
              pitchSuppressed = false;
              lastAppliedRate = 1;
              req.resolve(false);
            }
            continue;
          }

          const target = pending;
          if (!target) continue;
          pending = null;
          const wantPureResample = !target.preservePitch && !hasCustomPitchCorrection;
          if (wantPureResample) {
            if (!pitchSuppressed) {
              if (await trySet("audio-pitch-correction", false)) {
                pitchSuppressed = true;
              }
            }
            if (await trySet("speed", target.rate)) {
              lastAppliedRate = target.rate;
            }
          } else if (pitchSuppressed && !hasCustomPitchCorrection) {
            if (Math.abs(target.rate - 1) < 0.001) {
              // Restore speed=1 before re-enabling pitch correction so autoaspeed never flashes scaletempo2.
              if (await trySet("speed", target.rate)) {
                lastAppliedRate = target.rate;
              }
              if (await trySet("audio-pitch-correction", true)) {
                pitchSuppressed = false;
              }
            } else {
              if (await trySet("audio-pitch-correction", true)) {
                pitchSuppressed = false;
              }
              if (await trySet("speed", target.rate)) {
                lastAppliedRate = target.rate;
              }
            }
          } else {
            if (await trySet("speed", target.rate)) {
              lastAppliedRate = target.rate;
            }
          }
        }
      } finally {
        inFlight = false;
        activeFlush = null;
        settled = true;
      }
    })();
    // A drain that needs no property writes finishes synchronously, running `finally`
    // before this assignment. Keeping the settled promise would make every later
    // flush() a no-op, so reset() would never resolve and mpv would never be released.
    const flushPromise = activeFlush;
    if (settled) activeFlush = null;
    return flushPromise;
  };

  return {
    setRate(rate: number, options?: RateSetOptions): Promise<void> {
      pending = { rate, preservePitch: options?.preservePitch !== false };
      return flush();
    },
    isBusy: () => inFlight || pending !== null || pendingReset !== null,
    reset(options?: MpvRateResetOptions | boolean): Promise<boolean> {
      const restoreNative =
        typeof options === "boolean" ? options : options?.restoreNative !== false;
      const resetSpeedToOne =
        typeof options === "boolean" ? false : options?.resetSpeedToOne === true;
      pending = null;
      if (pendingReset) {
        pendingReset.resolve(false);
      }
      return new Promise<boolean>((resolve) => {
        pendingReset = { restoreNative, resetSpeedToOne, resolve };
        void flush();
      });
    },
  };
}
