import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import * as cache from "../src/lib/stremboxd/cache.ts";
import * as config from "../src/lib/stremboxd/config.ts";
import {
  letterboxdFilmUrl,
  normalizeStremboxdFilmUrl,
  stremboxdMetaToMeta,
} from "../src/lib/stremboxd/to-meta.ts";

const FINAL_URL_HEADER = "x-harbor-final-url";

function makeArticleHtml(opts: {
  author: string;
  authorPath: string;
  avatar: string;
  rating: string;
  lang: string;
  text: string;
  date?: string;
}): string {
  const timeTag = opts.date ? `<time class="timestamp" datetime="${opts.date}"></time>` : "";
  return `
    <article class="production-viewing">
      <a class="avatar" href="${opts.authorPath}"><img src="${opts.avatar}" /></a>
      <strong class="displayname">${opts.author}</strong>
      <span class="inline-rating"><svg aria-label="${opts.rating}"></svg></span>
      ${timeTag}
      <div class="js-review-body" lang="${opts.lang}"><p>${opts.text}</p></div>
    </article>
  `;
}

function makeFilmHtml(slug: string, articlesHtml: string): string {
  return `<!doctype html><html><head><link rel="canonical" href="https://letterboxd.com/film/${slug}/"></head><body>${articlesHtml}</body></html>`;
}

class MockDOMParser {
  parseFromString(html: string): unknown {
    const articles = [...html.matchAll(/<article[^>]*production-viewing[\s\S]*?<\/article>/g)].map(
      (match) => {
        const block = match[0];
        const bodyMatch = block.match(
          /<div[^>]*js-review-body[^>]*?(?:\blang="([^"]+)")?[^>]*>([\s\S]*?)<\/div>/,
        );
        const authorMatch = block.match(/<strong[^>]*displayname[^>]*>([^<]+)<\/strong>/);
        const avatarLinkMatch = block.match(/<a[^>]*class="[^"]*avatar[^"]*"[^>]*href="([^"]+)"/);
        const avatarImgMatch = block.match(/<img[^>]*src="([^"]+)"/);
        const ratingMatch = block.match(/inline-rating[\s\S]*?aria-label="([^"]+)"/);
        const dateMatch = block.match(/<time[^>]*timestamp[^>]*datetime="([^"]+)"/);

        return {
          querySelector(selector: string) {
            if (selector === ".js-review-body") {
              if (!bodyMatch) return null;
              const text = bodyMatch[2]!.replace(/<[^>]+>/g, "").trim();
              return {
                textContent: text,
                getAttribute: (name: string) => (name === "lang" ? (bodyMatch[1] ?? null) : null),
              };
            }
            if (selector === ".displayname") {
              return authorMatch ? { textContent: authorMatch[1] } : null;
            }
            if (selector === "a.avatar") {
              return avatarLinkMatch
                ? {
                    getAttribute: (name: string) => (name === "href" ? avatarLinkMatch[1]! : null),
                  }
                : null;
            }
            if (selector === "a.avatar img") {
              return avatarImgMatch
                ? {
                    getAttribute: (name: string) => (name === "src" ? avatarImgMatch[1]! : null),
                  }
                : null;
            }
            if (selector === ".inline-rating svg") {
              return ratingMatch
                ? {
                    getAttribute: (name: string) =>
                      name === "aria-label" ? ratingMatch[1]! : null,
                  }
                : null;
            }
            if (selector === "time.timestamp") {
              return dateMatch
                ? {
                    getAttribute: (name: string) => (name === "datetime" ? dateMatch[1]! : null),
                  }
                : null;
            }
            return null;
          },
        };
      },
    );

    return {
      head: { appendChild: () => {} },
      createElement: () => ({ href: "" }),
      querySelector: () => null,
      querySelectorAll: (selector: string) =>
        selector === "article.production-viewing" ? articles : [],
    };
  }
}

