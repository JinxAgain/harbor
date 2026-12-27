import type { Frame, PlayerSrc } from "../view";

/** A channel replacement must never leave another player behind the dock. */
export function withoutTrailingPlayers(stack: Frame[]): Frame[] {
  let end = stack.length;
  while (end > 1 && stack[end - 1].kind === "player") end--;
  return stack.slice(0, end);
}

/** True for non-page overlay frames that keep playback or auto-resolution alive over the current page. */
export function isOverlayFrame(frame: Frame | undefined): boolean {
  if (!frame) return false;
  if (frame.kind === "player") return Boolean(frame.src.sportsDocked || frame.src.pipDocked);
  if (frame.kind === "picker") return frame.pipBackground === true;
  return false;
}

/** Strips trailing players and background PiP pickers while preserving the underlying page stack. */
export function withoutTrailingOverlays(stack: Frame[]): Frame[] {
  let end = stack.length;
  while (end > 1) {
    const f = stack[end - 1];
    if (f.kind === "player" || (f.kind === "picker" && f.pipBackground === true)) end--;
    else break;
  }
  return stack.slice(0, end);
}

/** Channel navigation changes the stream, not the preview's current presentation. */
export function preservePreviewMode(previous: PlayerSrc, next: PlayerSrc): PlayerSrc {
  if (previous.sportsDocked === undefined && previous.pipDocked === undefined) return next;
  return {
    ...next,
    ...(previous.sportsDocked === undefined ? {} : { sportsDocked: previous.sportsDocked }),
    ...(previous.pipDocked === undefined ? {} : { pipDocked: previous.pipDocked }),
  };
}

/** The preview is an overlay; page navigation must keep its mounted playback session. */
export function navigateUnderPreview(
  stack: Frame[],
  navigate: (pages: Frame[]) => Frame[],
): Frame[] {
  const dock = stack.at(-1);
  if (!isOverlayFrame(dock)) return navigate(stack);
  const pages = withoutTrailingOverlays(stack);
  const next = navigate(pages);
  // Starting/replacing playback takes ownership of the single player surface.
  if (next.at(-1)?.kind === "player" || next.at(-1)?.kind === "picker") return next;
  return next === pages ? stack : [...next, dock!];
}

export function previewPageStack(stack: Frame[]): Frame[] {
  return isOverlayFrame(stack.at(-1)) ? withoutTrailingOverlays(stack) : stack;
}
