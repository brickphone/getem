import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "playwright";
import {
  captureLandingSites,
  createSiteCaptureSession,
  detectPlatformHints,
  isMetaHost,
  isPublicHostname,
  resolveTargetUrl,
  type MetaAdItem,
} from "../src/capture.ts";
import { createLogger } from "../src/shared/logger.ts";

let server: ReturnType<typeof Bun.serve>;
let baseUrl: string;
let browser: Browser;
const hitCounts = new Map<string, number>();
const tempDirs: string[] = [];

function makeTempDirs(): { rawDir: string; screenshotsDir: string } {
  const root = mkdtempSync(join(tmpdir(), "getem-capture-test-"));
  tempDirs.push(root);
  return {
    rawDir: join(root, "raw"),
    screenshotsDir: join(root, "screenshots"),
  };
}

function makeMetaAd(overrides: Partial<MetaAdItem> = {}): MetaAdItem {
  return {
    finding_id: "ad_1001",
    type: "meta_ad",
    brand_id: "ahlens",
    segment: "dtc",
    brand_name: "Åhléns",
    flag_reason: "page_name_match:Åhléns",
    review_url: "https://www.facebook.com/ads/library/?id=1001",
    detected_at: "2026-12-21T15:00:00.000Z",
    verdict: "",
    ad_id: "1001",
    page_id: "999000",
    severity: "high",
    ...overrides,
  };
}

beforeAll(async () => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname;
      hitCounts.set(path, (hitCounts.get(path) ?? 0) + 1);

      if (path === "/normal") {
        return new Response(
          `<!doctype html>
          <html>
            <head>
              <title>Fake Store</title>
              <meta name="x-assets" content="https://cdn.shopify.com/s/files/theme.js https://js.stripe.com/v3/ https://x.klarnacdn.net/kp/lib/v1/api.js https://www.paypal.com/sdk/js" />
            </head>
            <body>
              <h1>Mega Sale</h1>
              <div class="shopify-section" data-stripe="pk_test" data-klarna="klarna-placement"></div>
            </body>
          </html>`,
          {
            status: 200,
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "X-ShopId": "123456",
            },
          },
        );
      }

      if (path === "/manual-target") {
        return new Response(
          "<!doctype html><html><body><h1>Manual Priority Page</h1><div class='woocommerce'></div></body></html>",
          {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          },
        );
      }

      if (path === "/not-found") {
        return new Response(
          "<!doctype html><html><body><h1>404 Store Closed</h1></body></html>",
          {
            status: 404,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          },
        );
      }

      if (path === "/slow") {
        await new Promise((resolve) => setTimeout(resolve, 2500));
        return new Response("too slow", { status: 200 });
      }

      if (path === "/download") {
        return new Response("fake-binary-payload", {
          status: 200,
          headers: {
            "Content-Type": "application/octet-stream",
            "Content-Disposition": 'attachment; filename="malware.apk"',
          },
        });
      }

      if (path === "/popup-dialog") {
        return new Response(
          `<!doctype html>
          <html>
            <body>
              <h1>Popup & Dialog Page</h1>
              <script>
                window.open('/normal', '_blank');
                alert('Blocked alert');
                confirm('Blocked confirm');
              </script>
            </body>
          </html>`,
          {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          },
        );
      }

      if (path === "/redirect-meta") {
        return new Response(null, {
          status: 302,
          headers: { Location: "https://www.facebook.com/fake-page" },
        });
      }

      if (path === "/js-redirect-meta") {
        return new Response(
          `<!doctype html><html><body><script>window.location.href = "https://www.instagram.com/fake/";</script></body></html>`,
          {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          },
        );
      }

      return new Response("ok", { status: 200 });
    },
  });

  baseUrl = `http://127.0.0.1:${server.port}`;
  browser = await chromium.launch();
});

