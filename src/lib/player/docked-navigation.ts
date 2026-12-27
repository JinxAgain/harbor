import type { Frame, PlayerSrc } from "../view";

/** Stable React key for PlayerView instances across mount/remount transitions. */
export function playerViewKey(src: PlayerSrc): string {
  return src.meta.id.startsWith("iptv:") ? "player-live" : `player-${src.meta.id}`;
}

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

/** Promotes a trailing background PiP picker into the foreground. */
export function promoteBackgroundPickerFrame(stack: Frame[]): Frame[] {
  const at = stack.length - 1;
  const frame = stack[at];
  if (!frame || frame.kind !== "picker" || !frame.pipBackground) return stack;
  const next = stack.slice();
  next[at] = { ...frame, pipBackground: false };
  return next;
}

/** Reattaches a trailing detached PiP player or background picker to the main window. */
export function reattachDetachedPipFrame(stack: Frame[]): Frame[] {
  const at = stack.length - 1;
  const frame = stack[at];
  if (!frame) return stack;
  if (frame.kind === "picker" && frame.pipBackground) {
    const next = stack.slice();
    next[at] = { ...frame, pipBackground: false };
    return next;
  }
  if (frame.kind === "player" && frame.src.pipDocked) {
    const next = stack.slice();
    next[at] = { ...frame, src: { ...frame.src, pipDocked: false } };
    return next;
  }
  return stack;
}

/** Applies openPlayer transitions while preserving detached PiP only for compatible streams. */
export function applyOpenPlayerFrame(
  stack: Frame[],
  src: PlayerSrc,
  detachedPipActive: boolean,
  push: (s: Frame[], f: Frame) => Frame[],
): {
  nextStack: Frame[];
  shouldExitDetachedPip: boolean;
  shouldBeginTransition: boolean;
} {
  const incompatible = Boolean(src.officialBroadcast || src.sportsDocked);
  const tail = stack[stack.length - 1];
  const hadDetachedContext =
    detachedPipActive || (tail?.kind === "picker" && tail.pipBackground === true);

  if (hadDetachedContext && !incompatible) {
    const nextSrc = src.pipDocked === undefined ? { ...src, pipDocked: true } : src;
    const shouldBeginTransition =
      tail?.kind === "player" && playerViewKey(tail.src) !== playerViewKey(nextSrc);
    return {
      nextStack: push(withoutTrailingOverlays(stack), { kind: "player", src: nextSrc }),
      shouldExitDetachedPip: false,
      shouldBeginTransition,
    };
  }

  return {
    nextStack: push(withoutTrailingOverlays(stack), { kind: "player", src }),
    shouldExitDetachedPip: hadDetachedContext && incompatible,
    shouldBeginTransition: false,
  };
}

/** Applies replacePlayerSrc while preserving pipDocked across compatible replacements. */
export function applyReplacePlayerSrcFrame(
  stack: Frame[],
  src: PlayerSrc,
): { nextStack: Frame[]; shouldBeginTransition: boolean } {
  const top = stack[stack.length - 1];
  if (!top || top.kind !== "player") {
    return { nextStack: stack, shouldBeginTransition: false };
  }
  const incompatible = Boolean(src.officialBroadcast || src.sportsDocked);
  const nextSrc =
    src.pipDocked === undefined && top.src.pipDocked !== undefined && !incompatible
      ? { ...src, pipDocked: top.src.pipDocked }
      : src;
  const shouldBeginTransition =
    Boolean(nextSrc.pipDocked) && playerViewKey(top.src) !== playerViewKey(nextSrc);
  return {
    nextStack: [...stack.slice(0, -1), { kind: "player", src: nextSrc }],
    shouldBeginTransition,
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
