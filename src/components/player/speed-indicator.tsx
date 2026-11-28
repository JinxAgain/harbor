import { Gauge } from "lucide-react";
import { useT } from "@/lib/i18n";

export type SpeedFeedbackReason = "manual" | "sync-slowdown" | "sync-restored";

export type SpeedIndicatorState = {
  visible: boolean;
  rate: number;
  reason: SpeedFeedbackReason;
};

export function formatPlaybackRate(rate: number): string {
  const rounded = Math.round(rate * 100) / 100;
  return `${rounded}x`;
}

export function SpeedIndicator({
  state,
  topOffset = false,
}: {
  state: SpeedIndicatorState;
  topOffset?: boolean;
}) {
  const t = useT();
  const label =
    state.reason === "sync-slowdown"
      ? t("Syncing speed")
      : state.reason === "sync-restored"
        ? t("Speed synced")
        : t("Speed");

  return (
    <div
      role="status"
      aria-live="polite"
      aria-atomic="true"
      aria-hidden={!state.visible}
      className={`pointer-events-none absolute left-1/2 z-30 -translate-x-1/2 ${
        topOffset ? "top-24" : "top-8"
      }`}
    >
      <div
        data-harbor-glass="pill"
        data-player-glass="hud"
        className={`flex items-center gap-2 rounded-full bg-canvas/85 px-3.5 py-1.5 text-[13px] font-semibold text-ink backdrop-blur-md transition-[opacity,transform] motion-reduce:translate-y-0 motion-reduce:transition-none ${
          state.visible
            ? "translate-y-0 opacity-100 duration-150 ease-out"
            : "-translate-y-1 opacity-0 duration-100 ease-in"
        }`}
      >
        <Gauge size={14} strokeWidth={2.2} className="text-ink-muted" aria-hidden="true" />
        <span className="tabular-nums">{formatPlaybackRate(state.rate)}</span>
        <span className="h-3 w-px bg-white/25" aria-hidden="true" />
        <span className="font-medium text-ink-muted">{label}</span>
      </div>
    </div>
  );
}