type MockResponse = {
  ok: boolean;
  status: number;
  url?: string;
  headers?: Headers;
  text: () => Promise<string>;
  json: () => Promise<unknown>;
};

function makeResponse(opts: {
  status?: number;
  body?: string;
  json?: unknown;
  finalUrl?: string;
  url?: string;
}): MockResponse {
  const status = opts.status ?? 200;
  const headers = new Headers();
  if (opts.finalUrl) headers.set(FINAL_URL_HEADER, opts.finalUrl);
  const textBody = opts.body ?? (opts.json !== undefined ? JSON.stringify(opts.json) : "");
  return {
    ok: status >= 200 && status < 300,
    status,
    url: opts.url ?? "",
    headers,
    text: async () => textBody,
    json: async () => (opts.json !== undefined ? opts.json : JSON.parse(textBody)),
  };
}

function createClientFixture() {
  cache.invalidateLetterboxdCache();
  const requests: string[] = [];
  let handler: (url: string, init?: RequestInit) => Promise<MockResponse> = async () =>
    makeResponse({ status: 404 });

  const mocks: Record<string, unknown> = {
    "@/lib/safe-fetch": {
      FINAL_URL_HEADER,
      safeFetch: (url: string, init?: RequestInit) => {
        requests.push(url);
        return handler(url, init);
      },
    },
    "./config": config,
    "./cache": cache,
    "@tauri-apps/plugin-http": {
      fetch: () => Promise.reject(new Error("plugin-http not expected in unit test")),
    },
  };

  const compiled = ts.transpileModule(readFileSync("src/lib/stremboxd/client.ts", "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;

  const exports: Record<string, unknown> = {};
  new Function("require", "exports", "DOMParser", compiled)(
    (id: string) => {
      assert.ok(Object.hasOwn(mocks, id), `Unexpected dependency: ${id}`);
      return mocks[id];
    },
    exports,
    MockDOMParser,
  );

  return {
    client: exports as {
      fetchLetterboxdReviewsDirect: (
        imdbId: string,
        options?: { configSegment?: string; userToken?: string },
      ) => Promise<{
        reviews: Array<Record<string, unknown>>;
        hasNext: boolean;
        slug: string | null;
      }>;
      isCloudflareChallengeHtml: (html: string) => boolean;
      extractCanonicalFilmSlug: (html: string, finalUrl?: string | null) => string | null;
    },
    requests,
    respond: (fn: typeof handler) => {
      handler = fn;
    },
  };
}

test("resolves IMDb ID via Stremboxd LID -> boxd.it redirect and parses reviews", async () => {
  const f = createClientFixture();
  const html = makeFilmHtml(
    "the-matrix",
    makeArticleHtml({
      author: "molly",
      authorPath: "/m__ollymac/",
      avatar: "https://a.ltrbxd.com/avatar.jpg",
      rating: "★★★★",
      lang: "en",
      text: "A timeless sci-fi classic.",
      date: "2026-01-10",
    }),
  );

  f.respond(async (url) => {
    if (url.includes("api.stremboxd.com") && url.endsWith("/meta/movie/tt0133093.json")) {
      return makeResponse({
        json: {
          meta: {
            id: "tt0133093",
            type: "movie",
            name: "The Matrix",
            links: [
              {
                name: "Letterboxd",
                category: "Letterboxd",
                url: "https://letterboxd.com/film/2a1m/",
              },
            ],
          },
        },
      });
    }
    if (url === "https://boxd.it/2a1m") {
      return makeResponse({
        body: html,
        finalUrl: "https://letterboxd.com/film/the-matrix/",
      });
    }
    return makeResponse({ status: 404 });
  });

  const result = await f.client.fetchLetterboxdReviewsDirect("tt0133093");
  assert.equal(result.slug, "the-matrix");
  assert.equal(result.reviews.length, 1);
  assert.equal(result.reviews[0]?.author, "molly");
  assert.equal(result.reviews[0]?.rating, "★★★★");
  assert.equal(result.reviews[0]?.authorUrl, "https://letterboxd.com/m__ollymac/");
  assert.equal(result.reviews[0]?.url, "https://letterboxd.com/film/the-matrix/reviews/");
  assert.ok(f.requests.includes("https://boxd.it/2a1m"));
  assert.ok(!f.requests.some((u) => u.includes("letterboxd.com/imdb/")));
});

test("reuses cached film slug on subsequent fetch without calling Stremboxd or boxd.it", async () => {
  const f = createClientFixture();
  const html = makeFilmHtml(
    "the-matrix",
    makeArticleHtml({
      author: "karsten",
      authorPath: "/karsten/",
      avatar: "https://a.ltrbxd.com/k.jpg",
      rating: "★★★★★",
      lang: "en",
      text: "Still unbeatable.",
    }),
  );

  f.respond(async (url) => {
    if (url.includes("api.stremboxd.com") && url.endsWith("/meta/movie/tt0133093.json")) {
      return makeResponse({
        json: {
          meta: {
            id: "tt0133093",
            type: "movie",
            name: "The Matrix",
            links: [
              {
                name: "Letterboxd",
                category: "Letterboxd",
                url: "https://letterboxd.com/film/2a1m/",
              },
            ],
          },
        },
      });
    }
    if (url === "https://boxd.it/2a1m" || url === "https://letterboxd.com/film/the-matrix/") {
      return makeResponse({ body: html, finalUrl: "https://letterboxd.com/film/the-matrix/" });
    }
    return makeResponse({ status: 404 });
  });

  await f.client.fetchLetterboxdReviewsDirect("tt0133093");
  const countAfterFirst = f.requests.length;

  const second = await f.client.fetchLetterboxdReviewsDirect("tt0133093");
  assert.equal(second.slug, "the-matrix");
  assert.equal(second.reviews.length, 1);
  assert.deepEqual(f.requests.slice(countAfterFirst), ["https://letterboxd.com/film/the-matrix/"]);
});

test("full-mode userToken resolves via /v1/resolve-film first and falls back to public meta on 404", async () => {
  const f = createClientFixture();
  const html = makeFilmHtml(
    "inception",
    makeArticleHtml({
      author: "ian",
      authorPath: "/ian/",
      avatar: "https://a.ltrbxd.com/i.jpg",
      rating: "★★★★½",
      lang: "en",
      text: "Dream within a dream.",
    }),
  );

  f.respond(async (url) => {
    if (url.includes("/v1/resolve-film?imdbId=tt1375666")) {
      return makeResponse({ json: { id: "1skk", name: "Inception" } });
    }
    if (url === "https://boxd.it/1skk") {
      return makeResponse({ body: html, finalUrl: "https://letterboxd.com/film/inception/" });
    }
    if (url.includes("/v1/resolve-film?imdbId=tt6751668")) {
      return makeResponse({ status: 404 });
    }
    if (url.includes("/meta/movie/tt6751668.json")) {
      return makeResponse({
        json: {
          meta: {
            id: "tt6751668",
            type: "movie",
            name: "Parasite",
            links: [
              {
                name: "Letterboxd",
                category: "Letterboxd",
                url: "https://letterboxd.com/film/hTha/",
              },
            ],
          },
        },
      });
    }
    if (url === "https://boxd.it/hTha") {
      return makeResponse({
        body: makeFilmHtml(
          "parasite-2019",
          makeArticleHtml({
            author: "bo",
            authorPath: "/bo/",
            avatar: "https://a.ltrbxd.com/b.jpg",
            rating: "★★★★★",
            lang: "en",
            text: "Masterpiece.",
          }),
        ),
        finalUrl: "https://letterboxd.com/film/parasite-2019/",
      });
    }
    return makeResponse({ status: 404 });
  });

  const directFull = await f.client.fetchLetterboxdReviewsDirect("tt1375666", {
    userToken: "jwt-token",
  });
  assert.equal(directFull.slug, "inception");
  assert.ok(!f.requests.some((u) => u.includes("/meta/movie/tt1375666.json")));

  const fallbackFull = await f.client.fetchLetterboxdReviewsDirect("tt6751668", {
    userToken: "jwt-token",
  });
  assert.equal(fallbackFull.slug, "parasite-2019");
  assert.equal(fallbackFull.reviews.length, 1);
});

test("falls back to Wikidata SPARQL P345 -> P6127 when Stremboxd has no match", async () => {
  const f = createClientFixture();
  const html = makeFilmHtml(
    "the-matrix",
    makeArticleHtml({
      author: "neo",
      authorPath: "/neo/",
      avatar: "https://a.ltrbxd.com/n.jpg",
      rating: "★★★★★",
      lang: "en",
      text: "Whoa.",
    }),
  );

  f.respond(async (url) => {
    if (url.includes("api.stremboxd.com")) {
      return makeResponse({ json: { meta: null } });
    }
    if (url.startsWith("https://query.wikidata.org/sparql")) {
      return makeResponse({
        json: { results: { bindings: [{ lb: { type: "literal", value: "the-matrix" } }] } },
      });
    }
    if (url === "https://letterboxd.com/film/the-matrix/") {
      return makeResponse({ body: html, finalUrl: "https://letterboxd.com/film/the-matrix/" });
    }
    return makeResponse({ status: 404 });
  });

  const result = await f.client.fetchLetterboxdReviewsDirect("tt0133093");
  assert.equal(result.slug, "the-matrix");
  assert.equal(result.reviews.length, 1);
  assert.ok(f.requests.some((u) => u.startsWith("https://query.wikidata.org/sparql")));
});

test("rejects non-film boxd.it redirect and falls back to Wikidata without caching bad slug", async () => {
  const f = createClientFixture();
  const filmHtml = makeFilmHtml(
    "1917",
    makeArticleHtml({
      author: "sam",
      authorPath: "/sam/",
      avatar: "https://a.ltrbxd.com/s.jpg",
      rating: "★★★★",
      lang: "en",
      text: "Incredible cinematography.",
    }),
  );

  f.respond(async (url) => {
    if (url.includes("api.stremboxd.com")) {
      return makeResponse({
        json: {
          meta: {
            id: "tt8579674",
            type: "movie",
            name: "1917",
            links: [
              {
                name: "Letterboxd",
                category: "Letterboxd",
                url: "https://letterboxd.com/film/1917/",
              },
            ],
          },
        },
      });
    }
    if (url === "https://boxd.it/1917") {
      return makeResponse({
        body: '<html><head><link rel="canonical" href="https://letterboxd.com/executive-producer/david-winters/"></head></html>',
        finalUrl: "https://letterboxd.com/executive-producer/david-winters/",
      });
    }
    if (url.startsWith("https://query.wikidata.org/sparql")) {
      return makeResponse({
        json: { results: { bindings: [{ lb: { type: "literal", value: "1917" } }] } },
      });
    }
    if (url === "https://letterboxd.com/film/1917/") {
      return makeResponse({ body: filmHtml, finalUrl: "https://letterboxd.com/film/1917/" });
    }
    return makeResponse({ status: 404 });
  });

  const result = await f.client.fetchLetterboxdReviewsDirect("tt8579674");
  assert.equal(result.slug, "1917");
  assert.equal(result.reviews.length, 1);
  assert.equal(cache.getCachedFilmSlug("tt8579674"), "1917");
});

test("extractCanonicalFilmSlug rejects traversal, subpages, and third-party finalUrl", () => {
  const f = createClientFixture();
  assert.equal(
    f.client.extractCanonicalFilmSlug("", "https://letterboxd.com/film/the-matrix/members/"),
    null,
  );
  assert.equal(
    f.client.extractCanonicalFilmSlug("", "https://letterboxd.com/film/../admin/"),
    null,
  );
  assert.equal(
    f.client.extractCanonicalFilmSlug("", "https://letterboxd.com/film/foo%2fbar/"),
    null,
  );
  assert.equal(
    f.client.extractCanonicalFilmSlug(
      '<link rel="canonical" href="https://letterboxd.com/film/the-matrix/">',
      "https://attacker.example/fake",
    ),
    null,
  );
  assert.equal(
    f.client.extractCanonicalFilmSlug("", "https://letterboxd.com/film/The-Matrix/"),
    "the-matrix",
  );
});

test("Cloudflare detection avoids false positives on 200 OK film reviews and short-circuits Wikidata", async () => {
  const f = createClientFixture();
  assert.equal(
    f.client.isCloudflareChallengeHtml(
      makeFilmHtml(
        "just-a-moment",
        makeArticleHtml({
          author: "alice",
          authorPath: "/alice/",
          avatar: "https://a.ltrbxd.com/a.jpg",
          rating: "★★★★",
          lang: "en",
          text: "Just a moment of pure cinema.",
        }),
      ),
    ),
    false,
  );
  assert.equal(
    f.client.isCloudflareChallengeHtml("<html><title>Just a moment...</title></html>"),
    true,
  );

  f.respond(async (url) => {
    if (url.includes("api.stremboxd.com")) {
      return makeResponse({
        json: {
          meta: {
            id: "tt0133093",
            type: "movie",
            name: "The Matrix",
            links: [
              {
                name: "Letterboxd",
                category: "Letterboxd",
                url: "https://letterboxd.com/film/2a1m/",
              },
            ],
          },
        },
      });
    }
    if (url === "https://boxd.it/2a1m") {
      return makeResponse({
        status: 200,
        body: "<html><script>window._cf_chl_opt = {};</script></html>",
      });
    }
    return makeResponse({ status: 404 });
  });

  const result = await f.client.fetchLetterboxdReviewsDirect("tt0133093");
  assert.deepEqual(result, { reviews: [], hasNext: false, slug: null });
  assert.equal(
    f.requests.some((u) => u.startsWith("https://query.wikidata.org/sparql")),
    false,
    "Cloudflare challenge should short-circuit before fanning out to Wikidata",
  );
});

test("rejects wrong-film IMDb mismatch and evicts 404 cached slugs", async () => {
  const f = createClientFixture();
  cache.setCachedFilmSlug("tt0133093", "stale-slug");
  const wrongFilmHtml = `<!doctype html><html><head><link rel="canonical" href="https://letterboxd.com/film/other-film/"></head><body><a href="https://www.imdb.com/title/tt9999999/">IMDb</a></body></html>`;

  f.respond(async (url) => {
    if (url === "https://letterboxd.com/film/stale-slug/") {
      return makeResponse({ status: 404 });
    }
    if (url.includes("api.stremboxd.com")) {
      return makeResponse({
        json: {
          meta: {
            id: "tt0133093",
            type: "movie",
            name: "The Matrix",
            links: [
              {
                name: "Letterboxd",
                category: "Letterboxd",
                url: "https://boxd.it/wrong1",
              },
            ],
          },
        },
      });
    }
    if (url === "https://boxd.it/wrong1") {
      return makeResponse({
        body: wrongFilmHtml,
        finalUrl: "https://letterboxd.com/film/other-film/",
      });
    }
    return makeResponse({ status: 404 });
  });

  const res = await f.client.fetchLetterboxdReviewsDirect("tt0133093");
  assert.deepEqual(res, { reviews: [], hasNext: false, slug: null });
  assert.equal(cache.getCachedFilmSlug("tt0133093"), undefined);
});

test("to-meta preserves canonical short slugs like 1917, up, dune, se7en, m3gan, 8mm", () => {
  assert.equal(
    normalizeStremboxdFilmUrl("https://letterboxd.com/film/1917/", true),
    "https://letterboxd.com/film/1917/",
  );
  assert.equal(
    normalizeStremboxdFilmUrl("https://letterboxd.com/film/up/", true),
    "https://letterboxd.com/film/up/",
  );
  assert.equal(
    normalizeStremboxdFilmUrl("https://letterboxd.com/film/dune/", true),
    "https://letterboxd.com/film/dune/",
  );
  assert.equal(
    normalizeStremboxdFilmUrl("https://letterboxd.com/film/se7en/", false),
    "https://letterboxd.com/film/se7en/",
  );
  assert.equal(
    normalizeStremboxdFilmUrl("https://letterboxd.com/film/m3gan/", false),
    "https://letterboxd.com/film/m3gan/",
  );
  assert.equal(
    normalizeStremboxdFilmUrl("https://letterboxd.com/film/8mm/", false),
    "https://letterboxd.com/film/8mm/",
  );
});

test("detects Cloudflare challenge HTML including single-underscore _cf_chl_opt", async () => {
  const f = createClientFixture();
  assert.equal(
    f.client.isCloudflareChallengeHtml("<html><title>Just a moment...</title></html>"),
    true,
  );
  assert.equal(
    f.client.isCloudflareChallengeHtml("<script>window._cf_chl_opt = {};</script>"),
    true,
  );
  assert.equal(f.client.isCloudflareChallengeHtml("<html><title>The Matrix</title></html>"), false);

  f.respond(async (url) => {
    if (url.includes("api.stremboxd.com")) {
      return makeResponse({
        json: {
          meta: {
            id: "tt0133093",
            type: "movie",
            name: "The Matrix",
            links: [
              {
                name: "Letterboxd",
                category: "Letterboxd",
                url: "https://letterboxd.com/film/2a1m/",
              },
            ],
          },
        },
      });
    }
    if (url === "https://boxd.it/2a1m") {
      return makeResponse({
        status: 200,
        body: "<html><script>window._cf_chl_opt = {};</script></html>",
      });
    }
    return makeResponse({ status: 404 });
  });

  const result = await f.client.fetchLetterboxdReviewsDirect("tt0133093");
  assert.deepEqual(result, { reviews: [], hasNext: false, slug: null });
});

test("to-meta normalizes Stremboxd LID links to boxd.it while preserving canonical slugs", () => {
  assert.equal(
    normalizeStremboxdFilmUrl("https://letterboxd.com/film/2a1m/", true),
    "https://boxd.it/2a1m",
  );
  assert.equal(
    normalizeStremboxdFilmUrl("https://letterboxd.com/film/QFEO/", true),
    "https://boxd.it/QFEO",
  );
  assert.equal(
    normalizeStremboxdFilmUrl("https://letterboxd.com/film/2a1m/", false),
    "https://boxd.it/2a1m",
  );
  assert.equal(
    normalizeStremboxdFilmUrl("https://letterboxd.com/film/QFEO/", false),
    "https://boxd.it/QFEO",
  );

  assert.equal(
    normalizeStremboxdFilmUrl("https://letterboxd.com/film/the-matrix/", false),
    "https://letterboxd.com/film/the-matrix/",
  );
  assert.equal(
    normalizeStremboxdFilmUrl("https://letterboxd.com/film/1917/", false),
    "https://letterboxd.com/film/1917/",
  );
  assert.equal(
    normalizeStremboxdFilmUrl("https://letterboxd.com/film/up/", false),
    "https://letterboxd.com/film/up/",
  );

  const meta = stremboxdMetaToMeta({
    id: "tt0133093",
    type: "movie",
    name: "The Matrix",
    links: [
      { name: "Letterboxd", category: "Letterboxd", url: "https://letterboxd.com/film/2a1m/" },
    ],
  });
  assert.equal(meta.links?.[0]?.url, "https://boxd.it/2a1m");
  assert.equal(letterboxdFilmUrl(meta), "https://boxd.it/2a1m");
});
