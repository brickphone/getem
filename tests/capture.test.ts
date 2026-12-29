import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "playwright";
import {
  canonicalSiteKey,
  captureLandingSites,
  classifyCaptureError,
  createSiteCaptureSession,
  detectPaymentHints,
  detectPlatformHints,
  isManualOnlyHost,
  isMetaHost,
  isPublicHostname,
  normalizeUrlForCompare,
  pickCaptureError,
  resolveTargetUrl,
  type FakeShopItem,
} from "../src/capture.ts";
import { createLogger } from "../src/shared/logger.ts";

let server: ReturnType<typeof Bun.serve>;
let baseUrl: string;
let localhostUrl: string;
let wwwLocalhostUrl: string;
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

function makeFakeShop(overrides: Partial<FakeShopItem> = {}): FakeShopItem {
  const shopDomain = overrides.shop_domain ?? "fake-ahlens.example";
  const shopUrl = overrides.shop_url ?? `${baseUrl}/normal`;
  return {
    finding_id: `shop_${shopDomain}`,
    type: "fake_shop",
    brand_id: "ahlens",
    segment: "dtc",
    brand_name: "Åhléns",
    flag_reason: "source:google",
    review_url: shopUrl,
    detected_at: "2026-12-29T10:00:00.000Z",
    verdict: "",
    shop_url: shopUrl,
    shop_domain: shopDomain,
    sources: ["google"],
    ...overrides,
  };
}

beforeAll(async () => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname.replace(/\/+$/, "") || "/";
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

      if (path === "/other-path") {
        return new Response(
          "<!doctype html><html><body><h1>Other Path Page</h1><div class='woocommerce'></div></body></html>",
          { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } },
        );
      }

      if (path === "/not-found") {
        return new Response(
          "<!doctype html><html><body><h1>404 Store Closed</h1></body></html>",
          { status: 404, headers: { "Content-Type": "text/html; charset=utf-8" } },
        );
      }

      if (path === "/slow") {
        await new Promise((resolve) => setTimeout(resolve, 8000));
        return new Response("too slow", { status: 200 });
      }

      if (path === "/hanging-image") {
        return new Response(
          `<!doctype html>
          <html>
            <head><title>Hanging Image Store</title></head>
            <body>
              <h1>Store With Hanging Image</h1>
              <div class="woocommerce"></div>
              <img src="/hang-forever" alt="hanging" />
            </body>
          </html>`,
          { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } },
        );
      }

      if (path === "/hang-forever") {
        await new Promise((resolve) => setTimeout(resolve, 10_000));
        return new Response("", { status: 200 });
      }

      if (path === "/tall-page") {
        return new Response(
          `<!doctype html>
          <html>
            <body style="margin:0;">
              <div style="height:400000px;background:linear-gradient(#eee,#ccc);">
                <h1>400,000px Tall Page</h1>
              </div>
            </body>
          </html>`,
          { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } },
        );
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
          { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } },
        );
      }

      if (path === "/redirect-meta") {
        return new Response(null, {
          status: 302,
          headers: { Location: "https://www.facebook.com/fake-page" },
        });
      }

      if (path === "/js-redirect-meta-after-load") {
        return new Response(
          `<!doctype html>
          <html>
            <body>
              <h1>Late Meta Redirect</h1>
              <script>
                window.addEventListener('load', () => {
                  window.location.href = 'https://www.facebook.com/scam-after-load';
                });
              </script>
            </body>
          </html>`,
          { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } },
        );
      }

      if (path === "/redirect-official") {
        return new Response(null, {
          status: 302,
          headers: { Location: `http://localhost:${server.port}/normal` },
        });
      }

      return new Response("ok", { status: 200 });
    },
  });

  baseUrl = `http://127.0.0.1:${server.port}`;
  localhostUrl = `http://localhost:${server.port}`;
  wwwLocalhostUrl = `http://www.localhost:${server.port}`;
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

