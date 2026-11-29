import { getRecentErrors } from "@/lib/bug-report";
import { bridgeRows, formatBridgeSection } from "../fetch-bridge-stats";
import { getInstrumentationSupport } from "../memory-profiler";

const CONSOLE_RING_MAX = 500;
const PERSIST_MAX_LINES = 150;
const PERSIST_MAX_BYTES = 48 * 1024;
const PERSIST_DEBOUNCE_MS = 3000;
const SESSION_CURRENT_KEY = "harbor.diag.session.current";
const SESSION_PREV_KEY = "harbor.diag.session.prev";

const consoleRing: string[] = [];
let patched = false;
let persistTimer: number | null = null;

function isAuxiliaryWindow(): boolean {
  if (typeof window === "undefined") return true;
  try {
    const q = new URLSearchParams(window.location.search);
    return (
      q.get("pip") === "1" ||
      q.get("harbor-video-pip") === "1" ||
      q.get("harbor-modal") === "1" ||
      q.get("harbor-overlay") === "1" ||
      q.get("harbor-captions") === "1" ||
      q.get("harbor-dj") === "1"
    );
  } catch {
    return false;
  }
}

function rotatePersistedSession(): void {
  if (typeof window === "undefined" || isAuxiliaryWindow()) return;
  try {
    const prev = localStorage.getItem(SESSION_CURRENT_KEY);
    if (prev && prev.trim()) {
      localStorage.setItem(SESSION_PREV_KEY, prev);
    }
    localStorage.removeItem(SESSION_CURRENT_KEY);
  } catch {}
}

function formatRecentErrors(): string[] {
  return getRecentErrors().map(
    (entry) => `${new Date(entry.ts).toISOString()} [${entry.src ?? "error"}] ${entry.msg}`,
  );
}

function flushPersist(): void {
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (typeof window === "undefined" || isAuxiliaryWindow()) return;
  try {
    const lines = [
      ...consoleRing.slice(-PERSIST_MAX_LINES),
      ...formatRecentErrors().map((line) => `[uncaught] ${line}`),
    ];
    if (lines.length === 0) return;
    let payload = scrubClient(lines.join("\n"));
    if (payload.length > PERSIST_MAX_BYTES) {
      payload = payload.slice(payload.length - PERSIST_MAX_BYTES);
      const firstNewline = payload.indexOf("\n");
      if (firstNewline >= 0) payload = payload.slice(firstNewline + 1);
    }
    localStorage.setItem(SESSION_CURRENT_KEY, payload);
  } catch {}
}

function schedulePersist(): void {
  if (typeof window === "undefined" || isAuxiliaryWindow() || persistTimer !== null) return;
  persistTimer = window.setTimeout(flushPersist, PERSIST_DEBOUNCE_MS);
}

function stringifyArg(a: unknown): string {
  if (typeof a === "string") return a;
  if (a instanceof Error) return `${a.name}: ${a.message}`;
  try {
    return JSON.stringify(a);
  } catch {
    return String(a);
  }
}

function patchConsole(): void {
  if (patched || typeof window === "undefined") return;
  patched = true;
  rotatePersistedSession();
  if (!isAuxiliaryWindow()) {
    window.addEventListener("pagehide", flushPersist);
  }
  const methods: Array<"log" | "info" | "warn" | "error"> = ["log", "info", "warn", "error"];
  for (const m of methods) {
    const orig = console[m].bind(console);
    console[m] = (...args: unknown[]) => {
      try {
        consoleRing.push(`${new Date().toISOString()} [${m}] ${args.map(stringifyArg).join(" ")}`);
        if (consoleRing.length > CONSOLE_RING_MAX) consoleRing.shift();
        schedulePersist();
      } catch {}
      orig(...args);
    };
  }
}

patchConsole();

