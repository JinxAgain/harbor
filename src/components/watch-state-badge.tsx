import { Check, Play } from "lucide-react";
import { useT } from "@/lib/i18n";
import type { MetaWatchBadge } from "@/lib/watched-flag";

/**
 * Renders the 3-state poster corner badge (completed / caught_up / watching with remaining count).
 */
export function WatchStateBadge({
  badge,
  className = "",
}: {
  badge: MetaWatchBadge;
  className?: string;
}) {
  const t = useT();
  if (badge.kind === "none") return null;

  if (badge.kind === "completed") {
    return (
      <span
        className={`pointer-events-none absolute flex h-6 w-6 items-center justify-center rounded-full bg-emerald-500 text-white ring-1 ring-emerald-300/40 ${className}`}
        title={t("Watched")}
        aria-label={t("Watched")}
      >
        <Check size={12} strokeWidth={3} />
      </span>
    );
  }

  if (badge.kind === "caught_up") {
    return (
      <span
        className={`pointer-events-none absolute flex h-6 w-6 items-center justify-center rounded-full bg-slate-950/85 text-emerald-400 ring-1 ring-emerald-400/50 backdrop-blur-sm ${className}`}
        title={t("Caught up")}
        aria-label={t("Caught up")}
      >
        <Check size={12} strokeWidth={3} />
      </span>
    );
  }

  const label =
    badge.remaining != null
      ? badge.remaining === 1
        ? t("1 unwatched episode")
        : t("{n} unwatched episodes", { n: badge.remaining })
      : t("Watching");

  return (
    <span
      className={`pointer-events-none absolute flex h-6 w-6 items-center justify-center rounded-full bg-amber-500 text-slate-950 ring-1 ring-amber-300/50 ${className}`}
      title={label}
      aria-label={label}
    >
      {badge.remaining != null ? (
        <span
          className={`${badge.remaining > 99 ? "text-[8.5px]" : "text-[10px]"} font-extrabold leading-none tabular-nums`}
        >
          {badge.remaining > 99 ? "99+" : badge.remaining}
        </span>
      ) : (
        <Play size={10} strokeWidth={2.6} fill="currentColor" className="translate-x-[0.5px]" />
      )}
    </span>
  );
}
