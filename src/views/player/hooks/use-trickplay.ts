import { useEffect } from "react";
import { isBundledEngineUrl } from "@/lib/stremio-server";
import {
  setTrickplayState,
  trickplaySetUrl,
  trickplaySpawnEager,
  trickplayStop,
} from "@/lib/trickplay";

export function useTrickplay({
  url,
  enabled,
  isLive,
  ready = true,
  reloadGen = 0,
}: {
  url: string;
  enabled: boolean;
  isLive?: boolean;
  ready?: boolean;
  reloadGen?: number;
}) {
  useEffect(() => {
    if (!enabled || !url) {
      setTrickplayState({ active: false, bufferedOnly: false });
      return;
    }
    const isLocal = !url.includes("://") || url.startsWith("file://");
    const isLoopbackHttp = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/i.test(url);
    if (!isLocal && !ready) return;
    const isTorrent = isBundledEngineUrl(url);
    setTrickplayState({ active: true, bufferedOnly: isTorrent });
    let alive = true;
    let eagerTimer: ReturnType<typeof setTimeout> | null = null;
    void trickplaySetUrl(url).then(() => {
      if (!alive) return;
      // Avoid eagerly spawning ffprobe + shadow mpv against loopback HTTP addon
      // proxies (e.g. StremList/OpenList -> 115) that are sensitive to concurrent
      // connections; on-demand hover thumbnails via trickplayGet still work.
      if (!isLive && !isLoopbackHttp) {
        if (isLocal) {
          eagerTimer = setTimeout(() => {
            if (alive) void trickplaySpawnEager();
          }, 3500);
        } else {
          void trickplaySpawnEager();
        }
      }
    });
    return () => {
      alive = false;
      if (eagerTimer != null) clearTimeout(eagerTimer);
      setTrickplayState({ active: false, bufferedOnly: false });
      void trickplayStop();
    };
  }, [url, enabled, isLive, ready, reloadGen]);
}