describe("URL selection, error codes & pure helpers", () => {
  test("blocks official domains, Meta hosts, shorteners, app stores, and private hosts", () => {
    expect(isMetaHost("www.facebook.com")).toBe(true);
    expect(isMetaHost("instagram.com")).toBe(true);
    expect(isMetaHost("example.com")).toBe(false);

    for (const blocked of [
      "bit.ly",
      "tinyurl.com",
      "t.co",
      "goo.gl",
      "ow.ly",
      "cutt.ly",
      "rebrand.ly",
      "is.gd",
      "lnkd.in",
      "play.google.com",
      "apps.apple.com",
      "itunes.apple.com",
    ]) {
      expect(isManualOnlyHost(blocked)).toBe(true);
    }

    expect(isPublicHostname("example.com")).toBe(true);
    expect(isPublicHostname("127.0.0.1")).toBe(false);
    expect(isPublicHostname("localhost")).toBe(false);

    expect(canonicalSiteKey("www.example.com")).toBe("example.com");
    expect(canonicalSiteKey("example.com")).toBe("example.com");
    expect(canonicalSiteKey("www.localhost")).toBe("localhost");

    expect(normalizeUrlForCompare("https://www.example.com/sale/#top")).toBe(
      normalizeUrlForCompare("https://example.com/sale"),
    );
    expect(normalizeUrlForCompare("https://www.example.com/")).toBe(
      normalizeUrlForCompare("https://example.com"),
    );
    expect(normalizeUrlForCompare("https://example.com/a")).not.toBe(
      normalizeUrlForCompare("https://example.com/b"),
    );

    expect(classifyCaptureError(new Error("net::ERR_NAME_NOT_RESOLVED"))).toBe("dns_error");
    expect(classifyCaptureError(new Error("net::ERR_CERT_AUTHORITY_INVALID"))).toBe("tls_error");
    expect(classifyCaptureError(new Error("net::ERR_CONNECTION_REFUSED"))).toBe("connection_failed");
    expect(classifyCaptureError(new Error("page.goto: Timeout 30000ms exceeded"))).toBe("load_timeout");
    expect(classifyCaptureError(new Error("something else"))).toBe("capture_failed");

    expect(
      pickCaptureError(["screenshot_partial", "load_timeout", "captured_other_url", "redirect_to_official"]),
    ).toBe("redirect_to_official");
    expect(pickCaptureError(["screenshot_partial", "load_timeout", "captured_other_url"])).toBe(
      "captured_other_url",
    );
    expect(pickCaptureError(["screenshot_partial", "load_timeout"])).toBe("load_timeout");

    expect(
      detectPlatformHints({
        html: '<script src="https://cdn.shoplazza.com/a.js"></script><div class="woocommerce" data-stripe="pk"></div>',
        headers: {},
        urls: [],
      }),
    ).toEqual(["Shoplazza", "WooCommerce"]);

    expect(
      detectPaymentHints({
        html: '<script src="https://js.stripe.com/v3/"></script><div class="klarna-placement"></div><script src="https://www.paypal.com/sdk/js"></script>',
        headers: {},
        urls: [],
      }),
    ).toEqual(["Stripe", "Klarna", "PayPal"]);
  });

  test("bit.ly, play.google.com, apps.apple.com, official domains and Meta hosts cause zero loads with needs_manual_url", async () => {
    const { rawDir, screenshotsDir } = makeTempDirs();
    const logger = createLogger({ silent: true });

    const items = [
      makeFakeShop({ shop_domain: "a.example", shop_url: "https://bit.ly/3fake" }),
      makeFakeShop({ shop_domain: "b.example", shop_url: "https://play.google.com/store/apps/details?id=fake" }),
      makeFakeShop({ shop_domain: "c.example", shop_url: "https://apps.apple.com/se/app/id123456" }),
      makeFakeShop({ shop_domain: "d.example", shop_url: "https://ahlens.se/kampanj" }),
      makeFakeShop({ shop_domain: "e.example", shop_url: "https://www.facebook.com/page" }),
    ];

    const results = await captureLandingSites(items, ["ahlens.se"], {
      logger,
      rawDir,
      screenshotsDir,
      browser,
    });

    for (const r of results) {
      expect(r.type).toBe("fake_shop");
      if (r.type === "fake_shop") {
        expect(r.capture_error).toBe("needs_manual_url");
        expect(r.landing_screenshot_path).toBeUndefined();
      }
    }

    expect(
      resolveTargetUrl(makeFakeShop({ shop_url: "http://127.0.0.1:8080/a" }), ["ahlens.se"]),
    ).toEqual({ ok: false, capture_error: "no_landing_url" });
  });
});

