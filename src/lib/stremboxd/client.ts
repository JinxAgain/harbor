import { FINAL_URL_HEADER, safeFetch as fetch } from "@/lib/safe-fetch";
import { encodeStremboxdConfig, STREMBOXD_BASE } from "./config";
import {
  deleteCachedFilmSlug,
  getCachedCatalog,
  getCachedFilmSlug,
  getCachedManifest,
  getCachedMeta,
  setCachedCatalog,
  setCachedFilmSlug,
  setCachedManifest,
  setCachedMeta,
} from "./cache";
import type {
  LetterboxdFilm,
  LetterboxdFilmRating,
  LetterboxdListRef,
  LetterboxdLoginResponse,
  LetterboxdUsernameValidation,
  StremboxdCatalogResponse,
  StremboxdManifest,
  StremboxdMeta,
  StremboxdMetaResponse,
} from "./types";

// ─────────────────────────────────────────────────────────────────────────────
// Stremboxd API client.
//
// Step 0 findings — behaviour that differs from the integration brief:
//
//  1. Base host. The Stremio addon protocol is served by the Fastify backend at
//     `https://api.stremboxd.com`, NOT `https://stremboxd.com` (that host only
//     serves the Next.js configure page and returns HTML for addon paths).
//
//  2. Config shape. The encoded config segment is base64url(JSON) of
//     { u?, c:{watchlist?,popular,top250,likedFilms?}, l:[], r, ... } — there is
//     NO `mode` and NO `username` field (username is `u`). `popular`/`top250`
//     are required booleans, `l` and `r` are required. The brief's example
//     config `{"username":"esp4ce","mode":"public"}` fails schema validation.
//
//  3. Full mode. Full mode is NOT encoded in the config. It is established by
//     POST /auth/login {username,password,totp?}, which returns a `userToken`
//     (JWT) and `user.id` (32-hex). Diary / friends / recommended catalogs live
//     on /stremio/:userId/catalog/* (server-side preferences). Film relationship
//     reads (rating/liked/watched/inWatchlist) live on /v1/film-rating and take
//     `Authorization: Bearer <userToken>`.
//
//  4. Quick-action writes (rate/like/watched). The only write endpoints are
//     /action/:userId/:action/:filmId?tok=... — they require a server-signed
//     HMAC `tok` (action-sign.ts, keyed by the server JWT secret) and return
//     HTML success pages, not JSON. A first-party client cannot mint `tok`, so
//     inline JSON toggles are not possible. The detail panel therefore shows
//     read-only status (full mode) and links out to Letterboxd for editing.
//
//  5. Meta items. Catalog `metas[]` are standard Stremio meta: `id` is an imdb
//     `tt...`, `imdbRating` is a STRING, `year` is a number. There is no
//     dedicated `letterboxdRating`/`letterboxdUri` field on catalog items; the
//     Letterboxd film URL is attached to `meta.links` (category "Letterboxd") by
//     the /:config/meta/movie/:imdbId.json route.
// ─────────────────────────────────────────────────────────────────────────────

export class StremboxdApiError extends Error {
  status: number;
  body: string;

  constructor(status: number, body: string) {
    super(`Stremboxd HTTP ${status}: ${body.slice(0, 200)}`);
    this.status = status;
    this.body = body;
  }
}

export type CatalogPage = { metas: StremboxdMeta[]; hasMore: boolean };

const PAGE_SIZE = 100;

function manifestUrl(configSegment: string): string {
  return `${STREMBOXD_BASE}/${configSegment}/manifest.json`;
}

function catalogUrl(configSegment: string, catalogId: string, skip: number): string {
  const base = `${STREMBOXD_BASE}/${configSegment}/catalog/movie/${catalogId}`;
  return skip > 0 ? `${base}/skip=${skip}.json` : `${base}.json`;
}

function fullCatalogUrl(userId: string, catalogId: string, skip: number): string {
  const base = `${STREMBOXD_BASE}/stremio/${userId}/catalog/movie/${catalogId}`;
  return skip > 0 ? `${base}/skip=${skip}.json` : `${base}.json`;
}

function metaUrl(configSegment: string, imdbId: string): string {
  return `${STREMBOXD_BASE}/${configSegment}/meta/movie/${encodeURIComponent(imdbId)}.json`;
}