function collectRedactionValues(): string[] {
  const out = new Set<string>();
  const redactKeyRe = /token|authkey|apikey|api_key|secret|password|bearer|email/i;
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || k.startsWith("harbor.diag.")) continue;
      const raw = localStorage.getItem(k) || "";
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw) as unknown;
        walkForRedaction(parsed, redactKeyRe, out);
      } catch {
        if (redactKeyRe.test(k) && raw.length >= 12) out.add(raw);
      }
    }
  } catch {}
  return [...out].filter((v) => v.length >= 8);
}

function walkForRedaction(node: unknown, redactKeyRe: RegExp, out: Set<string>): void {
  if (!node || typeof node !== "object") return;
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (typeof value === "string" && redactKeyRe.test(key) && value.length >= 8) out.add(value);
    else if (value && typeof value === "object") walkForRedaction(value, redactKeyRe, out);
  }
}

function scrubClient(text: string): string {
  let out = text;
  for (const secret of collectRedactionValues()) {
    out = out.split(secret).join("[REDACTED]");
  }
  return out;
}

function serializeContext(extraContext?: Record<string, unknown>): string {
  if (typeof window === "undefined") return "(no window context)";
  const lines = [
    `url: ${window.location.pathname}${window.location.hash}`,
    `viewport: ${window.innerWidth}x${window.innerHeight}`,
    `locale: ${typeof navigator !== "undefined" ? navigator.language : ""}`,
    `online: ${typeof navigator !== "undefined" ? String(navigator.onLine) : "unknown"}`,
  ];
  if (extraContext && Object.keys(extraContext).length > 0) {
    try {
      lines.push(`flags: ${JSON.stringify(extraContext)}`);
    } catch {}
  }
  return lines.join("\n");
}

function serializeSupport(): string {
  const support = getInstrumentationSupport();
  return [
    `performance.memory ${support.jsHeap ? "available" : "MISSING"}`,
    `longtask observer ${support.longTasks ? "available" : "MISSING"}`,
    `native rss ${support.nativeRss ? "available" : "MISSING"}`,
  ].join(" | ");
}

function serializeProfiler(): string {
  const api = typeof window !== "undefined" ? window.__harborProfiler : undefined;
  if (!api) return "(profiler unavailable)";
  try {
    const samples = api.getSamples();
    const support = getInstrumentationSupport();
    const heap = support.jsHeap
      ? `heap ${api.getHeapMB()}MB baseline ${api.getBaselineMB()}MB peak ${api.getPeakMB()}MB`
      : "heap not measurable on this webview";
    const head = `${heap} net ${api.getNetworkMB()}MB`;
    const rows = samples.map(
      (s) =>
        `${new Date(s.ts).toISOString()} [${s.kind}] ${s.heapMB}MB dom=${s.domNodes} imgs=${s.imgs} vids=${s.vids} ${s.label}`,
    );
    return [head, ...rows].join("\n");
  } catch (e) {
    return `(profiler serialize failed: ${String(e)})`;
  }
}

function readPreviousSessionConsole(): string {
  if (typeof window === "undefined") return "(no previous session console recorded)";
  try {
    return localStorage.getItem(SESSION_PREV_KEY) || "(no previous session console recorded)";
  } catch {
    return "(no previous session console recorded)";
  }
}

export function collectRuntime(extraContext?: Record<string, unknown>): string {
  const recentErrors = formatRecentErrors();
  const sections = [
    "===== APP CONTEXT =====",
    serializeContext(extraContext),
    "",
    "===== RECENT ERRORS =====",
    recentErrors.join("\n") || "(no uncaught errors)",
    "",
    "===== INSTRUMENTATION =====",
    serializeSupport(),
    "",
    "===== NETWORK BRIDGES =====",
    formatBridgeSection(bridgeRows()).join("\n"),
    "",
    "===== PROFILER =====",
    serializeProfiler(),
    "",
    "===== APP CONSOLE =====",
    consoleRing.join("\n") || "(no console entries)",
    "",
    "===== PREVIOUS SESSION CONSOLE =====",
    readPreviousSessionConsole(),
  ];
  return scrubClient(sections.join("\n"));
}
