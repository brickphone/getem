import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CaptureOptions } from "../src/capture.ts";
import { readFindingsCsv, writeFindingsCsv } from "../src/findings-csv.ts";
import {
  searchItunesForBrand,
  type FetchLike,
  type ItunesAppResult,
} from "../src/itunes.ts";
import { buildReports } from "../src/report-builder.ts";
import { runScan } from "../src/scan-runner.ts";
import {
  readScanStatus,
  writeScanStatus,
  type ScanStatusFile,
} from "../src/scan-status.ts";
import { createLogger } from "../src/shared/logger.ts";
import {
  BRANDS_CSV_COLUMNS,
  type InfringementItem,
} from "../src/shared/schema.ts";
import { SHOPS_CSV_COLUMNS } from "../src/shops.ts";

const tempDirs: string[] = [];

function makeWorkspace(): {
  root: string;
  brandsPath: string;
  shopsPath: string;
  findingsPath: string;
  scanStatusPath: string;
  rawDir: string;
  screenshotsDir: string;
  reportsDir: string;
  summaryCsvPath: string;
} {
  const root = mkdtempSync(join(tmpdir(), "getem-scan-test-"));
  tempDirs.push(root);
  const dataDir = join(root, "data");
  const outputDir = join(dataDir, "output");
  const rawDir = join(dataDir, "raw");
  const screenshotsDir = join(root, "screenshots");
  const reportsDir = join(dataDir, "reports");
  mkdirSync(outputDir, { recursive: true });
  mkdirSync(rawDir, { recursive: true });
  mkdirSync(screenshotsDir, { recursive: true });
  mkdirSync(reportsDir, { recursive: true });

  return {
    root,
    brandsPath: join(dataDir, "brands.csv"),
    shopsPath: join(dataDir, "shops.csv"),
    findingsPath: join(outputDir, "findings.csv"),
    scanStatusPath: join(outputDir, "scan_status.json"),
    rawDir,
    screenshotsDir,
    reportsDir,
    summaryCsvPath: join(outputDir, "brand_summary.csv"),
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createFakeClock(startMs = Date.parse("2026-12-29T10:00:00.000Z")) {
  let currentMs = startMs;
  return {
    nowFn: () => currentMs,
    sleepFn: async (ms: number) => {
      currentMs += ms;
    },
    setTime: (iso: string) => {
      currentMs = Date.parse(iso);
    },
  };
}

function writeBrandsFixture(brandsPath: string, rows: string[]): void {
  const content = `${BRANDS_CSV_COLUMNS.join(",")}\n${rows.join("\n")}\n`;
  writeFileSync(brandsPath, content, "utf8");
}

function writeShopsFixture(shopsPath: string, rows: string[]): void {
  const body = rows.length > 0 ? `${rows.join("\n")}\n` : "";
  writeFileSync(shopsPath, `${SHOPS_CSV_COLUMNS.join(",")}\n${body}`, "utf8");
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

function makeFakeShop(
  overrides: Partial<Extract<InfringementItem, { type: "fake_shop" }>>,
): Extract<InfringementItem, { type: "fake_shop" }> {
  const shopDomain = overrides.shop_domain ?? "fake-ahlens.se";
  const shopUrl = overrides.shop_url ?? `https://${shopDomain}/rea`;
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

function makeApp(
  overrides: Partial<Extract<InfringementItem, { type: "app_store" }>>,
): Extract<InfringementItem, { type: "app_store" }> {
  const appId = overrides.app_id ?? "9001";
  const storefront = overrides.storefront ?? "se";
  return {
    finding_id: `app_${storefront}_${appId}`,
    type: "app_store",
    brand_id: "lansforsakringar",
    segment: "app",
    brand_name: "Länsförsäkringar",
    flag_reason: "app_name_match:Länsförsäkringar",
    review_url: `https://apps.apple.com/${storefront}/app/id${appId}`,
    detected_at: "2026-12-29T10:00:00.000Z",
    verdict: "",
    storefront,
    app_id: appId,
    app_name: "Länsförsäkringar Clone",
    developer_id: "888",
    rank: 2,
    ...overrides,
  };
}

function createFakeCapture() {
  const cache = new Map<string, { final_url: string; http_status: number; platform_hints: string[]; payment_hints: string[]; landing_screenshot_path: string }>();
  let pageLoads = 0;

  const captureFn = async (
    items: readonly InfringementItem[],
    _officialDomains: readonly string[],
    opts: CaptureOptions,
  ): Promise<InfringementItem[]> => {
    const out: InfringementItem[] = [];
    for (const item of items) {
      if (item.type !== "fake_shop") {
        out.push(item);
        continue;
      }
      let cached = cache.get(item.shop_domain);
      if (!cached) {
        pageLoads += 1;
        cached = {
          final_url: item.shop_url,
          http_status: 200,
          platform_hints: ["Shopify"],
          payment_hints: ["Klarna"],
          landing_screenshot_path: join(
            opts.screenshotsDir ?? "screenshots",
            "_sites",
            `${item.shop_domain}.png`,
          ),
        };
        cache.set(item.shop_domain, cached);
      }
      out.push({ ...item, ...cached });
    }
    return out;
  };

  return {
    captureFn,
    getPageLoads: () => pageLoads,
    resetLoadCount: () => {
      pageLoads = 0;
    },
  };
}

describe("T10c scan-runner (shop-first + App Store)", () => {
  test("runs shops + App Store with no Meta data, sets complete only when shop_search_done=yes, preserves å/ä/ö, and second run writes byte-identical files with zero fetches or page loads", async () => {
    const ws = makeWorkspace();
    const clock = createFakeClock();
    const logger = createLogger({ silent: true });
    const fakeCapture = createFakeCapture();

    writeBrandsFixture(ws.brandsPath, [
      "ahlens,dtc,Åhléns,Åhléns,ahlens.se,,,,yes,no",
      "lansforsakringar,app,Länsförsäkringar,Länsförsäkringar,lansforsakringar.se,,10001,20001,yes,no",
      "oppna-appen,app,Öppna Appen,Öppna Appen,oppna.se,,10002,20002,no,no",
    ]);
    writeShopsFixture(ws.shopsPath, [
      "ahlens,https://fake-ahlens.se/rea,google,Google page 1 for Åhléns",
    ]);

    let fetchCalls = 0;
    const fetchFn: FetchLike = async (input) => {
      fetchCalls += 1;
      const url = new URL(String(input));
      const term = url.searchParams.get("term") ?? "";
      if (term === "Länsförsäkringar") {
        return jsonResponse([
          {
            trackId: 50001,
            trackName: "Länsförsäkringar Hjälp åäö",
            trackViewUrl: "https://apps.apple.com/se/app/id50001",
            artistId: 99001,
            sellerName: "Övrig Utvecklare AB",
          },
        ]);
      }
      return jsonResponse([]);
    };

    const run1 = await runScan({
      logger,
      brandsPath: ws.brandsPath,
      shopsPath: ws.shopsPath,
      findingsPath: ws.findingsPath,
      scanStatusPath: ws.scanStatusPath,
      rawDir: ws.rawDir,
      screenshotsDir: ws.screenshotsDir,
      storefronts: ["se"],
      fetchFn,
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
      captureLandingSitesFn: fakeCapture.captureFn,
    });

    expect(fetchCalls).toBe(2);
    expect(fakeCapture.getPageLoads()).toBe(1);
    expect(run1.brandsScanned).toBe(3);
    expect(run1.completeCount).toBe(2);
    expect(run1.incompleteCount).toBe(1);
    expect(run1.findingCount).toBe(2);

    const statuses = readScanStatus(ws.scanStatusPath).brands;
    expect(statuses.ahlens?.status).toBe("complete");
    expect(statuses.ahlens?.reason).toBe("");
    expect(statuses.lansforsakringar?.status).toBe("complete");
    expect(statuses.lansforsakringar?.reason).toBe("");
    expect(statuses["oppna-appen"]?.status).toBe("incomplete");
    expect(statuses["oppna-appen"]?.reason).toBe("shop_search_not_done");

    const diskFindings = readFindingsCsv(ws.findingsPath);
    const shop = diskFindings.find((f) => f.type === "fake_shop");
    expect(shop?.finding_id).toBe("shop_fake-ahlens.se");
    if (shop?.type === "fake_shop") {
      expect(shop.brand_name).toBe("Åhléns");
      expect(shop.platform_hints).toEqual(["Shopify"]);
      expect(shop.payment_hints).toEqual(["Klarna"]);
    }

    // Second run with later clock -> 0 fetches, 0 page loads, byte-identical outputs
    const findingsAfterRun1 = readFileSync(ws.findingsPath, "utf8");
    const statusAfterRun1 = readFileSync(ws.scanStatusPath, "utf8");
    clock.setTime("2026-12-30T15:00:00.000Z");
    fetchCalls = 0;
    fakeCapture.resetLoadCount();

    await runScan({
      logger,
      brandsPath: ws.brandsPath,
      shopsPath: ws.shopsPath,
      findingsPath: ws.findingsPath,
      scanStatusPath: ws.scanStatusPath,
      rawDir: ws.rawDir,
      screenshotsDir: ws.screenshotsDir,
      storefronts: ["se"],
      fetchFn,
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
      captureLandingSitesFn: fakeCapture.captureFn,
    });

    expect(fetchCalls).toBe(0);
    expect(fakeCapture.getPageLoads()).toBe(0);
    expect(readFileSync(ws.findingsPath, "utf8")).toBe(findingsAfterRun1);
    expect(readFileSync(ws.scanStatusPath, "utf8")).toBe(statusAfterRun1);
  });

  test("App Store failure keeps brand complete when shop_search_done=yes, records itunes_failed reason, keeps old app rows, and does not stop other brands", async () => {
    const ws = makeWorkspace();
    const clock = createFakeClock();
    const logged: string[] = [];
    const logger = createLogger({ silent: true, sink: (l) => logged.push(l) });

    writeBrandsFixture(ws.brandsPath, [
      "done-fail-app,app,FailApp,FailApp,fail.com,,10001,20001,yes,no",
      "notdone-throw-app,app,ThrowApp,ThrowApp,throw.com,,10002,20002,no,no",
      "ok-app,app,OkApp,OkApp,ok.com,,10003,20003,yes,no",
    ]);
    writeShopsFixture(ws.shopsPath, []); // Header-only shops.csv is valid

    const oldUnreviewedApp = makeApp({
      brand_id: "done-fail-app",
      brand_name: "FailApp",
      app_id: "77701",
      app_name: "FailApp Fake",
      verdict: "",
    });
    writeFindingsCsv(ws.findingsPath, [oldUnreviewedApp]);

    const fetchFn: FetchLike = async (input) => {
      const url = new URL(String(input));
      const term = url.searchParams.get("term") ?? "";
      if (term === "FailApp") {
        return new Response("Service Unavailable", { status: 503 });
      }
      return jsonResponse([
        {
          trackId: 88801,
          trackName: "OkApp Clone",
          trackViewUrl: "https://apps.apple.com/se/app/id88801",
          artistId: 99888,
        },
      ]);
    };

    const result = await runScan({
      logger,
      brandsPath: ws.brandsPath,
      shopsPath: ws.shopsPath,
      findingsPath: ws.findingsPath,
      scanStatusPath: ws.scanStatusPath,
      rawDir: ws.rawDir,
      storefronts: ["se"],
      fetchFn,
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
      maxAttempts: 2,
      searchItunesFn: async (brand, opts) => {
        if (brand.brand_id === "notdone-throw-app") {
          throw new Error("secret internal crash");
        }
        return searchItunesForBrand(brand, opts);
      },
    });

    const statuses = readScanStatus(ws.scanStatusPath).brands;
    // Complete brand stays complete even though iTunes failed, with visible reason
    expect(statuses["done-fail-app"]?.status).toBe("complete");
    expect(statuses["done-fail-app"]?.reason).toBe("itunes_failed");
    // Incomplete brand gets combined reason, never raw error text
    expect(statuses["notdone-throw-app"]?.status).toBe("incomplete");
    expect(statuses["notdone-throw-app"]?.reason).toBe(
      "itunes_failed; shop_search_not_done",
    );
    expect(statuses["notdone-throw-app"]?.reason).not.toContain("secret");
    // Healthy brand succeeds
    expect(statuses["ok-app"]?.status).toBe("complete");
    expect(statuses["ok-app"]?.reason).toBe("");

    expect(result.completeCount).toBe(2);
    expect(result.incompleteCount).toBe(1);
    expect(logged.some((l) => l.includes("secret internal crash"))).toBe(true);

    // Failed brand's old unreviewed app row is kept alongside ok-app's new finding
    const findings = readFindingsCsv(ws.findingsPath);
    expect(findings.map((f) => `${f.brand_id}:${f.finding_id}`)).toEqual([
      "ok-app:app_se_88801",
      "done-fail-app:app_se_77701",
    ]);
  });

  test("throwing capture keeps the shop with capture_error=capture_failed and continues scanning remaining shops", async () => {
    const ws = makeWorkspace();
    const clock = createFakeClock();
    const logged: string[] = [];
    const logger = createLogger({ silent: true, sink: (l) => logged.push(l) });

    writeBrandsFixture(ws.brandsPath, [
      "ahlens,dtc,Åhléns,Åhléns,ahlens.se,,,,yes,no",
    ]);
    writeShopsFixture(ws.shopsPath, [
      "ahlens,https://boom-shop.se/rea,google,Throws in capture",
      "ahlens,https://good-shop.se/rea,google,Captures cleanly",
    ]);

    const fakeCapture = createFakeCapture();
    const result = await runScan({
      logger,
      brandsPath: ws.brandsPath,
      shopsPath: ws.shopsPath,
      findingsPath: ws.findingsPath,
      scanStatusPath: ws.scanStatusPath,
      rawDir: ws.rawDir,
      screenshotsDir: ws.screenshotsDir,
      nowFn: clock.nowFn,
      captureLandingSitesFn: async (items, officialDomains, opts) => {
        const first = items[0];
        if (first?.type === "fake_shop" && first.shop_domain === "boom-shop.se") {
          throw new Error("playwright crashed");
        }
        return fakeCapture.captureFn(items, officialDomains, opts);
      },
    });

    expect(result.findings).toHaveLength(2);
    const boom = result.findings.find(
      (f) => f.finding_id === "shop_boom-shop.se",
    );
    const good = result.findings.find(
      (f) => f.finding_id === "shop_good-shop.se",
    );
    expect(boom?.type === "fake_shop" && boom.capture_error).toBe(
      "capture_failed",
    );
    expect(good?.type === "fake_shop" && good.http_status).toBe(200);
    expect(logged.some((l) => l.includes("playwright crashed"))).toBe(true);
  });

  test("drops unreviewed shop removed from shops.csv, keeps confirmed shop, keeps removed-brand rows, and per-source carry-over works for app_store", async () => {
    const ws = makeWorkspace();
    const clock = createFakeClock();
    const logger = createLogger({ silent: true });

    writeBrandsFixture(ws.brandsPath, [
      "ahlens,dtc,Åhléns,Åhléns,ahlens.se,,,,yes,no",
      "lansforsakringar,app,Länsförsäkringar,Länsförsäkringar,lansforsakringar.se,,10001,20001,yes,no",
    ]);
    writeShopsFixture(ws.shopsPath, [
      "ahlens,https://still-here.se/rea,customer_tip,",
    ]);

    // Pre-existing findings:
    // - still-here.se (verdict: confirmed, source: google) -> stays, merges sources
    // - removed-unreviewed.se (verdict: "") -> DROPPED because removed from shops.csv
    // - removed-confirmed.se (verdict: confirmed) -> KEPT because reviewed
    // - orphan-brand shop (brand_id not in brands.csv, verdict: "") -> KEPT
    // - unreviewed app_store row for lansforsakringar now excluded by official_developer_id -> DROPPED
    writeFindingsCsv(ws.findingsPath, [
      makeFakeShop({
        brand_id: "ahlens",
        shop_domain: "still-here.se",
        verdict: "confirmed",
        sources: ["google"],
        detected_at: "2026-12-20T08:00:00.000Z",
      }),
      makeFakeShop({
        brand_id: "ahlens",
        shop_domain: "removed-unreviewed.se",
        verdict: "",
      }),
      makeFakeShop({
        brand_id: "ahlens",
        shop_domain: "removed-confirmed.se",
        verdict: "confirmed",
      }),
      makeFakeShop({
        brand_id: "removed-brand",
        brand_name: "Removed Brand",
        shop_domain: "orphan-shop.se",
        verdict: "",
      }),
      makeApp({
        brand_id: "lansforsakringar",
        app_id: "10001",
        developer_id: "20001",
        verdict: "",
      }),
    ]);

    const fakeCapture = createFakeCapture();
    const fetchFn: FetchLike = async () =>
      jsonResponse([
        {
          trackId: 10001,
          trackName: "Länsförsäkringar",
          trackViewUrl: "https://apps.apple.com/se/app/id10001",
          artistId: 20001,
        },
      ]);

    await runScan({
      logger,
      brandsPath: ws.brandsPath,
      shopsPath: ws.shopsPath,
      findingsPath: ws.findingsPath,
      scanStatusPath: ws.scanStatusPath,
      rawDir: ws.rawDir,
      screenshotsDir: ws.screenshotsDir,
      storefronts: ["se"],
      fetchFn,
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
      captureLandingSitesFn: fakeCapture.captureFn,
    });

    const findings = readFindingsCsv(ws.findingsPath);
    expect(findings.map((f) => `${f.brand_id}:${f.finding_id}`).sort()).toEqual([
      "ahlens:shop_removed-confirmed.se",
      "ahlens:shop_still-here.se",
      "removed-brand:shop_orphan-shop.se",
    ]);

    const stillHere = findings.find(
      (f) => f.finding_id === "shop_still-here.se",
    )!;
    expect(stillHere.verdict).toBe("confirmed");
    expect(stillHere.detected_at).toBe("2026-12-20T08:00:00.000Z");
    if (stillHere.type === "fake_shop") {
      expect(stillHere.sources).toEqual(["google", "customer_tip"]);
    }
  });

  test("stops with zero fetches or page loads and no file changes on missing shops.csv, invalid findings.csv, invalid scan_status.json, or invalid brands.csv", async () => {
    const ws = makeWorkspace();
    const clock = createFakeClock();
    const logger = createLogger({ silent: true });

    writeBrandsFixture(ws.brandsPath, [
      "spotify,app,Spotify,Spotify,spotify.com,,324684580,324684583,yes,no",
    ]);

    let fetchCount = 0;
    const fetchFn: FetchLike = async () => {
      fetchCount += 1;
      return jsonResponse([]);
    };
    const fakeCapture = createFakeCapture();

    // 1. Missing shops.csv -> clear error, 0 fetches, 0 loads
    await expect(
      runScan({
        logger,
        brandsPath: ws.brandsPath,
        shopsPath: ws.shopsPath,
        findingsPath: ws.findingsPath,
        scanStatusPath: ws.scanStatusPath,
        rawDir: ws.rawDir,
        storefronts: ["se"],
        fetchFn,
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
        captureLandingSitesFn: fakeCapture.captureFn,
      }),
    ).rejects.toThrow(/Shops CSV not found/i);
    expect(fetchCount).toBe(0);
    expect(fakeCapture.getPageLoads()).toBe(0);

    // 2. Invalid findings.csv -> throws, 0 fetches, files unchanged
    writeShopsFixture(ws.shopsPath, []);
    const badFindingsBytes = "finding_id,type\nnot-valid\n";
    const validStatus: ScanStatusFile = {
      unmatched_shop_rows: 0,
      brands: {
        spotify: {
          status: "complete",
          reason: "",
          scanned_at: "2026-12-29T09:00:00.000Z",
        },
      },
    };
    writeFileSync(ws.findingsPath, badFindingsBytes, "utf8");
    writeScanStatus(ws.scanStatusPath, validStatus);
    const validStatusBytes = readFileSync(ws.scanStatusPath, "utf8");

    await expect(
      runScan({
        logger,
        brandsPath: ws.brandsPath,
        shopsPath: ws.shopsPath,
        findingsPath: ws.findingsPath,
        scanStatusPath: ws.scanStatusPath,
        rawDir: ws.rawDir,
        storefronts: ["se"],
        fetchFn,
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
        captureLandingSitesFn: fakeCapture.captureFn,
      }),
    ).rejects.toThrow(/Invalid findings CSV/i);
    expect(fetchCount).toBe(0);
    expect(readFileSync(ws.findingsPath, "utf8")).toBe(badFindingsBytes);
    expect(readFileSync(ws.scanStatusPath, "utf8")).toBe(validStatusBytes);

    // 3. Invalid scan_status.json -> throws, 0 fetches, files unchanged
    writeFindingsCsv(ws.findingsPath, []);
    const validFindingsBytes = readFileSync(ws.findingsPath, "utf8");
    const badStatusBytes =
      '{"spotify": {"status": "incomplete", "reason": "", "scanned_at": "2026-12-29T09:00:00.000Z"}}';
    writeFileSync(ws.scanStatusPath, badStatusBytes, "utf8");

    await expect(
      runScan({
        logger,
        brandsPath: ws.brandsPath,
        shopsPath: ws.shopsPath,
        findingsPath: ws.findingsPath,
        scanStatusPath: ws.scanStatusPath,
        rawDir: ws.rawDir,
        storefronts: ["se"],
        fetchFn,
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
        captureLandingSitesFn: fakeCapture.captureFn,
      }),
    ).rejects.toThrow(/Invalid scan status/i);
    expect(fetchCount).toBe(0);
    expect(readFileSync(ws.findingsPath, "utf8")).toBe(validFindingsBytes);
    expect(readFileSync(ws.scanStatusPath, "utf8")).toBe(badStatusBytes);

    // 4. Only invalid brands -> throws, 0 fetches
    writeScanStatus(ws.scanStatusPath, validStatus);
    writeBrandsFixture(ws.brandsPath, [
      "BAD SLUG,app,Bad,Bad,bad.com,,,,no,no",
    ]);
    await expect(
      runScan({
        logger,
        brandsPath: ws.brandsPath,
        shopsPath: ws.shopsPath,
        findingsPath: ws.findingsPath,
        scanStatusPath: ws.scanStatusPath,
        rawDir: ws.rawDir,
        storefronts: ["se"],
        fetchFn,
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
        captureLandingSitesFn: fakeCapture.captureFn,
      }),
    ).rejects.toThrow(/No valid brands found/i);
    expect(fetchCount).toBe(0);
  });

  test("buildReports runs on scan output with incomplete brands and shows 'no data', never 0%", async () => {
    const ws = makeWorkspace();
    const clock = createFakeClock();
    const logger = createLogger({ silent: true });

    writeBrandsFixture(ws.brandsPath, [
      "ahlens,dtc,Åhléns,Åhléns,ahlens.se,,,,no,no",
      "spotify,app,Spotify,Spotify,spotify.com,,324684580,324684583,no,no",
    ]);
    writeShopsFixture(ws.shopsPath, []);

    await runScan({
      logger,
      brandsPath: ws.brandsPath,
      shopsPath: ws.shopsPath,
      findingsPath: ws.findingsPath,
      scanStatusPath: ws.scanStatusPath,
      rawDir: ws.rawDir,
      storefronts: ["se"],
      fetchFn: async () => jsonResponse([]),
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
    });

    const reportRes = buildReports({
      logger,
      brandsPath: ws.brandsPath,
      findingsPath: ws.findingsPath,
      scanStatusPath: ws.scanStatusPath,
      reportsDir: ws.reportsDir,
      summaryCsvPath: ws.summaryCsvPath,
      baseDir: ws.root,
      nowFn: clock.nowFn,
    });

    expect(reportRes.summary.deciding.dtc_confirmed_shop.display).toBe("no data");
    expect(reportRes.summary.deciding.app_confirmed_shop.display).toBe("no data");
    expect(reportRes.outputText).toContain(
      "DTC brands with confirmed fake shop: no data",
    );
    expect(reportRes.outputText).toContain(
      "App brands with confirmed fake shop: no data",
    );
    expect(reportRes.outputText).toContain("ahlens (dtc): shop_search_not_done");
    expect(reportRes.outputText).toContain("spotify (app): shop_search_not_done");
  });

  test("Fix 1: captures scheme-less fake-b.com, marks brand with skipped shop row incomplete (shop_rows_skipped) and out of main number, and prints unmatched-row warning in report", async () => {
    const ws = makeWorkspace();
    const clock = createFakeClock();
    const logger = createLogger({ silent: true });
    const fakeCapture = createFakeCapture();

    writeBrandsFixture(ws.brandsPath, [
      "ahlens,dtc,Åhléns,Åhléns,ahlens.se,,,,yes,no",
      "oob-se,dtc,ÖoB,ÖoB,öob.se,,,,yes,no",
    ]);
    writeShopsFixture(ws.shopsPath, [
      // Scheme-less valid row for ahlens -> must be normalized to https://fake-b.com and captured
      "ahlens,fake-b.com,google,No scheme",
      // Skipped row for oob-se (invalid scheme) -> oob-se must become incomplete with shop_rows_skipped
      "oob-se,javascript:alert(1),google,Bad url",
      // Unmatched row (unknown brand) -> saved in scan_status.json and warned in report
      "no-such-brand,fake-z.com,google,Unmatched",
    ]);

    const scanRes = await runScan({
      logger,
      brandsPath: ws.brandsPath,
      shopsPath: ws.shopsPath,
      findingsPath: ws.findingsPath,
      scanStatusPath: ws.scanStatusPath,
      rawDir: ws.rawDir,
      screenshotsDir: ws.screenshotsDir,
      nowFn: clock.nowFn,
      captureLandingSitesFn: fakeCapture.captureFn,
    });

    // fake-b.com was captured
    expect(fakeCapture.getPageLoads()).toBe(1);
    const findings = readFindingsCsv(ws.findingsPath);
    expect(findings.map((f) => f.finding_id)).toEqual(["shop_fake-b.com"]);
    if (findings[0]?.type === "fake_shop") {
      expect(findings[0].shop_url).toBe("https://fake-b.com");
      expect(findings[0].http_status).toBe(200);
    }

    // oob-se is incomplete with reason shop_rows_skipped; unmatched_shop_rows = 1
    const statusFile = readScanStatus(ws.scanStatusPath);
    expect(statusFile.unmatched_shop_rows).toBe(1);
    expect(statusFile.brands.ahlens?.status).toBe("complete");
    expect(statusFile.brands["oob-se"]?.status).toBe("incomplete");
    expect(statusFile.brands["oob-se"]?.reason).toBe("shop_rows_skipped");
    expect(scanRes.unmatchedShopRows).toBe(1);

    // Report leaves oob-se out of the main share (denominator is 1, not 2!), lists it as incomplete, and prints the unmatched-row warning
    const reportRes = buildReports({
      logger,
      brandsPath: ws.brandsPath,
      findingsPath: ws.findingsPath,
      scanStatusPath: ws.scanStatusPath,
      reportsDir: ws.reportsDir,
      summaryCsvPath: ws.summaryCsvPath,
      baseDir: ws.root,
      nowFn: clock.nowFn,
    });

    expect(reportRes.summary.deciding.dtc_confirmed_shop.display).toBe("0/1 (0.0%)");
    expect(reportRes.outputText).toContain(
      "WARNING: 1 shops.csv row(s) could not be matched to a brand",
    );
    expect(reportRes.outputText).toContain("oob-se (dtc): shop_rows_skipped");
  });
});