async function asJson<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new StremboxdApiError(res.status, body);
  }
  return (await res.json()) as T;
}

async function postJson<T>(path: string, body: unknown, auth?: string): Promise<T> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (auth) headers["Authorization"] = `Bearer ${auth}`;
  const url = `${STREMBOXD_BASE}${path}`;
  const bodyStr = JSON.stringify(body);
  let res: Response;
  try {
    res = await fetch(url, { method: "POST", headers, body: bodyStr });
  } catch {
    const { fetch: tauriFetch } = await import("@tauri-apps/plugin-http");
    res = await tauriFetch(url, { method: "POST", headers, body: bodyStr });
  }
  return asJson<T>(res);
}

async function getJson<T>(path: string, auth?: string): Promise<T> {
  const headers: Record<string, string> = {};
  if (auth) headers["Authorization"] = `Bearer ${auth}`;
  const res = await fetch(`${STREMBOXD_BASE}${path}`, { headers });
  return asJson<T>(res);
}

export class StremboxdClient {
  private configSegment: string;

  constructor(configSegment: string) {
    this.configSegment = configSegment;
  }

  async getManifest(): Promise<StremboxdManifest> {
    const key = this.configSegment;
    const cached = getCachedManifest<StremboxdManifest>(key);
    if (cached) return cached;
    const manifest = await asJson<StremboxdManifest>(await fetch(manifestUrl(key)));
    setCachedManifest(key, manifest);
    return manifest;
  }

  async getCatalog(catalogId: string, skip = 0): Promise<CatalogPage> {
    const key = `${this.configSegment}:${catalogId}:${skip}`;
    const cached = getCachedCatalog<CatalogPage>(key);
    if (cached) return cached;
    const { metas } = await asJson<StremboxdCatalogResponse>(
      await fetch(catalogUrl(this.configSegment, catalogId, skip)),
    );
    const page: CatalogPage = { metas, hasMore: metas.length >= PAGE_SIZE };
    setCachedCatalog(key, page);
    return page;
  }

  async getMeta(imdbId: string): Promise<StremboxdMeta | null> {
    const key = `${this.configSegment}:${imdbId}`;
    const cached = getCachedMeta<StremboxdMeta>(key);
    if (cached !== undefined) return cached;
    const { meta } = await asJson<StremboxdMetaResponse>(
      await fetch(metaUrl(this.configSegment, imdbId)),
    );
    if (meta) setCachedMeta(key, meta);
    return meta ?? null;
  }
}

export async function fetchStremboxdManifest(configSegment: string): Promise<StremboxdManifest> {
  return new StremboxdClient(configSegment).getManifest();
}

export async function fetchStremboxdCatalog(
  configSegment: string,
  catalogId: string,
  skip = 0,
): Promise<CatalogPage> {
  return new StremboxdClient(configSegment).getCatalog(catalogId, skip);
}

export async function fetchStremboxdMeta(
  configSegment: string,
  imdbId: string,
): Promise<StremboxdMeta | null> {
  return new StremboxdClient(configSegment).getMeta(imdbId);
}

export async function fetchFullModeCatalog(
  userId: string,
  catalogId: string,
  skip = 0,
): Promise<CatalogPage> {
  const key = `full:${userId}:${catalogId}:${skip}`;
  const cached = getCachedCatalog<CatalogPage>(key);
  if (cached) return cached;
  const { metas } = await asJson<StremboxdCatalogResponse>(
    await fetch(fullCatalogUrl(userId, catalogId, skip)),
  );
  const page: CatalogPage = { metas, hasMore: metas.length >= PAGE_SIZE };
  setCachedCatalog(key, page);
  return page;
}

export async function fetchFullModeManifest(userId: string): Promise<StremboxdManifest> {
  const key = `full-manifest:${userId}`;
  const cached = getCachedManifest<StremboxdManifest>(key);
  if (cached) return cached;
  const manifest = await asJson<StremboxdManifest>(
    await fetch(`${STREMBOXD_BASE}/stremio/${userId}/manifest.json`),
  );
  setCachedManifest(key, manifest);
  return manifest;
}

