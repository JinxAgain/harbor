import { TrackerIdentity } from "./tracker-identity";
import simklLogo from "@/assets/simkl.png";
import { TrackerConnect } from "./tracker-connect";
import { Dropdown } from "@/components/dropdown";
import { Info, Languages, LogOut, PenLine, Radio, RefreshCw, RotateCw, Star } from "./icons";
import { useEffect, useState, useSyncExternalStore } from "react";
import { SimklDeviceModal } from "@/components/simkl/simkl-device-modal";
import { useProfiles } from "@/lib/profiles";
import { useSettings } from "@/lib/settings";
import {
  getLocalCache,
  getSimklCacheCounts,
  getSimklCacheVersion,
  subscribeSimklCache,
  type SimklSyncPhase,
} from "@/lib/simkl/activities";
import { fetchSimklAvatar } from "@/lib/simkl/profile";
import { useSimkl, useSimklSyncState } from "@/lib/simkl/provider";
import { useT } from "@/lib/i18n";
import { Section, ToggleRow } from "./shared";
import { ModalButton, ROW_DESC, SettingGroup, SettingRow, SettingsModal } from "./kit";
import { SButton } from "./ui";
import { clearCalendarCache } from "@/lib/simkl/calendar";
import { clearHomeRailsCache } from "@/lib/simkl/home-rails";
import { clearCalendarSourceCache } from "@/lib/calendar-sources";
import { clearAnimeGroupingCache } from "@/lib/simkl/anime-grouping";

function syncPhaseLabel(
  t: (k: string, vars?: Record<string, string | number>) => string,
  phase: SimklSyncPhase,
): string {
  switch (phase) {
    case "checking":
      return t("Checking Simkl activity…");
    case "syncing-shows":
      return t("Syncing TV shows…");
    case "syncing-movies":
      return t("Syncing movies…");
    case "syncing-anime":
      return t("Syncing anime…");
    case "syncing-ratings":
      return t("Syncing ratings…");
    case "syncing-delta":
      return t("Syncing recent changes…");
    case "pruning":
      return t("Updating removed items…");
    case "error":
      return t("Sync failed");
    default:
      return t("Synced");
  }
}

function formatSyncError(
  t: (k: string, vars?: Record<string, string | number>) => string,
  raw: string,
): string {
  if (/401/.test(raw)) return t("Simkl session expired. Reconnect your account.");
  if (/412|429/.test(raw)) return t("Simkl rate limit reached. Please try again shortly.");
  if (/5\d\d/.test(raw)) return t("Simkl service is temporarily unavailable.");
  return t("Could not sync with Simkl. Check your connection and try again.");
}