describe("Playwright shop capture (local pages & reruns)", () => {
  test("normal page, HTTP 404, popup & dialog, and reruns cause zero loads with identical output and split platform/payment hints", async () => {
    const logger = createLogger({ silent: true });

    // 1. Normal page + rerun
    {
      const { rawDir, screenshotsDir } = makeTempDirs();
      const item = makeFakeShop({ shop_url: `${baseUrl}/normal` });
      const [first] = await captureLandingSites([item], ["ahlens.se"], {
        logger, rawDir, screenshotsDir, allowPrivateHosts: true, browser,
      });
      expect(first?.type).toBe("fake_shop");
      if (first?.type === "fake_shop") {
        expect(first.http_status).toBe(200);
        expect(first.final_url).toBe(`${baseUrl}/normal`);
        expect(first.capture_error).toBeUndefined();
        expect(existsSync(first.landing_screenshot_path!)).toBe(true);
        expect(statSync(first.landing_screenshot_path!).size).toBeGreaterThan(0);
        expect(first.platform_hints).toEqual(["Shopify"]);
        expect(first.payment_hints).toEqual(["Stripe", "Klarna", "PayPal"]);
      }
      expect(hitCounts.get("/normal")).toBe(1);

      const [rerun] = await captureLandingSites([item], ["ahlens.se"], {
        logger, rawDir, screenshotsDir, allowPrivateHosts: true, browser,
      });
      expect(hitCounts.get("/normal")).toBe(1);
      expect(rerun).toEqual(first);
    }

    // 2. HTTP 404 + rerun
    {
      const { rawDir, screenshotsDir } = makeTempDirs();
      const item = makeFakeShop({ shop_url: `${baseUrl}/not-found` });
      const [first] = await captureLandingSites([item], ["ahlens.se"], {
        logger, rawDir, screenshotsDir, allowPrivateHosts: true, browser,
      });
      if (first?.type === "fake_shop") {
        expect(first.http_status).toBe(404);
        expect(first.capture_error).toBeUndefined();
        expect(existsSync(first.landing_screenshot_path!)).toBe(true);
      }
      expect(hitCounts.get("/not-found")).toBe(1);

      const [rerun] = await captureLandingSites([item], ["ahlens.se"], {
        logger, rawDir, screenshotsDir, allowPrivateHosts: true, browser,
      });
      expect(hitCounts.get("/not-found")).toBe(1);
      expect(rerun).toEqual(first);
    }

    // 3. Popup & dialog + rerun
    {
      const { rawDir, screenshotsDir } = makeTempDirs();
      const item = makeFakeShop({ shop_url: `${baseUrl}/popup-dialog` });
      const [first] = await captureLandingSites([item], ["ahlens.se"], {
        logger, rawDir, screenshotsDir, allowPrivateHosts: true, timeoutMs: 5000, browser,
      });
      if (first?.type === "fake_shop") {
        expect(first.http_status).toBe(200);
        expect(first.capture_error).toBeUndefined();
        expect(existsSync(first.landing_screenshot_path!)).toBe(true);
      }
      expect(hitCounts.get("/popup-dialog")).toBe(1);

      const [rerun] = await captureLandingSites([item], ["ahlens.se"], {
        logger, rawDir, screenshotsDir, allowPrivateHosts: true, timeoutMs: 5000, browser,
      });
      expect(hitCounts.get("/popup-dialog")).toBe(1);
      expect(rerun).toEqual(first);
    }
  });

  test("hanging image saves screenshot, http_status, final_url, hints with capture_error=load_timeout in one load (+ rerun)", async () => {
    const { rawDir, screenshotsDir } = makeTempDirs();
    const logger = createLogger({ silent: true });
    const item = makeFakeShop({ shop_url: `${baseUrl}/hanging-image` });

    const [first] = await captureLandingSites([item], ["ahlens.se"], {
      logger,
      rawDir,
      screenshotsDir,
      allowPrivateHosts: true,
      timeoutMs: 400,
      browser,
    });

    expect(hitCounts.get("/hanging-image")).toBe(1);
    expect(first?.type).toBe("fake_shop");
    if (first?.type === "fake_shop") {
      expect(first.capture_error).toBe("load_timeout");
      expect(first.http_status).toBe(200);
      expect(first.final_url).toBe(`${baseUrl}/hanging-image`);
      expect(first.platform_hints).toEqual(["WooCommerce"]);
      expect(existsSync(first.landing_screenshot_path!)).toBe(true);
      expect(statSync(first.landing_screenshot_path!).size).toBeGreaterThan(0);
    }

    const [rerun] = await captureLandingSites([item], ["ahlens.se"], {
      logger,
      rawDir,
      screenshotsDir,
      allowPrivateHosts: true,
      timeoutMs: 400,
      browser,
    });
    expect(hitCounts.get("/hanging-image")).toBe(1);
    expect(rerun).toEqual(first);
  });

  test("400,000 px tall page does not throw, caches result, and rerun causes zero loads with identical output", async () => {
    const { rawDir, screenshotsDir } = makeTempDirs();
    const logger = createLogger({ silent: true });
    const item = makeFakeShop({ shop_url: `${baseUrl}/tall-page` });

    const [first] = await captureLandingSites([item], ["ahlens.se"], {
      logger,
      rawDir,
      screenshotsDir,
      allowPrivateHosts: true,
      timeoutMs: 10_000,
      screenshotTimeoutMs: 5000,
      browser,
    });

    expect(hitCounts.get("/tall-page")).toBe(1);
    expect(existsSync(join(rawDir, "_sites", "127.0.0.1.json"))).toBe(true);
    expect(first?.type).toBe("fake_shop");
    if (first?.type === "fake_shop") {
      expect(first.http_status).toBe(200);
      if (first.capture_error) {
        expect(["screenshot_partial", "capture_failed"]).toContain(first.capture_error);
        expect(first.capture_error).not.toContain("\n");
      }
      if (first.landing_screenshot_path) {
        expect(existsSync(first.landing_screenshot_path)).toBe(true);
      }
    }

    const [rerun] = await captureLandingSites([item], ["ahlens.se"], {
      logger,
      rawDir,
      screenshotsDir,
      allowPrivateHosts: true,
      timeoutMs: 10_000,
      screenshotTimeoutMs: 5000,
      browser,
    });
    expect(hitCounts.get("/tall-page")).toBe(1);
    expect(rerun).toEqual(first);
  });

  test("JavaScript redirect to Meta after load does not throw, caches redirect_to_meta with no screenshot, and second item on another host completes (+ rerun)", async () => {
    const { rawDir, screenshotsDir } = makeTempDirs();
    const logged: string[] = [];
    const logger = createLogger({ silent: true, sink: (l) => logged.push(l) });

    const items = [
      makeFakeShop({
        shop_domain: "meta-redir.example",
        shop_url: `${baseUrl}/js-redirect-meta-after-load`,
      }),
      makeFakeShop({
        shop_domain: "good-shop.example",
        shop_url: `${localhostUrl}/normal`,
      }),
    ];

    const first = await captureLandingSites(items, ["ahlens.se"], {
      logger,
      rawDir,
      screenshotsDir,
      allowPrivateHosts: true,
      browser,
    });

    expect(hitCounts.get("/js-redirect-meta-after-load")).toBe(1);
    expect(hitCounts.get("/normal")).toBe(1);

    const [metaItem, goodItem] = first;
    expect(metaItem?.type).toBe("fake_shop");
    if (metaItem?.type === "fake_shop") {
      expect(metaItem.capture_error).toBe("redirect_to_meta");
      expect(metaItem.landing_screenshot_path).toBeUndefined();
      expect(existsSync(join(screenshotsDir, "_sites", "127.0.0.1.png"))).toBe(false);
    }
    expect(existsSync(join(rawDir, "_sites", "127.0.0.1.json"))).toBe(true);
    expect(logged.some((l) => l.includes("redirect to Meta"))).toBe(true);

    expect(goodItem?.type).toBe("fake_shop");
    if (goodItem?.type === "fake_shop") {
      expect(goodItem.http_status).toBe(200);
      expect(goodItem.capture_error).toBeUndefined();
      expect(existsSync(goodItem.landing_screenshot_path!)).toBe(true);
    }

    const rerun = await captureLandingSites(items, ["ahlens.se"], {
      logger,
      rawDir,
      screenshotsDir,
      allowPrivateHosts: true,
      browser,
    });
    expect(hitCounts.get("/js-redirect-meta-after-load")).toBe(1);
    expect(hitCounts.get("/normal")).toBe(1);
    expect(rerun).toEqual(first);
  });

  test("two paths on one host cause one load and second row gets captured_other_url (+ rerun)", async () => {
    const { rawDir, screenshotsDir } = makeTempDirs();
    const logger = createLogger({ silent: true });

    const items = [
      makeFakeShop({ shop_domain: "a.example", shop_url: `${baseUrl}/normal` }),
      makeFakeShop({ shop_domain: "b.example", shop_url: `${baseUrl}/other-path` }),
    ];

    const first = await captureLandingSites(items, ["ahlens.se"], {
      logger,
      rawDir,
      screenshotsDir,
      allowPrivateHosts: true,
      browser,
    });

    expect(hitCounts.get("/normal")).toBe(1);
    expect(hitCounts.get("/other-path") ?? 0).toBe(0);

    const [row1, row2] = first;
    if (row1?.type === "fake_shop" && row2?.type === "fake_shop") {
      expect(row1.capture_error).toBeUndefined();
      expect(row2.capture_error).toBe("captured_other_url");
      expect(row2.http_status).toBe(200);
      expect(row2.final_url).toBe(`${baseUrl}/normal`);
      expect(row2.landing_screenshot_path).toBe(row1.landing_screenshot_path);
    }

    const rerun = await captureLandingSites(items, ["ahlens.se"], {
      logger,
      rawDir,
      screenshotsDir,
      allowPrivateHosts: true,
      browser,
    });
    expect(hitCounts.get("/normal")).toBe(1);
    expect(hitCounts.get("/other-path") ?? 0).toBe(0);
    expect(rerun).toEqual(first);
  });

  test("redirect to official domain sets redirect_to_official per brand only, not in shared cache, and cross-domain redirect logs warning without new case (+ rerun)", async () => {
    const { rawDir, screenshotsDir } = makeTempDirs();
    const logged: string[] = [];
    const logger = createLogger({ silent: true, sink: (l) => logged.push(l) });
    const session = createSiteCaptureSession();

    const itemA = makeFakeShop({
      brand_id: "brand-owner",
      shop_domain: "redirect-origin.example",
      shop_url: `${baseUrl}/redirect-official`,
    });
    const itemB = makeFakeShop({
      brand_id: "brand-other",
      shop_domain: "redirect-origin.example",
      shop_url: `${baseUrl}/redirect-official`,
    });

    const [resA] = await captureLandingSites([itemA], ["localhost"], {
      logger, rawDir, screenshotsDir, allowPrivateHosts: true, browser, session,
    });
    const [resB] = await captureLandingSites([itemB], ["otherbrand.se"], {
      logger, rawDir, screenshotsDir, allowPrivateHosts: true, browser, session,
    });

    expect(hitCounts.get("/redirect-official")).toBe(1);
    expect(resA?.type === "fake_shop" && resA.capture_error).toBe("redirect_to_official");
    expect(resB?.type === "fake_shop" && resB.capture_error).toBeUndefined();
    expect(resB?.type === "fake_shop" && resB.final_url).toBe(`${localhostUrl}/normal`);
    expect(resB?.type === "fake_shop" && resB.finding_id).toBe("shop_redirect-origin.example");
    expect(logged.some((l) => l.includes("redirected to another domain"))).toBe(true);

    const cachedJson = JSON.parse(
      readFileSync(join(rawDir, "_sites", "127.0.0.1.json"), "utf8"),
    ) as { capture_error?: string };
    expect(cachedJson.capture_error).toBeUndefined();

    const [rerunA] = await captureLandingSites([itemA], ["localhost"], {
      logger, rawDir, screenshotsDir, allowPrivateHosts: true, browser,
    });
    const [rerunB] = await captureLandingSites([itemB], ["otherbrand.se"], {
      logger, rawDir, screenshotsDir, allowPrivateHosts: true, browser,
    });
    expect(hitCounts.get("/redirect-official")).toBe(1);
    expect(rerunA).toEqual(resA);
    expect(rerunB).toEqual(resB);
  });

  test("www and non-www are treated as one site with one load and no captured_other_url (+ rerun)", async () => {
    const { rawDir, screenshotsDir } = makeTempDirs();
    const logger = createLogger({ silent: true });

    const items = [
      makeFakeShop({ shop_domain: "a.example", shop_url: `${localhostUrl}/normal/` }),
      makeFakeShop({ shop_domain: "b.example", shop_url: `${wwwLocalhostUrl}/normal#hero` }),
    ];

    const first = await captureLandingSites(items, ["ahlens.se"], {
      logger,
      rawDir,
      screenshotsDir,
      allowPrivateHosts: true,
      browser,
    });

    expect(hitCounts.get("/normal")).toBe(1);
    const [bareRes, wwwRes] = first;
    if (bareRes?.type === "fake_shop" && wwwRes?.type === "fake_shop") {
      expect(bareRes.http_status).toBe(200);
      expect(bareRes.capture_error).toBeUndefined();
      expect(wwwRes.http_status).toBe(200);
      expect(wwwRes.capture_error).toBeUndefined();
      expect(wwwRes.landing_screenshot_path).toBe(bareRes.landing_screenshot_path);
    }

    const rerun = await captureLandingSites(items, ["ahlens.se"], {
      logger,
      rawDir,
      screenshotsDir,
      allowPrivateHosts: true,
      browser,
    });
    expect(hitCounts.get("/normal")).toBe(1);
    expect(rerun).toEqual(first);
  });

  test("dead host, download refusal, HTTP 302 redirect to Meta, and full timeout return short single-line codes and cache cleanly (+ rerun)", async () => {
    const logger = createLogger({ silent: true });

    // Dead host
    {
      const tempServer = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
      const closedPort = tempServer.port;
      await tempServer.stop(true);

      const { rawDir, screenshotsDir } = makeTempDirs();
      const item = makeFakeShop({ shop_url: `http://127.0.0.1:${closedPort}/dead` });
      const [first] = await captureLandingSites([item], ["ahlens.se"], {
        logger, rawDir, screenshotsDir, allowPrivateHosts: true, timeoutMs: 3000, browser,
      });
      if (first?.type === "fake_shop") {
        expect(first.capture_error).toBe("connection_failed");
        expect(first.capture_error).not.toContain("\n");
        expect(first.landing_screenshot_path).toBeUndefined();
      }
      const [rerun] = await captureLandingSites([item], ["ahlens.se"], {
        logger, rawDir, screenshotsDir, allowPrivateHosts: true, timeoutMs: 3000, browser,
      });
      expect(rerun).toEqual(first);
    }

    // Download refused
    {
      const { rawDir, screenshotsDir } = makeTempDirs();
      const item = makeFakeShop({ shop_url: `${baseUrl}/download` });
      const [first] = await captureLandingSites([item], ["ahlens.se"], {
        logger, rawDir, screenshotsDir, allowPrivateHosts: true, browser,
      });
      if (first?.type === "fake_shop") {
        expect(first.capture_error).toBe("download_blocked");
        expect(first.landing_screenshot_path).toBeUndefined();
      }
      const [rerun] = await captureLandingSites([item], ["ahlens.se"], {
        logger, rawDir, screenshotsDir, allowPrivateHosts: true, browser,
      });
      expect(hitCounts.get("/download")).toBe(1);
      expect(rerun).toEqual(first);
    }

    // HTTP 302 redirect to Meta
    {
      const { rawDir, screenshotsDir } = makeTempDirs();
      const item = makeFakeShop({ shop_url: `${baseUrl}/redirect-meta` });
      const [first] = await captureLandingSites([item], ["ahlens.se"], {
        logger, rawDir, screenshotsDir, allowPrivateHosts: true, browser,
      });
      if (first?.type === "fake_shop") {
        expect(first.capture_error).toBe("redirect_to_meta");
        expect(first.landing_screenshot_path).toBeUndefined();
      }
      const [rerun] = await captureLandingSites([item], ["ahlens.se"], {
        logger, rawDir, screenshotsDir, allowPrivateHosts: true, browser,
      });
      expect(hitCounts.get("/redirect-meta")).toBe(1);
      expect(rerun).toEqual(first);
    }

    // Main-page timeout (before headers arrive) -> load_timeout, no screenshot, no retry
    {
      const { rawDir, screenshotsDir } = makeTempDirs();
      const item = makeFakeShop({ shop_url: `${baseUrl}/slow` });
      const [first] = await captureLandingSites([item], ["ahlens.se"], {
        logger, rawDir, screenshotsDir, allowPrivateHosts: true, timeoutMs: 2000, browser,
      });
      // Chromium can hit the 2s timeout before the local server sees the request, so 0 hits is possible.
      const hits = hitCounts.get("/slow") ?? 0;
      expect(hits).toBeLessThanOrEqual(1);
      if (first?.type === "fake_shop") {
        expect(first.capture_error).toBe("load_timeout");
        expect(first.capture_error).not.toContain("\n");
        expect(first.landing_screenshot_path).toBeUndefined();
      }
      const [rerun] = await captureLandingSites([item], ["ahlens.se"], {
        logger, rawDir, screenshotsDir, allowPrivateHosts: true, timeoutMs: 2000, browser,
      });
      expect(hitCounts.get("/slow") ?? 0).toBe(hits);
      expect(rerun).toEqual(first);
    }
  });

  test("keeps real error (e.g. dns_error / connection_failed) instead of captured_other_url when shared capture has no screenshot", async () => {
    const logger = createLogger({ silent: true });

    // 1. Pre-cached dns_error (no screenshot) on path /a -> row 2 on path /b keeps dns_error
    {
      const { rawDir, screenshotsDir } = makeTempDirs();
      const sitesDir = join(rawDir, "_sites");
      mkdirSync(sitesDir, { recursive: true });
      writeFileSync(
        join(sitesDir, "missing-host.example.json"),
        JSON.stringify({
          hostname: "missing-host.example",
          requested_url: "https://missing-host.example/a",
          captured_at: "2026-12-21T15:00:00.000Z",
          capture_error: "dns_error",
        }),
        "utf8",
      );

      const items = [
        makeFakeShop({ shop_domain: "missing-host.example", shop_url: "https://missing-host.example/a" }),
        makeFakeShop({ brand_id: "oob-se", shop_domain: "missing-host.example", shop_url: "https://missing-host.example/b" }),
      ];

      const [r1, r2] = await captureLandingSites(items, ["ahlens.se"], {
        logger,
        rawDir,
        screenshotsDir,
        browser,
        rdap: {
          fetchFn: async () => new Response("", { status: 404 }),
          resolveNsFn: async () => [],
        },
      });

      expect(r1?.type === "fake_shop" && r1.capture_error).toBe("dns_error");
      expect(r2?.type === "fake_shop" && r2.capture_error).toBe("dns_error");
      expect(r2?.type === "fake_shop" && r2.landing_screenshot_path).toBeUndefined();
    }

    // 2. Live closed port (connection_failed, no screenshot) on /a -> row 2 on /b keeps connection_failed
    {
      const tempServer = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
      const closedPort = tempServer.port;
      await tempServer.stop(true);

      const { rawDir, screenshotsDir } = makeTempDirs();
      const items = [
        makeFakeShop({ shop_domain: "dead-a.example", shop_url: `http://127.0.0.1:${closedPort}/a` }),
        makeFakeShop({ shop_domain: "dead-b.example", shop_url: `http://127.0.0.1:${closedPort}/b` }),
      ];

      const [r1, r2] = await captureLandingSites(items, ["ahlens.se"], {
        logger,
        rawDir,
        screenshotsDir,
        allowPrivateHosts: true,
        timeoutMs: 3000,
        browser,
      });

      expect(r1?.type === "fake_shop" && r1.capture_error).toBe("connection_failed");
      expect(r2?.type === "fake_shop" && r2.capture_error).toBe("connection_failed");
    }
  });

  test("RDAP or DNS failure never loses the screenshot result, and shared shop across two brands loads once", async () => {
    const { rawDir, screenshotsDir } = makeTempDirs();
    const logger = createLogger({ silent: true });
    const session = createSiteCaptureSession();

    const shopA = makeFakeShop({
      brand_id: "ahlens",
      shop_domain: "shared.example",
      shop_url: `${baseUrl}/normal`,
    });
    const shopB = makeFakeShop({
      brand_id: "oob-se",
      brand_name: "ÖoB",
      shop_domain: "shared.example",
      shop_url: `${baseUrl}/normal`,
    });

    const [resA] = await captureLandingSites([shopA], ["ahlens.se"], {
      logger,
      rawDir,
      screenshotsDir,
      allowPrivateHosts: true,
      browser,
      session,
      rdap: {
        fetchFn: async () => {
          throw new Error("RDAP network down");
        },
        resolveNsFn: async () => {
          throw new Error("DNS unreachable");
        },
      },
    });
    const [resB] = await captureLandingSites([shopB], ["öob.se"], {
      logger,
      rawDir,
      screenshotsDir,
      allowPrivateHosts: true,
      browser,
      session,
    });

    expect(hitCounts.get("/normal")).toBe(1);
    expect(resA?.type).toBe("fake_shop");
    if (resA?.type === "fake_shop") {
      expect(resA.http_status).toBe(200);
      expect(resA.capture_error).toBeUndefined();
      expect(existsSync(resA.landing_screenshot_path!)).toBe(true);
    }
    expect(resB?.type === "fake_shop" && resB.http_status).toBe(200);
  });
});