// ─────────────────────────────────────────────────────────────────────────────
// Reviews — fetched from the full-mode meta endpoint.
//
// GET /stremio/:userId/meta/movie/:imdbId.json returns a Stremio meta object
// whose `links[]` array includes entries with category "Letterboxd Popular
// Reviews". Each link's `name` is a formatted string like:
//   "An absolute masterpiece..." — Emily ★★★★☆
// and `url` points to the film's reviews page on letterboxd.com.
//
// We parse these into structured review objects for display.
// ─────────────────────────────────────────────────────────────────────────────

export type LetterboxdReview = {
  text: string;
  author: string;
  authorUrl: string;
  avatar: string | null;
  rating: string | null;
  lang: string | null;
  date: string | null;
  url: string;
};

const DEFAULT_REVIEW_CONFIG = encodeStremboxdConfig({
  c: { popular: true, top250: true },
  l: [],
  r: false,
});

export type LetterboxdFilmTarget = {
  kind: "lid" | "slug";
  value: string;
};

export type FetchLetterboxdReviewsOptions = {
  configSegment?: string;
  userToken?: string;
  signal?: AbortSignal;
};

export function isCloudflareChallengeHtml(html: string): boolean {
  return (
    /<title>\s*Just a moment\.\.\.\s*<\/title>/i.test(html) ||
    html.includes("_cf_chl_opt") ||
    html.includes("/cdn-cgi/challenge-platform") ||
    html.includes("cf-please-wait") ||
    html.includes("challenge-form")
  );
}

function isCloudflareChallengeResponse(res: Response, html: string): boolean {
  const mitigated = res.headers?.get?.("cf-mitigated")?.toLowerCase();
  return mitigated === "challenge" || isCloudflareChallengeHtml(html);
}

function pageMatchesImdbId(html: string, imdbId: string): boolean {
  const matches = [...html.matchAll(/imdb\.com\/title\/(tt\d+)/gi)];
  if (matches.length === 0) return true;
  const target = imdbId.toLowerCase();
  return matches.some((m) => m[1]?.toLowerCase() === target);
}

