import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MIN_REQUEST_INTERVAL_MS,
  REQUEST_TIMEOUT_MS,
  resetItunesRateLimiter,
  searchItunesForBrand,
  trackNameMatchesTerm,
  type FetchLike,
  type ItunesAppResult,
} from "../src/itunes.ts";
import { createLogger } from "../src/shared/logger.ts";
import type { Brand } from "../src/shared/schema.ts";

const tempDirs: string[] = [];

function makeTempRawDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "getem-itunes-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  resetItunesRateLimiter();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function createFakeClock(startMs = Date.parse("2026-12-21T15:00:00.000Z")) {
  let currentMs = startMs;
  const sleeps: number[] = [];

  return {
    nowFn: () => currentMs,
    sleepFn: async (ms: number) => {
      sleeps.push(ms);
      currentMs += ms;
    },
    sleeps,
    advance: (ms: number) => {
      currentMs += ms;
    },
  };
}

function jsonResponse(results: ItunesAppResult[], status = 200): Response {
  return new Response(
    JSON.stringify({ resultCount: results.length, results }),
    {
      status,
      headers: { "Content-Type": "application/json" },
    },
  );
}

const baseAppBrand: Brand = {
  brand_id: "spotify-se",
  segment: "app",
  brand_name: "Spotify",
  search_terms: ["Spotify"],
  official_domains: ["spotify.com"],
  official_fb_page_ids: ["111222"],
  app_store_id: "324684580",
  official_developer_id: "324684583",
  shop_search_done: false,
  known_fake_warning: false,
};

