import type { TrackInfo } from "./bridge";

export function isAssTrack(track: TrackInfo | null | undefined): boolean {
  if (!track) return false;
  if (track.format === "ass" || track.format === "ssa") return true;
  const codec = (track.codec ?? "").toUpperCase();
  if (
    codec.includes("ASS") ||
    codec.includes("SSA") ||
    codec.includes("SUBSTATION") ||
    codec.includes("SUB STATION")
  ) {
    return true;
  }
  const source = [track.externalFilename, track.url, track.title]
    .filter((value): value is string => typeof value === "string")
    .join(" ");
  return /\.(?:ass|ssa)(?:$|[?#\s])/i.test(source);
}

/** The second subtitle is drawn from mpv's `secondary-sub-text`, which only ever
 *  carries text. An image track put in that slot decodes to nothing, so it would
 *  read as a silently broken second subtitle. */
export function canBeSecondarySub(track: TrackInfo | null | undefined): boolean {
  return !!track && !isImageSubTrack(track);
}

export type ImageSubKind = "dvd" | "pgs" | "other";

export function getImageSubKind(track: TrackInfo | null | undefined): ImageSubKind | null {
  if (!track) return null;
  const codec = (track.codec ?? "").toUpperCase();
  if (
    codec.includes("DVD_SUB") ||
    codec.includes("DVD SUBTITLES") ||
    codec.includes("DVD SUBTITLE") ||
    codec.includes("VOBSUB") ||
    codec.includes("XSUB")
  ) {
    return "dvd";
  }
  if (codec.includes("PGS") || codec.includes("HDMV")) {
    return "pgs";
  }
  if (codec.includes("DVB")) {
    return "other";
  }
  return null;
}

export function isImageSubTrack(track: TrackInfo | null | undefined): boolean {
  return getImageSubKind(track) !== null;
}

export function isTextSubTrack(track: TrackInfo | null | undefined): boolean {
  if (!track) return false;
  if (isImageSubTrack(track)) return false;
  const codec = (track.codec ?? "").toUpperCase();
  if (
    codec.includes("SUBRIP") ||
    /\bSRT\b/.test(codec) ||
    codec.includes("WEBVTT") ||
    /\bVTT\b/.test(codec) ||
    /\bASS\b/.test(codec) ||
    /\bSSA\b/.test(codec) ||
    codec.includes("SUBSTATION") ||
    codec.includes("SUB STATION") ||
    /\bMOV[ _-]?TEXT\b/.test(codec) ||
    /\bTEXT(?: SUBTITLE)?\b/.test(codec)
  ) {
    return true;
  }

  const source = [track.externalFilename, track.url, track.title]
    .filter((value): value is string => typeof value === "string")
    .join(" ");
  return /\.(?:srt|vtt|ass|ssa)(?:$|[?#\s])/i.test(source);
}