export function SimklPanel() {
  const t = useT();
  const { isConnected, session, username, disconnect, syncNow, forceFullResync } = useSimkl();
  const syncState = useSimklSyncState();
  const { settings, update } = useSettings();
  const { activeProfile, updateProfile } = useProfiles();
  const [modalOpen, setModalOpen] = useState(false);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [simklAvatar, setSimklAvatar] = useState<string | null>(null);
  const [activeAction, setActiveAction] = useState<"sync" | "full" | null>(null);
  useSyncExternalStore(subscribeSimklCache, getSimklCacheVersion, getSimklCacheVersion);
  useEffect(() => {
    if (!syncState.syncing) setActiveAction(null);
  }, [syncState.syncing]);
  const cached = getLocalCache();
  const counts = cached ? getSimklCacheCounts(cached) : syncState.counts;
  const lastSyncIso =
    syncState.lastSyncedAt ??
    cached?.lastSyncedAt ??
    cached?.lastSync ??
    syncState.lastSync ??
    null;
  const parsedSyncMs = lastSyncIso ? Date.parse(lastSyncIso) : NaN;
  const lastSyncLabel = Number.isFinite(parsedSyncMs)
    ? new Date(parsedSyncMs).toLocaleString()
    : t("Never");

  useEffect(() => {
    if (!isConnected) {
      setSimklAvatar(null);
      return;
    }
    let live = true;
    fetchSimklAvatar().then((url) => {
      if (live) setSimklAvatar(url);
    });
    return () => {
      live = false;
    };
  }, [isConnected, session]);

  const pushAvatar = (url: string | null) => {
    if (activeProfile) updateProfile(activeProfile.id, { avatar: url });
  };

  useEffect(() => {
    if (settings.useSimklAvatar && simklAvatar && settings.harborAvatar !== simklAvatar) {
      pushAvatar(simklAvatar);
    }
  }, [settings.useSimklAvatar, simklAvatar]);

  const toggleSimklAvatar = (on: boolean) => {
    if (on) {
      if (simklAvatar) pushAvatar(simklAvatar);
      update({ useSimklAvatar: true });
    } else {
      update({ useSimklAvatar: false });
      if (settings.harborAvatar === simklAvatar) pushAvatar(null);
    }
  };

  const filters = settings.simklGranularFilters;
  const railsOn = settings.simklHomeRailsEnabled;

  return (
    <>
      {!isConnected ? (
        <Section title={t("Not connected")} bare>
          <TrackerConnect
            service="Simkl"
            logo={simklLogo}
            description={t(
              "Keep your movie, show, and anime lists in sync. Connect with a short code to update Simkl as you watch.",
            )}
            onConnect={() => setModalOpen(true)}
            website="https://simkl.com"
          />
        </Section>
      ) : (
        <>
          <Section
            title={t("Connected")}
            subtitle={t(
              "Harbor will mark what you finish as watched on Simkl and sync your plan-to-watch list.",
            )}
          >
            <TrackerIdentity
              service="Simkl"
              logo={simklLogo}
              handle={username || undefined}
              avatar={simklAvatar}
              profileUrl={
                username ? `https://simkl.com/${encodeURIComponent(username)}` : undefined
              }
              onDisconnect={() => setConfirmDisconnect(true)}
            />

            {simklAvatar && (
              <ToggleRow
                label={t("Use my Simkl avatar as my Harbor avatar")}
                sub={t("Wear your Simkl profile picture across Harbor instead of the default.")}
                value={settings.useSimklAvatar}
                onChange={toggleSimklAvatar}
                leading={
                  <img
                    src={simklAvatar}
                    alt=""
                    draggable={false}
                    className="h-6 w-6 rounded-full object-cover"
                  />
                }
              />
            )}

            <ToggleRow
              label={t("Scrobble to Simkl")}
              sub={t(
                "Automatically track what you are playing and save watch progress in real-time.",
              )}
              value={settings.simklScrobbleEnabled}
              onChange={(val) => update({ simklScrobbleEnabled: val })}
              leading={<Radio size={20} strokeWidth={2.1} />}
            />

            <ToggleRow
              label={t("Display Simkl Community Ratings")}
              sub={t("Display SIMKL community score badge on details pages.")}
              value={settings.showSimklBadge}
              onChange={(val) => update({ showSimklBadge: val, simklShowCommunityRatings: val })}
              leading={<Star size={20} strokeWidth={2.1} />}
            />

            <ToggleRow
              label={t("Enable User Ratings")}
              sub={t("Allow rating movies, shows, and anime directly using the star picker.")}
              value={settings.simklEnableUserRatings}
              onChange={(val) => update({ simklEnableUserRatings: val })}
              leading={<PenLine size={20} strokeWidth={2.1} />}
            />

            <SettingRow
              icon={<Languages size={20} strokeWidth={2.1} />}
              label={t("Anime Title Language")}
              desc={t("Preferred language for anime titles displayed on poster cards.")}
            >
              <div className="w-[280px] max-w-full">
                <Dropdown
                  value={settings.simklAnimeTitleLanguage}
                  onChange={(v) =>
                    update({ simklAnimeTitleLanguage: v as "english" | "romaji" | "native" })
                  }
                  className="w-full"
                  options={[
                    { value: "english", label: t("English") },
                    { value: "romaji", label: t("Romaji") },
                    { value: "native", label: t("Native/Japanese") },
                  ]}
                />
              </div>
            </SettingRow>

            <SettingRow
              icon={<RefreshCw size={20} strokeWidth={2.1} aria-hidden="true" />}
              label={t("Library Sync")}
              desc={
                <span aria-live="polite">
                  {syncState.syncing
                    ? syncPhaseLabel(t, syncState.phase)
                    : t(
                        "{total} items ({movies} movies · {shows} shows · {anime} anime) · Last sync: {time}",
                        {
                          total: counts.total,
                          movies: counts.movies,
                          shows: counts.shows,
                          anime: counts.anime,
                          time: lastSyncLabel,
                        },
                      )}
                </span>
              }
              warn={
                syncState.error
                  ? t("Last sync error: {err}", { err: formatSyncError(t, syncState.error) })
                  : undefined
              }
            >
              <div className="flex flex-wrap items-center gap-2">
                <SButton
                  variant="secondary"
                  aria-disabled={syncState.syncing}
                  className={syncState.syncing ? "cursor-not-allowed opacity-60" : undefined}
                  onClick={() => {
                    if (syncState.syncing) return;
                    setActiveAction("sync");
                    void syncNow().catch(() => {});
                  }}
                >
                  <RefreshCw
                    size={15}
                    strokeWidth={2.2}
                    aria-hidden="true"
                    className={syncState.syncing && activeAction !== "full" ? "animate-spin" : ""}
                  />
                  {t("Sync now")}
                </SButton>
                <SButton
                  variant="secondary"
                  aria-disabled={syncState.syncing}
                  className={syncState.syncing ? "cursor-not-allowed opacity-60" : undefined}
                  onClick={() => {
                    if (syncState.syncing) return;
                    setActiveAction("full");
                    void forceFullResync().catch(() => {});
                  }}
                >
                  <RotateCw
                    size={15}
                    strokeWidth={2.2}
                    aria-hidden="true"
                    className={syncState.syncing && activeAction === "full" ? "animate-spin" : ""}
                  />
                  {t("Full resync")}
                </SButton>
              </div>
            </SettingRow>
          </Section>

          <Section
            title={t("Home Rail Settings")}
            subtitle={t("Choose which Simkl rails appear on your home screen.")}
          >
            <ToggleRow
              label={t("Show Simkl rails on Home")}
              sub={t(
                "Display your Watching, Plan to Watch, Up Next, and Trending rows on the home screen.",
              )}
              value={settings.simklHomeRailsEnabled}
              onChange={(val) => update({ simklHomeRailsEnabled: val })}
            />
            <ToggleRow
              label={t("Show Up Next on Simkl rail")}
              sub={t("Display upcoming episodes from your watching and plan-to-watch lists.")}
              value={settings.simklUpNextRailEnabled}
              onChange={(val) => update({ simklUpNextRailEnabled: val })}
            />
            <ToggleRow
              label={t("Show Simkl Trending Today rail")}
              sub={t("Display today's trending movies, TV shows, and anime from Simkl.")}
              value={settings.simklTrendingRailEnabled}
              onChange={(val) => update({ simklTrendingRailEnabled: val })}
            />

            {!railsOn && (
              <div className="flex items-start gap-2.5 rounded-[10px] bg-elevated px-4 py-3">
                <Info size={18} className="mt-[2px] shrink-0 text-ink-subtle" />
                <p className={`max-w-[66ch] ${ROW_DESC}`}>
                  {t("Simkl rails are turned off, so none of the rows below appear on Home yet.")}
                </p>
              </div>
            )}

            <SettingGroup label={t("Movies")}>
              <ToggleRow
                label={t("Plan to Watch")}
                sub={t("Show a row of the movies on your Simkl plan-to-watch list.")}
                value={filters.movies.plantowatch}
                onChange={(val) =>
                  update({
                    simklGranularFilters: {
                      ...filters,
                      movies: { ...filters.movies, plantowatch: val },
                    },
                  })
                }
              />
            </SettingGroup>

            <SettingGroup label={t("TV Shows")}>
              <ToggleRow
                label={t("Watching")}
                sub={t("Show a row of the shows you are part way through.")}
                value={filters.shows.watching}
                onChange={(val) =>
                  update({
                    simklGranularFilters: {
                      ...filters,
                      shows: { ...filters.shows, watching: val },
                    },
                  })
                }
              />
              <ToggleRow
                label={t("Plan to Watch")}
                sub={t("Show a row of the shows on your Simkl plan-to-watch list.")}
                value={filters.shows.plantowatch}
                onChange={(val) =>
                  update({
                    simklGranularFilters: {
                      ...filters,
                      shows: { ...filters.shows, plantowatch: val },
                    },
                  })
                }
              />
            </SettingGroup>

            <SettingGroup label={t("Anime")}>
              <ToggleRow
                label={t("Watching")}
                sub={t("Show a row of the anime you are part way through.")}
                value={filters.anime.watching}
                onChange={(val) =>
                  update({
                    simklGranularFilters: {
                      ...filters,
                      anime: { ...filters.anime, watching: val },
                    },
                  })
                }
              />
              <ToggleRow
                label={t("Plan to Watch")}
                sub={t("Show a row of the anime on your Simkl plan-to-watch list.")}
                value={filters.anime.plantowatch}
                onChange={(val) =>
                  update({
                    simklGranularFilters: {
                      ...filters,
                      anime: { ...filters.anime, plantowatch: val },
                    },
                  })
                }
              />
            </SettingGroup>
          </Section>

          <SettingsModal
            open={confirmDisconnect}
            onClose={() => setConfirmDisconnect(false)}
            title={t("Disconnect from Simkl")}
            actions={
              <>
                <ModalButton ghost onClick={() => setConfirmDisconnect(false)}>
                  {t("Cancel")}
                </ModalButton>
                <SButton
                  variant="danger"
                  onClick={() => {
                    if (settings.useSimklAvatar && settings.harborAvatar === simklAvatar) {
                      pushAvatar(null);
                    }
                    update({
                      useSimklAvatar: false,
                      simklScrobbleEnabled: true,
                      simklShowCommunityRatings: true,
                      simklEnableUserRatings: true,
                      simklHomeRailsEnabled: false,
                      simklUpNextRailEnabled: false,
                      simklTrendingRailEnabled: false,
                      showSimklBadge: true,
                      simklAnimeTitleLanguage: "english",
                      simklGranularFilters: {
                        movies: { plantowatch: true },
                        shows: { watching: true, plantowatch: true },
                        anime: { watching: true, plantowatch: true },
                      },
                    });
                    clearCalendarCache();
                    clearHomeRailsCache();
                    clearCalendarSourceCache();
                    clearAnimeGroupingCache();
                    disconnect();
                    setConfirmDisconnect(false);
                  }}
                >
                  <LogOut size={18} strokeWidth={2.2} />
                  {t("Disconnect")}
                </SButton>
              </>
            }
          >
            <p className={`max-w-[66ch] ${ROW_DESC}`}>
              {t("Disconnect Simkl? Syncing will stop until you reconnect.")}
            </p>
          </SettingsModal>
        </>
      )}

      {modalOpen && <SimklDeviceModal onClose={() => setModalOpen(false)} />}
    </>
  );
}
