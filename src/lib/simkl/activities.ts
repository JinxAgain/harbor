import { activeProfileId } from "@/lib/active-profile-id";
import { subscribeActivitiesMutation } from "./activities/gate";
import { clearLocalCache } from "./activities/store";
import { resetSyncState } from "./activities/sync";
import { updateCachedStatusByTarget } from "./activities/targets";
import { getSession, subscribeSession } from "./session";
import type { SimklTarget } from "./types";

export type { SimklCacheItem, SimklCache, SimklSeriesBadgeState } from "./activities/store";
export {
  getLocalCache,
  hydrateLocalCache,
  saveLocalCache,
  clearLocalCache,
  subscribeSimklCache,
  getSimklCacheVersion,
  simklItemPrimaryId,
  simklItemAliasKeys,
  simklItemIsMovie,
  isSimklMovieCompleted,
  computeSimklItemBadge,
  getSimklSeriesBadge,
  getSimklSeriesStatus,
  getSimklCompletedIds,
  getSimklAllWatchedIds,
  getSimklCacheCounts,
} from "./activities/store";
export {
  syncWatchlistCache,
  getCachedSimklData,
  getSimklSyncState,
  subscribeSimklSyncState,
  resetSyncState,
  type SimklSyncPhase,
  type SimklSyncState,
} from "./activities/sync";
export {
  updateCachedStatus,
  updateCachedStatusByTarget,
  updateCachedRatingByTarget,
  getCachedRatingByTarget,
  addCachedEpisodesByTarget,
  removeCachedEpisodesByTarget,
} from "./activities/targets";

let lastProfileId: string = activeProfileId();
let lastSessionUsername: string | null | undefined = getSession()?.username;
let lastSessionToken: string | undefined = getSession()?.accessToken;
subscribeSession(() => {
  const currentProfile = activeProfileId();
  const current = getSession();
  if (currentProfile !== lastProfileId) {
    // Profile switch already flushes and resets the previous profile's cache via
    // TrackerProfileBridge; never delete the newly active profile's IndexedDB cache.
    lastProfileId = currentProfile;
    lastSessionUsername = current?.username;
    lastSessionToken = current?.accessToken;
    return;
  }
  const accountChanged =
    (lastSessionUsername && current?.username && current.username !== lastSessionUsername) ||
    (lastSessionToken && current?.accessToken && current.accessToken !== lastSessionToken);
  if (!current || accountChanged) {
    resetSyncState();
    clearLocalCache();
  }
  lastSessionUsername = current?.username;
  lastSessionToken = current?.accessToken;
});

subscribeActivitiesMutation((mutation) => {
  if (mutation?.kind === "remove-target") {
    const kind =
      mutation.targetKind === "movie"
        ? "movie"
        : mutation.targetKind === "anime" || mutation.targetKind === "anime-episode"
          ? "anime"
          : "show";
    updateCachedStatusByTarget(
      { kind, ids: mutation.ids as SimklTarget extends { ids: infer I } ? I : never },
      null,
    );
  } else if (mutation?.kind === "set-status") {
    const status = mutation.status;
    if (
      status === "watching" ||
      status === "plantowatch" ||
      status === "hold" ||
      status === "completed" ||
      status === "dropped"
    ) {
      updateCachedStatusByTarget(
        {
          kind: mutation.targetKind,
          ids: mutation.ids as SimklTarget extends { ids: infer I } ? I : never,
        },
        status,
      );
    }
  }
});
