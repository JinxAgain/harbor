import { Bookmark, Trash2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Poster, usePosterChain } from "@/components/poster";
import { WatchStateBadge } from "@/components/watch-state-badge";
import { hasEmbeddedStreams, narrowMediaType, type Meta } from "@/lib/cinemeta";
import { isAddonBakedPosterUrl, normalizeMediaId } from "@/lib/library-id";
import { tmdbImdbId, tmdbResolveTvdb, useTmdbImdbId, useTvdbResolved } from "@/lib/providers/tmdb";
import { useSettings } from "@/lib/settings";
import { useView } from "@/lib/view";
import { useMetaWatchBadge } from "@/lib/watched-flag";
import { useInWatchlist } from "@/lib/watchlist";
import { useT } from "@/lib/i18n";
import { hydrateLibraryMeta } from "./hydrate-meta";

export function WatchlistCard({ meta, onRemove }: { meta: Meta; onRemove?: () => void }) {
  const t = useT();
  const { openMeta } = useView();
  const { settings } = useSettings();
  const mediaKind = narrowMediaType(meta.type);
  const normalizedId = normalizeMediaId(meta.id, meta.type);
  const tvdbRes = useTvdbResolved(normalizedId, mediaKind);
  const tmdbTarget = tvdbRes?.tmdbId ?? normalizedId;
  const resolvedImdb = useTmdbImdbId(tmdbTarget, mediaKind) ?? tvdbRes?.imdbId;
  const inList = useInWatchlist(meta.id, [
    resolvedImdb,
    normalizedId !== meta.id ? normalizedId : null,
    tvdbRes?.tmdbId,
  ]);
  const watchBadge = useMetaWatchBadge(
    settings.showWatchedBadge ? meta.id : undefined,
    meta.type,
    resolvedImdb ?? tvdbRes?.tmdbId,
  );
  const cardRef = useRef<HTMLDivElement>(null);
  const [hydrated, setHydrated] = useState<Meta | null>(null);
  const [posterFailed, setPosterFailed] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const posterFailedOnceRef = useRef(false);
  useEffect(() => {
    posterFailedOnceRef.current = false;
    setPosterFailed(false);
    setHydrated(null);
  }, [meta.id]);
  const onPosterError = useCallback(() => {
    if (posterFailedOnceRef.current) return;
    posterFailedOnceRef.current = true;
    setPosterFailed(true);
  }, []);

  const hasBakedRpdbPoster =
    !settings.rpdbKey && !settings.posterBaseUrl && isAddonBakedPosterUrl(meta.poster);

  useEffect(() => {
    const needsAddonHydration = !!meta.addonOrigin && !hasEmbeddedStreams(meta.videos);
    const unresolvedBridge = normalizedId.startsWith("tvdb:")
      ? tvdbRes === undefined
      : resolvedImdb === undefined;
    const needsIdBridge =
      settings.showWatchedBadge &&
      !!settings.tmdbKey &&
      (normalizedId.startsWith("tmdb:") || normalizedId.startsWith("tvdb:")) &&
      unresolvedBridge;
    const needsMetaHydration =
      !meta.poster || !meta.name || posterFailed || needsAddonHydration || hasBakedRpdbPoster;

    if (!needsMetaHydration && !needsIdBridge) {
      if (!hasBakedRpdbPoster) setHydrated(null);
      return;
    }
    const el = cardRef.current;
    if (!el) return;
    let cancelled = false;
    const run = () => {
      if (needsIdBridge && settings.tmdbKey) {
        if (normalizedId.startsWith("tvdb:")) {
          void tmdbResolveTvdb(settings.tmdbKey, normalizedId, mediaKind).catch(() => null);
        } else {
          void tmdbImdbId(settings.tmdbKey, normalizedId, mediaKind).catch(() => null);
        }
      }
      if (needsMetaHydration) {
        hydrateLibraryMeta(
          normalizedId || meta.id,
          mediaKind,
          settings.tmdbKey ?? null,
          meta.addonOrigin,
        )
          .then((full) => {
            if (cancelled || !full) return;
            setHydrated(full);
          })
          .catch(() => {});
      }
    };
    const io = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          run();
          io.disconnect();
        }
      },
      { rootMargin: "300px 0px" },
    );
    io.observe(el);
    return () => {
      cancelled = true;
      io.disconnect();
    };
  }, [
    meta.id,
    normalizedId,
    mediaKind,
    meta.poster,
    meta.name,
    settings.tmdbKey,
    settings.showWatchedBadge,
    resolvedImdb,
    tvdbRes,
    posterFailed,
    hasBakedRpdbPoster,
    meta.addonOrigin?.id,
    meta.addonOrigin?.base,
    meta.videos?.length,
  ]);
  const display: Meta = hydrated
    ? {
        ...meta,
        ...hydrated,
        id: normalizedId || meta.id,
        type: meta.type,
        poster: hydrated.poster ?? meta.poster,
        addonOrigin: meta.addonOrigin ?? hydrated.addonOrigin,
        videos: hydrated.videos ?? meta.videos,
      }
    : {
        ...meta,
        id: normalizedId || meta.id,
        poster: meta.poster,
      };
  const open = () => openMeta(display);
  const poster = usePosterChain(
    settings.rpdbKey,
    display.id,
    display.poster,
    display.type === "series" ? "series" : "movie",
  );
  return (
    <div
      ref={cardRef}
      className="group relative flex flex-col gap-2 text-start"
      onMouseLeave={() => setConfirm(false)}
    >
      <div className="relative aspect-[2/3]">
        <div
          role="button"
          tabIndex={0}
          onClick={open}
          onKeyDown={(e) => {
            if (e.target !== e.currentTarget) return;
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              open();
            }
          }}
          className="relative h-full w-full cursor-pointer overflow-hidden rounded-xl bg-elevated shadow-[0_2px_8px_-2px_rgba(0,0,0,0.4)] outline-none ring-offset-2 ring-offset-canvas transition-transform duration-200 focus-visible:ring-2 focus-visible:ring-ink group-hover:scale-[1.02]"
        >
          <Poster
            src={poster.src}
            seed={display.id}
            className="h-full w-full"
            onError={() => {
              poster.onError();
              onPosterError();
            }}
          />
          {inList && (
            <span className="absolute start-2 top-2 flex h-6 w-6 items-center justify-center rounded-full bg-ink/80 text-canvas backdrop-blur-sm">
              <Bookmark size={12} strokeWidth={2.6} fill="currentColor" />
            </span>
          )}
          {settings.showWatchedBadge && (
            <WatchStateBadge
              badge={watchBadge}
              className={`end-2 top-2 transition-opacity duration-200 ${
                onRemove
                  ? `group-hover:opacity-0 group-focus-within:opacity-0 ${confirm ? "opacity-0" : ""}`
                  : ""
              }`}
            />
          )}
        </div>
        {onRemove && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              if (confirm) {
                onRemove();
                setConfirm(false);
              } else {
                setConfirm(true);
              }
            }}
            className={`absolute end-2 top-2 flex h-7 items-center justify-center gap-1 rounded-full text-white shadow-[0_2px_8px_rgba(0,0,0,0.4)] transition-all duration-200 ${
              confirm
                ? "bg-danger px-2.5 text-[11px] font-semibold"
                : "w-7 bg-canvas/70 opacity-0 backdrop-blur-sm hover:bg-canvas/90 group-hover:opacity-100 focus-visible:opacity-100"
            }`}
            aria-label={confirm ? t("Confirm remove from library") : t("Remove from library")}
          >
            <Trash2 size={12} strokeWidth={2.2} />
            {confirm && t("Remove")}
          </button>
        )}
      </div>
      <button type="button" onClick={open} className="text-start">
        <p className="truncate text-[13px] font-medium text-ink transition-colors hover:text-accent">
          {display.name || meta.id}
        </p>
        {display.releaseInfo && (
          <p className="-mt-1.5 truncate text-[11.5px] text-ink-subtle">{display.releaseInfo}</p>
        )}
      </button>
    </div>
  );
}