afterEach(() => {
  hitCounts.clear();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

afterAll(async () => {
  await browser?.close();
  server?.stop(true);
});

describe("T5 URL selection & safety checks", () => {
  test("prefers landing_url_manual > landing_url > landing_domain, blocks official/Meta/private hosts", () => {
    expect(isMetaHost("www.facebook.com")).toBe(true);
    expect(isMetaHost("instagram.com")).toBe(true);
    expect(isMetaHost("fb.me")).toBe(true);
    expect(isMetaHost("example.com")).toBe(false);

    expect(isPublicHostname("example.com")).toBe(true);
    expect(isPublicHostname("127.0.0.1")).toBe(false);
    expect(isPublicHostname("::1")).toBe(false);
    expect(isPublicHostname("localhost")).toBe(false);
    expect(isPublicHostname("shop.localhost")).toBe(false);

    // Official domain -> needs_manual_url
    expect(
      resolveTargetUrl(makeMetaAd({ landing_domain: "shop.ahlens.se" }), [
        "ahlens.se",
      ]),
    ).toEqual({ ok: false, capture_error: "needs_manual_url" });

    // Meta host -> needs_manual_url
    expect(
      resolveTargetUrl(
        makeMetaAd({ landing_url: "https://www.facebook.com/somepage" }),
        ["ahlens.se"],
      ),
    ).toEqual({ ok: false, capture_error: "needs_manual_url" });

    // IP / localhost without test override -> no_landing_url
    expect(
      resolveTargetUrl(
        makeMetaAd({ landing_url: "http://127.0.0.1:8080/deal" }),
        ["ahlens.se"],
      ),
    ).toEqual({ ok: false, capture_error: "no_landing_url" });

    // No URL at all -> no_landing_url
    expect(resolveTargetUrl(makeMetaAd(), ["ahlens.se"])).toEqual({
      ok: false,
      capture_error: "no_landing_url",
    });

    // Manual URL overrides official landing_url
    expect(
      resolveTargetUrl(
        makeMetaAd({
          landing_url: "https://ahlens.se/",
          landing_url_manual: "https://fake-ahlens.com/deal",
        }),
        ["ahlens.se"],
      ),
    ).toEqual({
      ok: true,
      url: "https://fake-ahlens.com/deal",
      hostname: "fake-ahlens.com",
    });

    // Platform hints detector covers all 6 platforms
    expect(
      detectPlatformHints({
        html: '<script src="https://cdn.shoplazza.com/a.js"></script><div class="woocommerce"></div>',
        headers: {},
        urls: [],
      }),
    ).toEqual(["Shoplazza", "WooCommerce"]);
  });
});

describe("T5 Playwright site capture (local server only)", () => {
  test("captures normal page with full-page screenshot, status, final_url, platform_hints, and never sets ad_screenshot_path", async () => {
    const { rawDir, screenshotsDir } = makeTempDirs();
    const logger = createLogger({ silent: true });

    const [result] = await captureLandingSites(
      [makeMetaAd({ landing_url: `${baseUrl}/normal` })],
      ["ahlens.se"],
      {
        logger,
        rawDir,
        screenshotsDir,
        allowPrivateHosts: true,
        browser,
      },
    );

    expect(result?.type).toBe("meta_ad");
    if (result?.type === "meta_ad") {
      expect(result.http_status).toBe(200);
      expect(result.final_url).toBe(`${baseUrl}/normal`);
      expect(result.capture_error).toBeUndefined();
      expect(result.ad_screenshot_path).toBeUndefined();
      expect(result.landing_screenshot_path).toBe(
        join(screenshotsDir, "_sites", "127.0.0.1.png"),
      );
      expect(existsSync(result.landing_screenshot_path!)).toBe(true);
      expect(statSync(result.landing_screenshot_path!).size).toBeGreaterThan(0);
      expect(result.platform_hints).toEqual([
        "Shopify",
        "Stripe",
        "Klarna",
        "PayPal",
      ]);
    }
    expect(hitCounts.get("/normal")).toBe(1);
  });

  test("captures HTTP 404 page cleanly with status 404 and screenshot", async () => {
    const { rawDir, screenshotsDir } = makeTempDirs();
    const logger = createLogger({ silent: true });

    const [result] = await captureLandingSites(
      [makeMetaAd({ landing_url: `${baseUrl}/not-found` })],
      ["ahlens.se"],
      { logger, rawDir, screenshotsDir, allowPrivateHosts: true, browser },
    );

    expect(result?.type).toBe("meta_ad");
    if (result?.type === "meta_ad") {
      expect(result.http_status).toBe(404);
      expect(result.final_url).toBe(`${baseUrl}/not-found`);
      expect(result.capture_error).toBeUndefined();
      expect(existsSync(result.landing_screenshot_path!)).toBe(true);
    }
  });

  test("handles dead host with capture_error, no screenshot, no retries, and caches failure", async () => {
    const { rawDir, screenshotsDir } = makeTempDirs();
    const logger = createLogger({ silent: true });

    // Port 1 on loopback refuses connection immediately
    const [result] = await captureLandingSites(
      [makeMetaAd({ landing_url: "http://127.0.0.1:1/dead" })],
      ["ahlens.se"],
      {
        logger,
        rawDir,
        screenshotsDir,
        allowPrivateHosts: true,
        timeoutMs: 3000,
        browser,
      },
    );

    expect(result?.type).toBe("meta_ad");
    if (result?.type === "meta_ad") {
      expect(result.capture_error).toBeTruthy();
      expect(result.landing_screenshot_path).toBeUndefined();
      expect(existsSync(join(screenshotsDir, "_sites", "127.0.0.1.png"))).toBe(
        false,
      );
    }
    expect(existsSync(join(rawDir, "_sites", "127.0.0.1.json"))).toBe(true);
  });

  test("handles timeout with capture_error, no screenshot, and no retries", async () => {
    const { rawDir, screenshotsDir } = makeTempDirs();
    const logger = createLogger({ silent: true });

    const [result] = await captureLandingSites(
      [makeMetaAd({ landing_url: `${baseUrl}/slow` })],
      ["ahlens.se"],
      {
        logger,
        rawDir,
        screenshotsDir,
        allowPrivateHosts: true,
        timeoutMs: 300,
        browser,
      },
    );

    expect(result?.type).toBe("meta_ad");
    if (result?.type === "meta_ad") {
      expect(result.capture_error).toMatch(/timeout/i);
      expect(result.landing_screenshot_path).toBeUndefined();
    }
    expect(hitCounts.get("/slow")).toBe(1);
  });

  test("refuses downloads and takes no screenshot", async () => {
    const { rawDir, screenshotsDir } = makeTempDirs();
    const logger = createLogger({ silent: true });

    const [result] = await captureLandingSites(
      [makeMetaAd({ landing_url: `${baseUrl}/download` })],
      ["ahlens.se"],
      { logger, rawDir, screenshotsDir, allowPrivateHosts: true, browser },
    );

    expect(result?.type).toBe("meta_ad");
    if (result?.type === "meta_ad") {
      expect(result.capture_error).toBe("download_blocked");
      expect(result.landing_screenshot_path).toBeUndefined();
      expect(existsSync(join(screenshotsDir, "_sites", "127.0.0.1.png"))).toBe(
        false,
      );
    }
  });

  test("dismisses dialogs and closes popups without hanging", async () => {
    const { rawDir, screenshotsDir } = makeTempDirs();
    const logger = createLogger({ silent: true });

    const [result] = await captureLandingSites(
      [makeMetaAd({ landing_url: `${baseUrl}/popup-dialog` })],
      ["ahlens.se"],
      {
        logger,
        rawDir,
        screenshotsDir,
        allowPrivateHosts: true,
        timeoutMs: 5000,
        browser,
      },
    );

    expect(result?.type).toBe("meta_ad");
    if (result?.type === "meta_ad") {
      expect(result.http_status).toBe(200);
      expect(result.capture_error).toBeUndefined();
      expect(existsSync(result.landing_screenshot_path!)).toBe(true);
    }
  });

  test("stops on HTTP 302 redirect to Meta, logs it, and takes no screenshot", async () => {
    const { rawDir, screenshotsDir } = makeTempDirs();
    const logged: string[] = [];
    const logger = createLogger({
      silent: true,
      sink: (line) => logged.push(line),
    });

    const [result] = await captureLandingSites(
      [makeMetaAd({ landing_url: `${baseUrl}/redirect-meta` })],
      ["ahlens.se"],
      { logger, rawDir, screenshotsDir, allowPrivateHosts: true, browser },
    );

    expect(result?.type).toBe("meta_ad");
    if (result?.type === "meta_ad") {
      expect(result.capture_error).toBe("redirect_to_meta");
      expect(result.landing_screenshot_path).toBeUndefined();
      expect(existsSync(join(screenshotsDir, "_sites", "127.0.0.1.png"))).toBe(
        false,
      );
    }
    expect(logged.some((l) => l.includes("redirect to Meta"))).toBe(true);
  });

  test("never loads official domain and sets capture_error to needs_manual_url", async () => {
    const { rawDir, screenshotsDir } = makeTempDirs();
    const logger = createLogger({ silent: true });

    const [result] = await captureLandingSites(
      [makeMetaAd({ landing_url: "https://ahlens.se/kampanj" })],
      ["ahlens.se"],
      { logger, rawDir, screenshotsDir, browser },
    );

    expect(result?.type).toBe("meta_ad");
    if (result?.type === "meta_ad") {
      expect(result.capture_error).toBe("needs_manual_url");
      expect(result.landing_screenshot_path).toBeUndefined();
    }
  });

  test("two brands with the same hostname cause only ONE load, and rerun causes zero loads with identical output", async () => {
    const { rawDir, screenshotsDir } = makeTempDirs();
    const logger = createLogger({ silent: true });
    const session = createSiteCaptureSession();
    let now = Date.parse("2026-12-21T15:00:00.000Z");

    const brandAItem = makeMetaAd({
      finding_id: "ad_2001",
      ad_id: "2001",
      brand_id: "ahlens",
      landing_url: `${baseUrl}/normal`,
    });
    const brandBItem = makeMetaAd({
      finding_id: "ad_2002",
      ad_id: "2002",
      brand_id: "oob-se",
      brand_name: "ÖoB",
      landing_url: `${baseUrl}/normal`,
    });

    const [resA] = await captureLandingSites([brandAItem], ["ahlens.se"], {
      logger,
      rawDir,
      screenshotsDir,
      allowPrivateHosts: true,
      browser,
      session,
      nowFn: () => now,
    });

    const [resB] = await captureLandingSites([brandBItem], ["öob.se"], {
      logger,
      rawDir,
      screenshotsDir,
      allowPrivateHosts: true,
      browser,
      session,
      nowFn: () => now,
    });

    expect(hitCounts.get("/normal")).toBe(1);
    expect(resA?.type === "meta_ad" && resA.http_status).toBe(200);
    expect(resB?.type === "meta_ad" && resB.http_status).toBe(200);

    // Fresh session rerun (disk cache) after advancing clock -> zero loads, identical output
    now += 3 * 86_400_000;
    const [rerunA] = await captureLandingSites([brandAItem], ["ahlens.se"], {
      logger,
      rawDir,
      screenshotsDir,
      allowPrivateHosts: true,
      browser,
      nowFn: () => now,
    });

    expect(hitCounts.get("/normal")).toBe(1);
    expect(rerunA).toEqual(resA);
  });

  test("manual URL takes priority over landing_url and landing_domain", async () => {
    const { rawDir, screenshotsDir } = makeTempDirs();
    const logger = createLogger({ silent: true });

    const [result] = await captureLandingSites(
      [
        makeMetaAd({
          landing_domain: "ahlens.se",
          landing_url: `${baseUrl}/not-found`,
          landing_url_manual: `${baseUrl}/manual-target`,
        }),
      ],
      ["ahlens.se"],
      { logger, rawDir, screenshotsDir, allowPrivateHosts: true, browser },
    );

    expect(hitCounts.get("/not-found") ?? 0).toBe(0);
    expect(hitCounts.get("/manual-target")).toBe(1);
    expect(result?.type).toBe("meta_ad");
    if (result?.type === "meta_ad") {
      expect(result.http_status).toBe(200);
      expect(result.final_url).toBe(`${baseUrl}/manual-target`);
      expect(result.platform_hints).toEqual(["WooCommerce"]);
    }
  });

  test("RDAP or DNS failure never loses the screenshot result", async () => {
    const { rawDir, screenshotsDir } = makeTempDirs();
    const logger = createLogger({ silent: true });

    const [result] = await captureLandingSites(
      [makeMetaAd({ landing_url: `${baseUrl}/normal` })],
      ["ahlens.se"],
      {
        logger,
        rawDir,
        screenshotsDir,
        allowPrivateHosts: true,
        browser,
        rdap: {
          fetchFn: async () => {
            throw new Error("RDAP network down");
          },
          resolveNsFn: async () => {
            throw new Error("DNS unreachable");
          },
        },
      },
    );

    expect(result?.type).toBe("meta_ad");
    if (result?.type === "meta_ad") {
      expect(result.http_status).toBe(200);
      expect(result.capture_error).toBeUndefined();
      expect(existsSync(result.landing_screenshot_path!)).toBe(true);
    }
  });
});