describe("T6 iTunes App Store clone search", () => {
  test("never flags official developer or official app_store_id, and flags clone with 1-based pre-filter rank", async () => {
    const rawDir = makeTempRawDir();
    const clock = createFakeClock();
    const logger = createLogger({ silent: true });

    const fetchFn: FetchLike = async () =>
      jsonResponse([
        // Rank 1: Official developer + official app ID -> excluded
        {
          trackId: 324684580,
          trackName: "Spotify: Music and Podcasts",
          trackViewUrl: "https://apps.apple.com/se/app/spotify/id324684580",
          artistId: 324684583,
          sellerName: "Spotify",
        },
        // Rank 2: Official developer (different companion app) -> excluded
        {
          trackId: 999000111,
          trackName: "Spotify for Artists",
          trackViewUrl: "https://apps.apple.com/se/app/spotify-artists/id999000111",
          artistId: 324684583,
          sellerName: "Spotify",
        },
        // Rank 3: Unrelated app name -> not flagged
        {
          trackId: 888000222,
          trackName: "SoundCloud Music",
          trackViewUrl: "https://apps.apple.com/se/app/soundcloud/id888000222",
          artistId: 777666555,
          sellerName: "SoundCloud",
        },
        // Rank 4: Official app_store_id even if developer differs -> excluded
        {
          trackId: 324684580,
          trackName: "Spotify Mirror",
          trackViewUrl: "https://apps.apple.com/se/app/spotify/id324684580",
          artistId: 123456789,
          sellerName: "Other Entity",
        },
        // Rank 5: Clone app -> flagged with rank 5 (1-based before filtering)
        {
          trackId: 555666777,
          trackName: "Spötify Free Downloader",
          trackViewUrl: "https://apps.apple.com/se/app/clone/id555666777",
          artistId: 11223344,
          sellerName: "Shady Dev LLC",
        },
      ]);

    const result = await searchItunesForBrand(baseAppBrand, {
      logger,
      rawDir,
      storefronts: ["se"],
      fetchFn,
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
    });

    expect(result.failures).toEqual([]);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toEqual({
      finding_id: "app_se_555666777",
      type: "app_store",
      brand_id: "spotify-se",
      segment: "app",
      brand_name: "Spotify",
      flag_reason: "app_name_match:Spotify",
      review_url: "https://apps.apple.com/se/app/clone/id555666777",
      detected_at: "2026-12-21T15:00:00.000Z",
      verdict: "",
      storefront: "se",
      app_id: "555666777",
      app_name: "Spötify Free Downloader",
      developer_id: "11223344",
      developer_name: "Shady Dev LLC",
      rank: 5,
    });
  });

  test("flags when official_developer_id is missing and adds official_developer_unknown", async () => {
    const rawDir = makeTempRawDir();
    const clock = createFakeClock();
    const logger = createLogger({ silent: true });

    const brandNoDev: Brand = {
      ...baseAppBrand,
      official_developer_id: undefined,
    };

    const fetchFn: FetchLike = async () =>
      jsonResponse([
        // Official app_store_id is still excluded
        {
          trackId: 324684580,
          trackName: "Spotify",
          trackViewUrl: "https://apps.apple.com/us/app/spotify/id324684580",
          artistId: 324684583,
          artistName: "Spotify",
        },
        // Another app gets flagged with official_developer_unknown
        {
          trackId: 444555666,
          trackName: "Spotify Helper",
          trackViewUrl: "https://apps.apple.com/us/app/helper/id444555666",
          artistId: 99887766,
          artistName: "Unknown Dev",
        },
      ]);

    const result = await searchItunesForBrand(brandNoDev, {
      logger,
      rawDir,
      storefronts: ["us"],
      fetchFn,
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
    });

    expect(result.failures).toEqual([]);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.flag_reason).toBe(
      "app_name_match:Spotify; official_developer_unknown",
    );
    expect(result.findings[0]?.type).toBe("app_store");
    if (result.findings[0]?.type === "app_store") {
      expect(result.findings[0].rank).toBe(2);
    }
  });

  test("deduplicates same app found by two terms in one storefront, keeping the best rank", async () => {
    const rawDir = makeTempRawDir();
    const clock = createFakeClock();
    const logger = createLogger({ silent: true });

    const multiTermBrand: Brand = {
      ...baseAppBrand,
      brand_id: "lansforsakringar",
      brand_name: "Länsförsäkringar",
      search_terms: ["Länsförsäkringar", "LF"],
      official_developer_id: "423625205",
      app_store_id: "423625202",
    };

    const fetchFn: FetchLike = async (input) => {
      const url = new URL(String(input));
      const term = url.searchParams.get("term");
      if (term === "Länsförsäkringar") {
        return jsonResponse([
          {
            trackId: 1001,
            trackName: "Other Finance App",
            trackViewUrl: "https://apps.apple.com/se/app/a/id1001",
            artistId: 9001,
          },
          {
            trackId: 1002,
            trackName: "Another Bank",
            trackViewUrl: "https://apps.apple.com/se/app/b/id1002",
            artistId: 9002,
          },
          {
            trackId: 1003,
            trackName: "Another Wallet",
            trackViewUrl: "https://apps.apple.com/se/app/c/id1003",
            artistId: 9003,
          },
          // Clone appears at rank 4 for first term
          {
            trackId: 777888999,
            trackName: "Lansforsakringar LF Guide",
            trackViewUrl: "https://apps.apple.com/se/app/clone/id777888999",
            artistId: 555444,
            sellerName: "Fake Finance",
          },
        ]);
      }

      // Second term ("LF") finds Golf (no match, short term < 4 chars) and same clone at rank 2
      return jsonResponse([
        {
          trackId: 2001,
          trackName: "Golf Scorecard Pro",
          trackViewUrl: "https://apps.apple.com/se/app/golf/id2001",
          artistId: 8001,
        },
        {
          trackId: 777888999,
          trackName: "Lansforsakringar LF Guide",
          trackViewUrl: "https://apps.apple.com/se/app/clone/id777888999",
          artistId: 555444,
          sellerName: "Fake Finance",
        },
      ]);
    };

    expect(trackNameMatchesTerm("Golf Scorecard Pro", "LF")).toBe(false);
    expect(trackNameMatchesTerm("LF Bank Guide", "LF")).toBe(true);

    const result = await searchItunesForBrand(multiTermBrand, {
      logger,
      rawDir,
      storefronts: ["se"],
      fetchFn,
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
    });

    expect(result.failures).toEqual([]);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.finding_id).toBe("app_se_777888999");
    if (result.findings[0]?.type === "app_store") {
      expect(result.findings[0].rank).toBe(2);
    }
  });

  test("retries on 429 with exponential backoff and succeeds", async () => {
    const rawDir = makeTempRawDir();
    const clock = createFakeClock();
    const logger = createLogger({ silent: true });

    let calls = 0;
    const callTimes: number[] = [];

    const fetchFn: FetchLike = async () => {
      calls += 1;
      callTimes.push(clock.nowFn());
      if (calls === 1) {
        return new Response("Too Many Requests", { status: 429 });
      }
      if (calls === 2) {
        return new Response("Service Unavailable", { status: 503 });
      }
      return jsonResponse([
        {
          trackId: 123456,
          trackName: "Spotify Clone",
          trackViewUrl: "https://apps.apple.com/se/app/clone/id123456",
          artistId: 999888,
        },
      ]);
    };

    const result = await searchItunesForBrand(baseAppBrand, {
      logger,
      rawDir,
      storefronts: ["se"],
      fetchFn,
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
    });

    expect(calls).toBe(3);
    expect(result.failures).toEqual([]);
    expect(result.findings).toHaveLength(1);
    // Exponential backoff: 3500ms after 1st fail, 7000ms after 2nd fail
    expect(clock.sleeps).toEqual([3500, 7000]);
    expect(callTimes[1]! - callTimes[0]!).toBe(3500);
    expect(callTimes[2]! - callTimes[1]!).toBe(7000);
  });

  test("logs failure, returns it to caller, never caches on 4 failures, and continues remaining storefronts", async () => {
    const rawDir = makeTempRawDir();
    const clock = createFakeClock();
    const logged: string[] = [];
    const logger = createLogger({
      silent: true,
      sink: (line) => logged.push(line),
    });

    const attemptsByCountry = new Map<string, number>();

    const fetchFn: FetchLike = async (input) => {
      const url = new URL(String(input));
      const country = url.searchParams.get("country")!;
      attemptsByCountry.set(country, (attemptsByCountry.get(country) ?? 0) + 1);

      if (country === "us") {
        return new Response("Forbidden", { status: 403 });
      }
      if (country === "gb") {
        throw new Error("ECONNRESET");
      }
      return jsonResponse([
        {
          trackId: 654321,
          trackName: "Spotify Unofficial",
          trackViewUrl: "https://apps.apple.com/se/app/unofficial/id654321",
          artistId: 222333,
        },
      ]);
    };

    const result = await searchItunesForBrand(baseAppBrand, {
      logger,
      rawDir,
      storefronts: ["us", "gb", "se"],
      fetchFn,
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
    });

    expect(attemptsByCountry.get("us")).toBe(4);
    expect(attemptsByCountry.get("gb")).toBe(4);
    expect(attemptsByCountry.get("se")).toBe(1);

    expect(result.failures).toHaveLength(2);
    expect(result.failures[0]).toEqual({
      brand_id: "spotify-se",
      storefront: "us",
      term: "Spotify",
      attempts: 4,
      error: "HTTP 403",
      http_status: 403,
    });
    expect(result.failures[1]).toEqual({
      brand_id: "spotify-se",
      storefront: "gb",
      term: "Spotify",
      attempts: 4,
      error: "ECONNRESET",
    });

    // Logged both failures
    expect(logged.filter((l) => l.includes("iTunes search failed"))).toHaveLength(
      2,
    );

    // Only successful "se" response is cached (never cache failures)
    const cacheDir = join(rawDir, "spotify-se", "itunes");
    expect(existsSync(cacheDir)).toBe(true);
    const cachedFiles = readdirSync(cacheDir);
    expect(cachedFiles).toHaveLength(1);
    expect(cachedFiles[0]?.startsWith("se_")).toBe(true);

    // Continued and returned the "se" finding
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.finding_id).toBe("app_se_654321");
  });

  test("dtc brand makes zero calls and returns empty results", async () => {
    const rawDir = makeTempRawDir();
    const clock = createFakeClock();
    const logger = createLogger({ silent: true });

    const dtcBrand: Brand = {
      brand_id: "ahlens",
      segment: "dtc",
      brand_name: "Åhléns",
      search_terms: ["Åhléns"],
      official_domains: ["ahlens.se"],
      official_fb_page_ids: ["111222333"],
      app_store_id: undefined,
      official_developer_id: undefined,
      shop_search_done: false,
      known_fake_warning: false,
    };

    let fetchCalls = 0;
    const fetchFn: FetchLike = async () => {
      fetchCalls += 1;
      return jsonResponse([]);
    };

    const result = await searchItunesForBrand(dtcBrand, {
      logger,
      rawDir,
      fetchFn,
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
    });

    expect(fetchCalls).toBe(0);
    expect(clock.sleeps).toEqual([]);
    expect(result).toEqual({ findings: [], failures: [] });
  });

  test("second run makes zero calls and produces identical output using cached fetched_at", async () => {
    const rawDir = makeTempRawDir();
    const clock = createFakeClock(Date.parse("2026-12-21T15:00:00.000Z"));
    const logger = createLogger({ silent: true });

    let fetchCalls = 0;
    const fetchFn: FetchLike = async (input) => {
      fetchCalls += 1;
      const url = new URL(String(input));
      const country = url.searchParams.get("country");
      return jsonResponse([
        {
          trackId: 901234,
          trackName: `Spotify Clone ${country}`,
          trackViewUrl: `https://apps.apple.com/${country}/app/clone/id901234`,
          artistId: 555111,
          sellerName: "Clone Maker",
        },
      ]);
    };

    const firstRun = await searchItunesForBrand(baseAppBrand, {
      logger,
      rawDir,
      fetchFn,
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
    });

    expect(fetchCalls).toBe(3); // us, gb, se
    expect(firstRun.findings).toHaveLength(3);

    // Advance clock by 2 hours before second run
    clock.advance(2 * 60 * 60 * 1000);
    const sleepsBeforeSecond = clock.sleeps.length;

    const secondRun = await searchItunesForBrand(baseAppBrand, {
      logger,
      rawDir,
      fetchFn,
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
    });

    expect(fetchCalls).toBe(3); // Zero additional calls
    expect(clock.sleeps.length).toBe(sleepsBeforeSecond); // Zero sleeps on cache hit
    expect(secondRun).toEqual(firstRun); // Byte-for-byte identical including detected_at
  });

  test("enforces sequential requests with at least 3.5 seconds between requests and correct query params", async () => {
    const rawDir = makeTempRawDir();
    const clock = createFakeClock(Date.parse("2026-12-21T15:00:00.000Z"));
    const logger = createLogger({ silent: true });

    const requestLog: Array<{ url: string; time: number }> = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const fetchFn: FetchLike = async (input) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      requestLog.push({ url: String(input), time: clock.nowFn() });
      inFlight -= 1;
      return jsonResponse([]);
    };

    const twoTermBrand: Brand = {
      ...baseAppBrand,
      search_terms: ["Spotify", "Spotify Music"],
    };

    await searchItunesForBrand(twoTermBrand, {
      logger,
      rawDir,
      fetchFn,
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
    });

    // 3 storefronts * 2 terms = 6 sequential requests
    expect(maxInFlight).toBe(1);
    expect(requestLog).toHaveLength(6);

    for (const req of requestLog) {
      const parsed = new URL(req.url);
      expect(parsed.origin + parsed.pathname).toBe(
        "https://itunes.apple.com/search",
      );
      expect(parsed.searchParams.get("entity")).toBe("software");
      expect(parsed.searchParams.get("limit")).toBe("10");
      expect(["us", "gb", "se"]).toContain(
        parsed.searchParams.get("country") ?? "",
      );
    }

    for (let i = 1; i < requestLog.length; i++) {
      const gap = requestLog[i]!.time - requestLog[i - 1]!.time;
      expect(gap).toBeGreaterThanOrEqual(MIN_REQUEST_INTERVAL_MS);
    }
  });

  test("shares 3.5 s spacing across two separate brands in the same run", async () => {
    const rawDir = makeTempRawDir();
    const clock = createFakeClock(Date.parse("2026-12-21T15:00:00.000Z"));
    const logger = createLogger({ silent: true });

    const callTimes: number[] = [];
    const fetchFn: FetchLike = async () => {
      callTimes.push(clock.nowFn());
      return jsonResponse([]);
    };

    const brandA: Brand = { ...baseAppBrand, brand_id: "brand-a" };
    const brandB: Brand = {
      ...baseAppBrand,
      brand_id: "brand-b",
      brand_name: "Klarna",
      search_terms: ["Klarna"],
    };

    await searchItunesForBrand(brandA, {
      logger,
      rawDir,
      storefronts: ["se"],
      fetchFn,
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
    });

    await searchItunesForBrand(brandB, {
      logger,
      rawDir,
      storefronts: ["se"],
      fetchFn,
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
    });

    expect(callTimes).toHaveLength(2);
    expect(callTimes[1]! - callTimes[0]!).toBeGreaterThanOrEqual(
      MIN_REQUEST_INTERVAL_MS,
    );
  });

  test("20 s timeout covers response body, treats timeout as network error, retries and succeeds", async () => {
    const rawDir = makeTempRawDir();
    const clock = createFakeClock();
    const logger = createLogger({ silent: true });

    let calls = 0;
    const requestedTimeouts: number[] = [];
    let pendingTimer: (() => void) | undefined;

    const setTimeoutFn = (cb: () => void, ms: number) => {
      requestedTimeouts.push(ms);
      pendingTimer = cb;
      return 1;
    };
    const clearTimeoutFn = () => {
      pendingTimer = undefined;
    };

    const fetchFn: FetchLike = async (_input, init) => {
      calls += 1;
      if (calls === 1) {
        // Headers arrive with HTTP 200, but body hangs until timeout fires
        const hangingResponse = {
          ok: true,
          status: 200,
          text: () =>
            new Promise<string>((_, reject) => {
              init?.signal?.addEventListener("abort", () =>
                reject(new Error("aborted")),
              );
              // Trigger the fake timeout callback while awaiting the body
              queueMicrotask(() => pendingTimer?.());
            }),
        } as unknown as Response;
        return hangingResponse;
      }

      return jsonResponse([
        {
          trackId: 333444,
          trackName: "Spotify Clone After Timeout",
          trackViewUrl: "https://apps.apple.com/se/app/clone/id333444",
          artistId: 888999,
          sellerName: "Clone Inc",
        },
      ]);
    };

    const result = await searchItunesForBrand(baseAppBrand, {
      logger,
      rawDir,
      storefronts: ["se"],
      fetchFn,
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
      setTimeoutFn,
      clearTimeoutFn,
    });

    expect(calls).toBe(2);
    expect(requestedTimeouts).toEqual([REQUEST_TIMEOUT_MS, REQUEST_TIMEOUT_MS]);
    expect(clock.sleeps).toEqual([MIN_REQUEST_INTERVAL_MS]);
    expect(result.failures).toEqual([]);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.finding_id).toBe("app_se_333444");
  });

  test("logs and skips results with missing or invalid fields without losing good findings", async () => {
    const rawDir = makeTempRawDir();
    const clock = createFakeClock();
    const logged: string[] = [];
    const logger = createLogger({
      silent: true,
      sink: (line) => logged.push(line),
    });

    const fetchFn: FetchLike = async () =>
      jsonResponse([
        // Rank 1: Good clone
        {
          trackId: 111111,
          trackName: "Spotify Good Clone 1",
          trackViewUrl: "https://apps.apple.com/se/app/good1/id111111",
          artistId: 900001,
          sellerName: "Clone A",
        },
        // Rank 2: Bad result — missing trackViewUrl
        {
          trackId: 222222,
          trackName: "Spotify Missing Url",
          artistId: 900002,
        },
        // Rank 3: Bad result — invalid trackViewUrl (fails Zod validation)
        {
          trackId: 333333,
          trackName: "Spotify Bad Url",
          trackViewUrl: "not-a-valid-url",
          artistId: 900003,
        },
        // Rank 4: Good clone after bad results (must not be lost!)
        {
          trackId: 444444,
          trackName: "Spotify Good Clone 2",
          trackViewUrl: "https://apps.apple.com/se/app/good2/id444444",
          artistId: 900004,
          sellerName: "Clone B",
        },
      ]);

    const result = await searchItunesForBrand(baseAppBrand, {
      logger,
      rawDir,
      storefronts: ["se"],
      fetchFn,
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
    });

    expect(result.failures).toEqual([]);
    expect(result.findings).toHaveLength(2);
    expect(result.findings.map((f) => f.finding_id)).toEqual([
      "app_se_111111",
      "app_se_444444",
    ]);
    if (result.findings[0]?.type === "app_store") {
      expect(result.findings[0].rank).toBe(1);
    }
    if (result.findings[1]?.type === "app_store") {
      expect(result.findings[1].rank).toBe(4);
    }

    expect(
      logged.some((l) => l.includes("missing required fields")),
    ).toBe(true);
    expect(logged.some((l) => l.includes("invalid fields"))).toBe(true);
  });
});
