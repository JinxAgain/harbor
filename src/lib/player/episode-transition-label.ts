import type { Meta } from "@/lib/cinemeta";
import { parseKitsuId } from "@/lib/providers/kitsu";
import { splitFranchiseDisplaySeason } from "@/lib/streams/anime-identity-core";
import type { PlayEpisode } from "@/lib/view";

/** Formats an episode label consistently across Resize PiP and Detached PiP overlays. */
export function formatEpisodeTransitionLabel(
  meta: Pick<Meta, "id">,
  episode?: Pick<
    PlayEpisode,
    "season" | "episode" | "imdbSeason" | "imdbEpisode" | "kitsuStreamId" | "name"
  > | null,
  includeEpisodeName = false,
): string | undefined {
  if (!episode) return undefined;
  const partSeason = splitFranchiseDisplaySeason(
    parseKitsuId(episode.kitsuStreamId ?? "") ?? parseKitsuId(meta.id),
  );
  const seasonNum = partSeason != null ? partSeason : (episode.imdbSeason ?? episode.season);
  const epNum = partSeason != null ? episode.episode : (episode.imdbEpisode ?? episode.episode);
  const code = `S${seasonNum} · E${String(epNum).padStart(2, "0")}`;
  if (includeEpisodeName && episode.name) return `${code} · ${episode.name}`;
  return code;
}