export function extractCanonicalFilmSlug(html: string, finalUrl?: string | null): string | null {
  if (finalUrl) {
    if (!/^https?:\/\/(?:www\.)?(?:letterboxd\.com|boxd\.it)(?:\/|$)/i.test(finalUrl)) {
      return null;
    }
    const finalMatch = finalUrl.match(
      /^https?:\/\/(?:www\.)?letterboxd\.com\/film\/([a-z0-9-]+)\/?(?:[?#]|$)/i,
    );
    if (finalMatch) return finalMatch[1]!.toLowerCase();
    if (/^https?:\/\/(?:www\.)?letterboxd\.com\//i.test(finalUrl)) {
      return null;
    }
  }

  const canonicalHrefFirst = html.match(
    /<link\b[^>]*\bhref=["']https?:\/\/(?:www\.)?letterboxd\.com\/film\/([a-z0-9-]+)\/?["'][^>]*\brel=["']canonical["'][^>]*>/i,
  );
  if (canonicalHrefFirst) return canonicalHrefFirst[1]!.toLowerCase();

  const canonicalRelFirst = html.match(
    /<link\b[^>]*\brel=["']canonical["'][^>]*\bhref=["']https?:\/\/(?:www\.)?letterboxd\.com\/film\/([a-z0-9-]+)\/?["'][^>]*>/i,
  );
  if (canonicalRelFirst) return canonicalRelFirst[1]!.toLowerCase();

  const ogContentFirst = html.match(
    /<meta\b[^>]*\bcontent=["']https?:\/\/(?:www\.)?letterboxd\.com\/film\/([a-z0-9-]+)\/?["'][^>]*\bproperty=["']og:url["'][^>]*>/i,
  );
  if (ogContentFirst) return ogContentFirst[1]!.toLowerCase();

  const ogPropertyFirst = html.match(
    /<meta\b[^>]*\bproperty=["']og:url["'][^>]*\bcontent=["']https?:\/\/(?:www\.)?letterboxd\.com\/film\/([a-z0-9-]+)\/?["'][^>]*>/i,
  );
  if (ogPropertyFirst) return ogPropertyFirst[1]!.toLowerCase();

  return null;
}

export function extractLetterboxdTargetFromMeta(
  meta: StremboxdMeta | null,
): LetterboxdFilmTarget | null {
  const link = meta?.links?.find(
    (l) => l.category === "Letterboxd" || /letterboxd\.com\/film\/|boxd\.it\//.test(l.url),
  );
  if (!link?.url) return null;

  const boxdMatch = link.url.match(/^https?:\/\/(?:www\.)?boxd\.it\/([A-Za-z0-9_-]+)/i);
  if (boxdMatch) return { kind: "lid", value: boxdMatch[1]! };

  const filmMatch = link.url.match(/^https?:\/\/(?:www\.)?letterboxd\.com\/film\/([^/"'?\s#]+)/i);
  if (!filmMatch) return null;
  const token = filmMatch[1]!;
  if (token.includes("-")) return { kind: "slug", value: token.toLowerCase() };
  if (/^[A-Za-z0-9]{2,8}$/.test(token) && /[A-Z]/.test(token)) {
    return { kind: "lid", value: token };
  }
  if (/^[a-z0-9]{4,5}$/.test(token) && /[a-z]/.test(token) && /\d/.test(token)) {
    return { kind: "lid", value: token };
  }
  return { kind: "slug", value: token.toLowerCase() };
}

export async function fetchLetterboxdSlugFromWikidata(
  imdbId: string,
  signal?: AbortSignal,
): Promise<string | null> {
  if (!/^tt\d+$/.test(imdbId)) return null;
  const query = `SELECT ?lb WHERE { ?item wdt:P345 "${imdbId}" ; wdt:P6127 ?lb . } LIMIT 1`;
  const url = `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(query)}`;
  const timeoutController = new AbortController();
  const timer = globalThis.setTimeout(() => timeoutController.abort(), 8000);
  const onAbort = () => timeoutController.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const res = await fetch(url, {
      headers: {
        Accept: "application/sparql-results+json",
        "User-Agent": "Harbor",
      },
      signal: timeoutController.signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      results?: { bindings?: Array<{ lb?: { value?: string } }> };
    };
    const raw = data.results?.bindings?.[0]?.lb?.value?.trim() ?? "";
    if (!raw || !/^[a-z0-9-]+$/i.test(raw)) return null;
    return raw.toLowerCase();
  } catch {
    return null;
  } finally {
    globalThis.clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

function safeLetterboxdAuthorUrl(raw: string): string {
  if (!raw) return "";
  try {
    const parsed = new URL(raw, "https://letterboxd.com");
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "";
    if (!/^(?:www\.)?letterboxd\.com$/i.test(parsed.hostname)) return "";
    return parsed.toString();
  } catch {
    return "";
  }
}

function safeAvatarUrl(raw: string): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw, "https://letterboxd.com");
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

// Parses up to 12 popular reviews from a letterboxd.com film page HTML document.
export function parseLetterboxdReviewsHtml(
  html: string,
  reviewsPageUrl: string,
): LetterboxdReview[] {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const articles = doc.querySelectorAll("article.production-viewing");
  const reviews: LetterboxdReview[] = [];

  for (const art of articles) {
    // Only parse articles that have a review body (some are just activity entries)
    const bodyEl = art.querySelector(".js-review-body") as HTMLElement | null;
    if (!bodyEl) continue;

    const text = bodyEl.textContent?.trim() ?? "";
    if (!text) continue;

    // If the review is hidden/truncated, the text is still in the element
    // (just visually hidden via CSS) — we use what's available
    const authorEl = art.querySelector(".displayname");
    const author = authorEl?.textContent?.trim() ?? "";
    const authorLink = art.querySelector("a.avatar") as HTMLAnchorElement | null;
    const authorUrl = safeLetterboxdAuthorUrl(authorLink?.getAttribute("href") ?? "");
    const avatarImg = art.querySelector("a.avatar img") as HTMLImageElement | null;
    const avatar = safeAvatarUrl(avatarImg?.getAttribute("src") ?? "");

    const ratingSvg = art.querySelector(".inline-rating svg") as SVGSVGElement | null;
    const rating = ratingSvg?.getAttribute("aria-label") ?? null;

    const lang = bodyEl.getAttribute("lang") ?? null;

    const dateEl = art.querySelector("time.timestamp") as HTMLElement | null;
    const date = dateEl?.getAttribute("datetime") ?? null;

    reviews.push({ text, author, authorUrl, avatar, rating, lang, date, url: reviewsPageUrl });
  }

  return reviews;
}

// Uses safeFetch directly so harbor_fetch's SSRF and HTTPS-downgrade policy is never bypassed.
async function fetchLetterboxdPage(url: string, signal?: AbortSignal): Promise<Response> {
  const headers: Record<string, string> = {
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
  };
  return fetch(url, { headers, signal });
}

type FilmPageResult =
  | { html: string; slug: string; status: number; blocked?: false }
  | { html: null; slug: null; status: number; blocked?: boolean };

async function fetchFilmPageHtml(
  url: string,
  opts?: { signal?: AbortSignal; expectedImdbId?: string },
): Promise<FilmPageResult> {
  try {
    const res = await fetchLetterboxdPage(url, opts?.signal);
    if (res.status === 429) {
      return { html: null, slug: null, status: res.status, blocked: true };
    }
    if (!res.ok) {
      return { html: null, slug: null, status: res.status };
    }
    const html = await res.text();
    if (isCloudflareChallengeResponse(res, html)) {
      console.warn(`[Letterboxd] Cloudflare challenge detected for ${url}`);
      return { html: null, slug: null, status: res.status, blocked: true };
    }
    const finalUrl = res.headers?.get?.(FINAL_URL_HEADER) || res.url || null;
    const slug = extractCanonicalFilmSlug(html, finalUrl);
    if (!slug) {
      return { html: null, slug: null, status: res.status };
    }
    if (opts?.expectedImdbId && !pageMatchesImdbId(html, opts.expectedImdbId)) {
      return { html: null, slug: null, status: res.status };
    }
    return { html, slug, status: res.status };
  } catch (e) {
    if (opts?.signal?.aborted) {
      return { html: null, slug: null, status: 0, blocked: true };
    }
    console.error(`[Letterboxd] film page fetch error (${url}):`, e);
    return { html: null, slug: null, status: 0 };
  }
}

// Fetch popular reviews from the film's canonical page (letterboxd.com/film/{slug}/),
// which returns 200 OK without Cloudflare challenges, unlike /imdb/{imdbId}/ and /reviews/.
// Resolves IMDb ID -> slug via: (1) LRU slug cache, (2) Stremboxd LID -> boxd.it/{lid}
// redirect or /film/{slug}/, (3) Wikidata SPARQL P345 -> P6127 fallback.
export async function fetchLetterboxdReviewsDirect(
  imdbId: string,
  optionsOrPage?: FetchLetterboxdReviewsOptions | number,
  _sortBy: "newest" | "popular" = "popular",
): Promise<{ reviews: LetterboxdReview[]; hasNext: boolean; slug: string | null }> {
  const options = typeof optionsOrPage === "object" && optionsOrPage !== null ? optionsOrPage : {};
  const configSegment = options.configSegment || DEFAULT_REVIEW_CONFIG;
  const userToken = options.userToken;
  const signal = options.signal;

  if (!/^tt\d+$/.test(imdbId) || signal?.aborted) {
    return { reviews: [], hasNext: false, slug: null };
  }

  const triedUrls = new Set<string>();
  const tryPage = async (url: string): Promise<FilmPageResult> => {
    if (signal?.aborted) return { html: null, slug: null, status: 0, blocked: true };
    if (triedUrls.has(url)) return { html: null, slug: null, status: 0 };
    triedUrls.add(url);
    return fetchFilmPageHtml(url, { signal, expectedImdbId: imdbId });
  };

  let pageResult: FilmPageResult = { html: null, slug: null, status: 0 };

  // Step 1: Cached canonical slug
  const cachedSlug = getCachedFilmSlug(imdbId);
  if (cachedSlug) {
    pageResult = await tryPage(`https://letterboxd.com/film/${encodeURIComponent(cachedSlug)}/`);
    if (!pageResult.html && pageResult.status === 404) {
      deleteCachedFilmSlug(imdbId);
    }
  }

  // Step 2: Stremboxd primary resolution (full-mode resolve-film or public meta -> boxd.it/{lid})
  if (!pageResult.html && !pageResult.blocked && userToken) {
    try {
      const film = await resolveLetterboxdFilm(imdbId, userToken);
      if (film?.id && !signal?.aborted) {
        pageResult = await tryPage(`https://boxd.it/${encodeURIComponent(film.id)}`);
      }
    } catch {
      /* fall through to public meta */
    }
  }

  if (!pageResult.html && !pageResult.blocked && !signal?.aborted) {
    try {
      const meta = await fetchStremboxdMeta(configSegment, imdbId);
      const target = extractLetterboxdTargetFromMeta(meta);
      if (target?.kind === "lid") {
        pageResult = await tryPage(`https://boxd.it/${encodeURIComponent(target.value)}`);
        if (!pageResult.html && !pageResult.blocked && /^[a-z0-9-]+$/.test(target.value)) {
          pageResult = await tryPage(
            `https://letterboxd.com/film/${encodeURIComponent(target.value)}/`,
          );
        }
      } else if (target?.kind === "slug") {
        pageResult = await tryPage(
          `https://letterboxd.com/film/${encodeURIComponent(target.value)}/`,
        );
        if (!pageResult.html && !pageResult.blocked && /^[A-Za-z0-9]{2,6}$/.test(target.value)) {
          pageResult = await tryPage(`https://boxd.it/${encodeURIComponent(target.value)}`);
        }
      }
    } catch {
      /* fall through to Wikidata */
    }
  }

  // Step 3: Wikidata P345 -> P6127 fallback
  if (!pageResult.html && !pageResult.blocked && !signal?.aborted) {
    const wikiSlug = await fetchLetterboxdSlugFromWikidata(imdbId, signal);
    if (wikiSlug) {
      pageResult = await tryPage(`https://letterboxd.com/film/${encodeURIComponent(wikiSlug)}/`);
    }
  }

  if (!pageResult.html || !pageResult.slug) {
    return { reviews: [], hasNext: false, slug: null };
  }

  setCachedFilmSlug(imdbId, pageResult.slug);
  const reviewsPageUrl = `https://letterboxd.com/film/${encodeURIComponent(pageResult.slug)}/reviews/`;
  const reviews = parseLetterboxdReviewsHtml(pageResult.html, reviewsPageUrl);
  return { reviews, hasNext: false, slug: pageResult.slug };
}

// Fetch friends' reviews — kept exported for compatibility. Resolves slug without
// hitting the Cloudflare-blocked /imdb/{imdbId}/ endpoint.
export async function fetchLetterboxdFriendsReviews(
  username: string,
  imdbId: string,
  options?: FetchLetterboxdReviewsOptions,
): Promise<LetterboxdReview[]> {
  let slug = getCachedFilmSlug(imdbId) ?? null;
  if (!slug) {
    const resolved = await fetchLetterboxdReviewsDirect(imdbId, options);
    slug = resolved.slug;
  }
  if (!slug) return [];

  const friendsUrl = `https://letterboxd.com/${encodeURIComponent(username)}/friends/film/${encodeURIComponent(slug)}/reviews/`;
  let friendsHtml: string;
  try {
    const res = await fetchLetterboxdPage(friendsUrl, options?.signal);
    if (!res.ok) {
      console.warn(`[Letterboxd] friends reviews HTTP ${res.status}`);
      return [];
    }
    friendsHtml = await res.text();
    if (isCloudflareChallengeResponse(res, friendsHtml)) {
      console.warn("[Letterboxd] Cloudflare on friends reviews");
      return [];
    }
  } catch (e) {
    console.error("[Letterboxd] friends reviews fetch error:", e);
    return [];
  }

  return parseLetterboxdReviewsHtml(friendsHtml, friendsUrl);
}

// Update server-side preferences (which catalogs are enabled, etc.)
// This controls what appears in the dynamic manifest.
export type LetterboxdPreferences = {
  catalogs: {
    watchlist: boolean;
    diary: boolean;
    friends: boolean;
    popular: boolean;
    top250: boolean;
    likedFilms: boolean;
    recommended: boolean;
  };
  ownLists: string[];
  externalLists: Array<{ id: string; name: string; owner: string; filmCount: number }>;
  externalWatchlists?: Array<{ username: string; displayName: string }>;
  contributors?: Array<{ t: "d" | "a" | "s"; id: string; name: string }>;
  showActions?: boolean;
  showRatings?: boolean;
  showReviews?: boolean;
  hideUnreleased?: boolean;
  search?: boolean;
  catalogNames?: Record<string, string>;
  catalogOrder?: string[];
  sortVariants?: Record<string, string[]>;
};

export async function updateLetterboxdPreferences(
  userToken: string,
  preferences: LetterboxdPreferences,
): Promise<void> {
  await postJson<{ success: boolean }>("/auth/preferences", { userToken, preferences });
}

export type ManifestValidation =
  | { ok: true; catalogs: number; hasWatchlist: boolean }
  | { ok: false; reason: "network" | "invalid" | "no-catalogs"; message: string };

export async function validateStremboxdConfig(
  configSegment: string,
  expectWatchlist: boolean,
): Promise<ManifestValidation> {
  try {
    const manifest = await asJson<StremboxdManifest>(await fetch(manifestUrl(configSegment)));
    if (manifest.id !== "community.stremboxd") {
      return { ok: false, reason: "invalid", message: "Unexpected manifest from Stremboxd." };
    }
    if (!Array.isArray(manifest.catalogs) || manifest.catalogs.length === 0) {
      return {
        ok: false,
        reason: "no-catalogs",
        message: "No catalogs returned for this configuration.",
      };
    }
    const hasWatchlist = manifest.catalogs.some((c) => c.id === "letterboxd-watchlist");
    if (expectWatchlist && !hasWatchlist) {
      return {
        ok: false,
        reason: "invalid",
        message:
          "Letterboxd did not return a watchlist for this username. Check the username is correct and public.",
      };
    }
    return { ok: true, catalogs: manifest.catalogs.length, hasWatchlist };
  } catch (e) {
    if (e instanceof StremboxdApiError) {
      return {
        ok: false,
        reason: "invalid",
        message: e.status === 400 ? "Invalid configuration." : `Stremboxd error (${e.status}).`,
      };
    }
    return {
      ok: false,
      reason: "network",
      message: "Could not reach Stremboxd. Check your connection.",
    };
  }
}

export async function validateLetterboxdUsername(
  username: string,
): Promise<LetterboxdUsernameValidation> {
  return postJson<LetterboxdUsernameValidation>("/auth/validate-username", { username });
}

export async function resolveLetterboxdListPublic(url: string): Promise<LetterboxdListRef> {
  return postJson<LetterboxdListRef>("/auth/resolve-list-public", { url });
}

export async function loginLetterboxd(
  username: string,
  password: string,
  totp?: string,
): Promise<LetterboxdLoginResponse> {
  const body = JSON.stringify({ username, password, ...(totp ? { totp } : {}) });
  const url = `${STREMBOXD_BASE}/auth/login`;
  const headers: Record<string, string> = { "Content-Type": "application/json" };

  let res: Response;
  try {
    res = await fetch(url, { method: "POST", headers, body });
  } catch {
    // safeFetch in Tauri has no fallback for POST — retry with the plugin
    // directly if the Rust harbor_fetch command failed.
    try {
      const { fetch: tauriFetch } = await import("@tauri-apps/plugin-http");
      res = await tauriFetch(url, { method: "POST", headers, body });
    } catch {
      throw new StremboxdLoginError(
        0,
        "Could not reach Stremboxd. Check your connection.",
        undefined,
      );
    }
  }

  const text = await res.text().catch(() => "");
  if (!res.ok) {
    let code: string | undefined;
    let message = text;
    try {
      const parsed = JSON.parse(text) as { error?: string; code?: string };
      code = parsed.code;
      message = parsed.error || text;
    } catch {
      /* keep raw text */
    }
    throw new StremboxdLoginError(res.status, message, code);
  }
  try {
    return JSON.parse(text) as LetterboxdLoginResponse;
  } catch {
    throw new StremboxdLoginError(res.status, "Unexpected response from Stremboxd.", undefined);
  }
}

export class StremboxdLoginError extends Error {
  status: number;
  code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function resolveLetterboxdFilm(
  imdbId: string,
  userToken: string,
): Promise<LetterboxdFilm | null> {
  try {
    return await getJson<LetterboxdFilm>(
      `/v1/resolve-film?imdbId=${encodeURIComponent(imdbId)}`,
      userToken,
    );
  } catch (e) {
    if (e instanceof StremboxdApiError && e.status === 404) return null;
    throw e;
  }
}

export async function fetchLetterboxdFilmRating(
  filmId: string,
  userToken: string,
): Promise<LetterboxdFilmRating> {
  return getJson<LetterboxdFilmRating>(
    `/v1/film-rating?filmId=${encodeURIComponent(filmId)}`,
    userToken,
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Stream endpoint — the canonical way to get film status + action URLs.
//
// GET /stremio/:userId/stream/movie/:imdbId.json returns { streams: [...] }.
// The first stream carries rating/status info in its `description` (newline-
// separated). The remaining streams carry pre-signed action URLs in
// `externalUrl` (the `tok` query param is an HMAC signed by the server).
//
// Opening an action URL performs the write and returns an HTML success page.
// We parse the stream descriptions/URLs to render interactive controls.
// ─────────────────────────────────────────────────────────────────────────────

export type LetterboxdStream = {
  name: string;
  description: string;
  externalUrl: string;
  behaviorHints?: { notWebReady?: boolean; bingeGroup?: string };
};

export type LetterboxdStreamInfo = {
  communityRating: number | null;
  communityRatings: number;
  watched: boolean;
  liked: boolean;
  inWatchlist: boolean;
  userRating: number | null;
  letterboxdUrl: string | null;
  rateUrl: string | null;
  watchedUrl: string | null;
  likedUrl: string | null;
  watchlistUrl: string | null;
};

export async function fetchLetterboxdStreams(
  userId: string,
  imdbId: string,
): Promise<LetterboxdStreamInfo | null> {
  const res = await fetch(
    `${STREMBOXD_BASE}/stremio/${userId}/stream/movie/${encodeURIComponent(imdbId)}.json`,
  );
  if (!res.ok) return null;
  const body = await res.json().catch(() => null);
  if (!body) return null;
  const streams: LetterboxdStream[] = body.streams ?? [];
  if (streams.length === 0) return null;

  let info: LetterboxdStreamInfo = {
    communityRating: null,
    communityRatings: 0,
    watched: false,
    liked: false,
    inWatchlist: false,
    userRating: null,
    letterboxdUrl: null,
    rateUrl: null,
    watchedUrl: null,
    likedUrl: null,
    watchlistUrl: null,
  };

  for (const s of streams) {
    const name = s.name ?? "";
    const url = s.externalUrl ?? "";

    // Stream 1: info — name is "Letterboxd", description carries status lines
    if (name === "Letterboxd" || (!url.includes("/action/") && !info.letterboxdUrl)) {
      info.letterboxdUrl = url || null;
      const lines = (s.description ?? "").split("\n");
      for (const line of lines) {
        const ratingMatch = line.match(/(\d+\.\d+)\s*\/\s*5/);
        if (ratingMatch) info.communityRating = parseFloat(ratingMatch[1]!);
        if (line.includes("✓ Watched")) info.watched = true;
        if (line.includes("♥ Liked")) info.liked = true;
        if (line.includes("In Watchlist")) info.inWatchlist = true;
        const yourMatch = line.match(/Your rating:.*?(\d+\.\d+)/);
        if (yourMatch) info.userRating = parseFloat(yourMatch[1]!);
        const countMatch = line.match(/\(([\d.]+K?)\s*ratings\)/);
        if (countMatch) info.communityRatings = parseCount(countMatch[1]!);
      }
    }

    // Action streams — identify by URL path
    if (url.includes("/rate/")) info.rateUrl = url;
    if (url.includes("/watched/")) info.watchedUrl = url;
    if (url.includes("/liked/")) info.likedUrl = url;
    if (url.includes("/watchlist/")) info.watchlistUrl = url;
  }

  return info;
}

function parseCount(s: string): number {
  if (s.endsWith("K")) return Math.round(parseFloat(s) * 1000);
  if (s.endsWith("M")) return Math.round(parseFloat(s) * 1000000);
  return parseInt(s, 10) || 0;
}
