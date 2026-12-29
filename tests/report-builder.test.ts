import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFindingsCsv } from "../src/findings-csv.ts";
import { buildReports } from "../src/report-builder.ts";
import { writeScanStatus, type ScanStatusFile } from "../src/scan-status.ts";
import { createLogger } from "../src/shared/logger.ts";
import {
  BRANDS_CSV_COLUMNS,
  BrandReportSchema,
  type InfringementItem,
} from "../src/shared/schema.ts";
import { parseShopsCsvContent, SHOPS_CSV_COLUMNS } from "../src/shops.ts";
import { readBrandsCsv } from "../src/shared/brands.ts";

const tempDirs: string[] = [];

function makeWorkspace(): {
  root: string;
  brandsPath: string;
  findingsPath: string;
  scanStatusPath: string;
  reportsDir: string;
  summaryCsvPath: string;
} {
  const root = mkdtempSync(join(tmpdir(), "getem-report-test-"));
  tempDirs.push(root);
  const dataDir = join(root, "data");
  const outputDir = join(dataDir, "output");
  const reportsDir = join(dataDir, "reports");
  mkdirSync(outputDir, { recursive: true });
  mkdirSync(reportsDir, { recursive: true });

  return {
    root,
    brandsPath: join(dataDir, "brands.csv"),
    findingsPath: join(outputDir, "findings.csv"),
    scanStatusPath: join(outputDir, "scan_status.json"),
    reportsDir,
    summaryCsvPath: join(outputDir, "brand_summary.csv"),
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function writeBrandsFixture(brandsPath: string, rows: string[]): void {
  const content = `${BRANDS_CSV_COLUMNS.join(",")}\n${rows.join("\n")}\n`;
  writeFileSync(brandsPath, content, "utf8");
}

function makeShop(
  overrides: Partial<Extract<InfringementItem, { type: "fake_shop" }>>,
): Extract<InfringementItem, { type: "fake_shop" }> {
  const domain = overrides.shop_domain ?? "fake-ahlens.se";
  const url = overrides.shop_url ?? `https://${domain}/rea`;
  return {
    finding_id: `shop_${domain}`,
    type: "fake_shop",
    brand_id: "ahlens",
    segment: "dtc",
    brand_name: "Åhléns",
    flag_reason: "source:google",
    review_url: url,
    detected_at: "2026-12-29T10:00:00.000Z",
    verdict: "confirmed",
    shop_url: url,
    shop_domain: domain,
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
    brand_id: "spotify",
    segment: "app",
    brand_name: "Spotify",
    flag_reason: "app_name_match:Spotify",
    review_url: `https://apps.apple.com/${storefront}/app/id${appId}`,
    detected_at: "2026-12-29T10:00:00.000Z",
    verdict: "confirmed",
    storefront,
    app_id: appId,
    app_name: "Spotify Clone",
    developer_id: "888",
    rank: 2,
    ...overrides,
  };
}

describe("T10d report-builder (shop-first)", () => {
  test("writes confirmed-only BrandReports with >=16 random chars, excludes blank/rejected, keeps stable ID & identical rerun, deletes report when verdict changes to rejected, and leaves unrelated files untouched", () => {
    const ws = makeWorkspace();
    const logged: string[] = [];
    const logger = createLogger({
      silent: true,
      sink: (l) => logged.push(l),
    });

    const shotRelPath = join("screenshots", "_sites", "fake-ahlens.se.png");
    mkdirSync(join(ws.root, "screenshots", "_sites"), { recursive: true });
    writeFileSync(join(ws.root, shotRelPath), "png-bytes", "utf8");

    const notePath = join(ws.reportsDir, "notes.txt");
    const otherJsonPath = join(ws.reportsDir, "custom-meta.json");
    writeFileSync(notePath, "keep me", "utf8");
    writeFileSync(otherJsonPath, JSON.stringify({ hello: "world" }), "utf8");

    writeBrandsFixture(ws.brandsPath, [
      "ahlens,dtc,Åhléns,Åhléns,ahlens.se,,,,yes,no",
      "spotify,app,Spotify,Spotify,spotify.com,,324684580,324684583,yes,no",
    ]);

    const findings1: InfringementItem[] = [
      makeShop({
        brand_id: "ahlens",
        shop_domain: "fake-ahlens.se",
        verdict: "confirmed",
        landing_screenshot_path: shotRelPath,
      }),
      makeShop({
        brand_id: "ahlens",
        shop_domain: "rejected-ahlens.se",
        verdict: "rejected",
      }),
      makeShop({
        brand_id: "ahlens",
        shop_domain: "unreviewed-ahlens.se",
        verdict: "",
      }),
      makeApp({
        brand_id: "spotify",
        app_id: "501",
        verdict: "confirmed",
      }),
    ];
    writeFindingsCsv(ws.findingsPath, findings1);

    const status: ScanStatusFile = {
      unmatched_shop_rows: 0,
      brands: {
        ahlens: { status: "complete", reason: "", scanned_at: "2026-12-29T10:00:00.000Z" },
        spotify: { status: "complete", reason: "", scanned_at: "2026-12-29T10:00:00.000Z" },
      },
    };
    writeScanStatus(ws.scanStatusPath, status);

    let nowMs = Date.parse("2026-12-29T10:10:00.000Z");
    const run1 = buildReports({
      logger,
      brandsPath: ws.brandsPath,
      findingsPath: ws.findingsPath,
      scanStatusPath: ws.scanStatusPath,
      reportsDir: ws.reportsDir,
      summaryCsvPath: ws.summaryCsvPath,
      baseDir: ws.root,
      nowFn: () => nowMs,
    });

    expect(run1.reports).toHaveLength(2);
    const ahlensRep1 = run1.reports.find((r) => r.brand_id === "ahlens")!;
    const spotifyRep1 = run1.reports.find((r) => r.brand_id === "spotify")!;

    expect(ahlensRep1.findings.map((f) => f.finding_id)).toEqual([
      "shop_fake-ahlens.se",
    ]);
    expect(spotifyRep1.findings.map((f) => f.finding_id)).toEqual([
      "app_se_501",
    ]);

    expect(ahlensRep1.report_id.startsWith("ahlens-")).toBe(true);
    const suffix = ahlensRep1.report_id.slice("ahlens-".length);
    expect(suffix.length).toBeGreaterThanOrEqual(16);
    expect(/^[A-Za-z0-9_-]{16,}$/.test(suffix)).toBe(true);

    const ahlensPath = join(ws.reportsDir, `${ahlensRep1.report_id}.json`);
    const spotifyPath = join(ws.reportsDir, `${spotifyRep1.report_id}.json`);
    const rawAhlens1 = readFileSync(ahlensPath, "utf8");
    expect(BrandReportSchema.parse(JSON.parse(rawAhlens1))).toEqual(ahlensRep1);

    expect(readFileSync(notePath, "utf8")).toBe("keep me");
    expect(JSON.parse(readFileSync(otherJsonPath, "utf8"))).toEqual({
      hello: "world",
    });

    // Rerun after clock advances -> identical file, same report_id and same generated_at
    nowMs = Date.parse("2026-12-30T09:00:00.000Z");
    const run2 = buildReports({
      logger,
      brandsPath: ws.brandsPath,
      findingsPath: ws.findingsPath,
      scanStatusPath: ws.scanStatusPath,
      reportsDir: ws.reportsDir,
      summaryCsvPath: ws.summaryCsvPath,
      baseDir: ws.root,
      nowFn: () => nowMs,
    });
    expect(run2.writtenPaths).toEqual([]);
    expect(readFileSync(ahlensPath, "utf8")).toBe(rawAhlens1);

    // Confirm a second shop -> report_id stays stable, generated_at updates
    nowMs = Date.parse("2026-12-30T12:00:00.000Z");
    writeFindingsCsv(ws.findingsPath, [
      makeShop({
        brand_id: "ahlens",
        shop_domain: "fake-ahlens.se",
        verdict: "confirmed",
        landing_screenshot_path: shotRelPath,
      }),
      makeShop({
        brand_id: "ahlens",
        shop_domain: "rejected-ahlens.se",
        verdict: "confirmed",
        landing_screenshot_path: shotRelPath,
      }),
      makeApp({
        brand_id: "spotify",
        app_id: "501",
        verdict: "rejected",
      }),
    ]);
    const run3 = buildReports({
      logger,
      brandsPath: ws.brandsPath,
      findingsPath: ws.findingsPath,
      scanStatusPath: ws.scanStatusPath,
      reportsDir: ws.reportsDir,
      summaryCsvPath: ws.summaryCsvPath,
      baseDir: ws.root,
      nowFn: () => nowMs,
    });
    const ahlensRep3 = run3.reports.find((r) => r.brand_id === "ahlens")!;
    expect(ahlensRep3.report_id).toBe(ahlensRep1.report_id);
    expect(ahlensRep3.generated_at).toBe("2026-12-30T12:00:00.000Z");
    expect(ahlensRep3.findings).toHaveLength(2);
    expect(run3.deletedPaths).toEqual([spotifyPath]);
    expect(existsSync(spotifyPath)).toBe(false);
    expect(existsSync(notePath)).toBe(true);
    expect(existsSync(otherJsonPath)).toBe(true);
  });

  test("warns on confirmed shop with missing screenshot path or missing file while still writing the report", () => {
    const ws = makeWorkspace();
    const logged: string[] = [];
    const logger = createLogger({ silent: true, sink: (l) => logged.push(l) });

    writeBrandsFixture(ws.brandsPath, [
      "ahlens,dtc,Åhléns,Åhléns,ahlens.se,,,,yes,no",
    ]);
    writeFindingsCsv(ws.findingsPath, [
      makeShop({
        brand_id: "ahlens",
        shop_domain: "no-shot-shop.se",
        verdict: "confirmed",
      }),
      makeShop({
        brand_id: "ahlens",
        shop_domain: "missing-shot-shop.se",
        verdict: "confirmed",
        landing_screenshot_path: "screenshots/_sites/does-not-exist.png",
      }),
    ]);
    writeScanStatus(ws.scanStatusPath, {
      unmatched_shop_rows: 0,
      brands: {
        ahlens: { status: "complete", reason: "", scanned_at: "2026-12-29T10:00:00.000Z" },
      },
    });

    const res = buildReports({
      logger,
      brandsPath: ws.brandsPath,
      findingsPath: ws.findingsPath,
      scanStatusPath: ws.scanStatusPath,
      reportsDir: ws.reportsDir,
      summaryCsvPath: ws.summaryCsvPath,
      baseDir: ws.root,
    });

    expect(res.reports).toHaveLength(1);
    expect(res.reports[0]?.findings).toHaveLength(2);
    expect(
      logged.some(
        (l) => l.includes("no landing_screenshot_path") && l.includes("no-shot-shop.se"),
      ),
    ).toBe(true);
    expect(
      logged.some(
        (l) => l.includes("screenshot file does not exist") && l.includes("missing-shot-shop.se"),
      ),
    ).toBe(true);
  });

  test("acceptance: ten URLs for one confirmed shop count as 1 shop & 1 brand, confirmed clone alone gives 0 affected brands, one shop copying two brands counts as 1 shop & 2 brands", () => {
    const ws = makeWorkspace();
    const logger = createLogger({ silent: true });

    writeBrandsFixture(ws.brandsPath, [
      "ahlens,dtc,Åhléns,Åhléns,ahlens.se,,,,yes,no",
      "oob-se,dtc,ÖoB,ÖoB,öob.se,,,,yes,no",
      "warn-dtc,dtc,Warn,Warn,warn.se,,,,yes,yes",
      "unsearched-dtc,dtc,Unsearched,Unsearched,unsearched.se,,,,no,no",
      "spotify,app,Spotify,Spotify,spotify.com,,324684580,324684583,yes,no",
      "klarna,app,Klarna,Klarna,klarna.com,,1115120118,521258124,yes,no",
    ]);

    const { brands } = readBrandsCsv(ws.brandsPath, logger);

    // 10 URLs on shared-fake.se for ahlens + 1 URL on shared-fake.se for oob-se + 1 on unsearched-dtc
    const shopRows = [
      ...Array.from({ length: 10 }, (_, idx) =>
        `ahlens,https://sub${idx}.shared-fake.se/item-${idx},google,`,
      ),
      "oob-se,https://shared-fake.se/oob,customer_tip,",
      "unsearched-dtc,https://unsearched-fake.se/rea,google,",
    ];
    const parsedShops = parseShopsCsvContent(
      `${SHOPS_CSV_COLUMNS.join(",")}\n${shopRows.join("\n")}\n`,
      brands,
      logger,
    );
    expect(parsedShops.findings).toHaveLength(3);

    const confirmedFindings: InfringementItem[] = [
      ...parsedShops.findings.map((f) => ({ ...f, verdict: "confirmed" as const })),
      // Unreviewed shop makes output PROVISIONAL
      makeShop({
        brand_id: "ahlens",
        shop_domain: "pending-review.se",
        verdict: "",
      }),
      // Confirmed App Store clone with NO confirmed fake_shop -> 0 affected app brands
      makeApp({
        brand_id: "spotify",
        app_id: "5001",
        verdict: "confirmed",
      }),
    ];
    writeFindingsCsv(ws.findingsPath, confirmedFindings);

    writeScanStatus(ws.scanStatusPath, {
      unmatched_shop_rows: 0,
      brands: {
        ahlens: { status: "complete", reason: "", scanned_at: "2026-12-29T10:00:00.000Z" },
        "oob-se": { status: "complete", reason: "", scanned_at: "2026-12-29T10:00:00.000Z" },
        "warn-dtc": { status: "complete", reason: "", scanned_at: "2026-12-29T10:00:00.000Z" },
        "unsearched-dtc": { status: "incomplete", reason: "shop_search_not_done", scanned_at: "2026-12-29T10:00:00.000Z" },
        spotify: { status: "complete", reason: "", scanned_at: "2026-12-29T10:00:00.000Z" },
        klarna: { status: "complete", reason: "itunes_failed", scanned_at: "2026-12-29T10:00:00.000Z" },
      },
    });

    const res = buildReports({
      logger,
      brandsPath: ws.brandsPath,
      findingsPath: ws.findingsPath,
      scanStatusPath: ws.scanStatusPath,
      reportsDir: ws.reportsDir,
      summaryCsvPath: ws.summaryCsvPath,
      baseDir: ws.root,
    });

    // DTC eligible complete = 2 (ahlens, oob-se), both affected by shared-fake.se -> 2/2 (100.0%)
    expect(res.summary.deciding.dtc_confirmed_shop.display).toBe("2/2 (100.0%)");
    // App eligible complete = 2 (spotify, klarna), 0 confirmed fake shops -> 0/2 (0.0%)
    expect(res.summary.deciding.app_confirmed_shop.display).toBe("0/2 (0.0%)");
    // Unique confirmed shop domains: shared-fake.se + unsearched-fake.se = 2
    expect(res.summary.unique_confirmed_shop_domains).toBe(2);
    expect(res.summary.excluded_known_fake_warning_brands).toBe(1);
    expect(res.summary.uncounted_incomplete_with_confirmed_shop).toBe(1);
    expect(res.summary.app_store.confirmed_clone.display).toBe("1/1 (100.0%)");
    expect(res.summary.app_store.failed_searches).toBe(1);
    expect(res.summary.provisional).toBe(true);

    expect(res.outputText).toContain("PROVISIONAL (1 shop finding(s) still unreviewed)");
    expect(res.outputText).toContain("DTC brands with confirmed fake shop: 2/2 (100.0%)");
    expect(res.outputText).toContain("App brands with confirmed fake shop: 0/2 (0.0%)");
    expect(res.outputText).toContain("Unique confirmed shop domains:       2");
    expect(res.outputText).toContain("Brands left out (known_fake_warning): 1");
    expect(res.outputText).toContain("Brands with confirmed shop not counted (search not done): 1");
    expect(res.outputText).toContain("App brands with confirmed App Store clone: 1/1 (100.0%)");
    expect(res.outputText).toContain("App Store search failures:                 1");
  });

  test("fails cleanly with zero changes on missing scan_status.json, invalid findings.csv, all-invalid brands.csv, or unwritable summary, and prints WARNING on skipped brands.csv rows", () => {
    const ws = makeWorkspace();
    const logger = createLogger({ silent: true });

    // 1. WARNING when brands.csv skips an invalid row
    writeBrandsFixture(ws.brandsPath, [
      "ahlens,dtc,Åhléns,Åhléns,ahlens.se,,,,yes,no",
      "BAD SLUG,dtc,Bad,Bad,bad.se,,,,yes,no",
    ]);
    writeFindingsCsv(ws.findingsPath, []);
    writeScanStatus(ws.scanStatusPath, {
      unmatched_shop_rows: 0,
      brands: {
        ahlens: { status: "complete", reason: "", scanned_at: "2026-12-29T10:00:00.000Z" },
      },
    });
    const warnRes = buildReports({
      logger,
      brandsPath: ws.brandsPath,
      findingsPath: ws.findingsPath,
      scanStatusPath: ws.scanStatusPath,
      reportsDir: ws.reportsDir,
      summaryCsvPath: ws.summaryCsvPath,
      baseDir: ws.root,
    });
    expect(warnRes.skippedBrands).toBe(1);
    expect(warnRes.outputText).toContain(
      "WARNING: 1 brands.csv row(s) skipped as invalid, not included in any number",
    );

    // 2. All-invalid brands.csv throws and leaves reports & summary byte-identical
    const sentinelReportPath = join(ws.reportsDir, "ahlens-AbCdEfGhIjKlMnOpQrStUv.json");
    const sentinelReport = `${JSON.stringify(
      {
        report_id: "ahlens-AbCdEfGhIjKlMnOpQrStUv",
        brand_id: "ahlens",
        brand_name: "Åhléns",
        segment: "dtc",
        generated_at: "2026-12-29T10:00:00.000Z",
        findings: [makeShop({ brand_id: "ahlens", shop_domain: "fake-ahlens.se" })],
      },
      null,
      2,
    )}\n`;
    const sentinelSummary = "brand_id,sentinel\n";
    writeFileSync(sentinelReportPath, sentinelReport, "utf8");
    writeFileSync(ws.summaryCsvPath, sentinelSummary, "utf8");
    writeBrandsFixture(ws.brandsPath, [
      "BAD SLUG,dtc,Bad,Bad,bad.se,,,,yes,no",
    ]);

    expect(() =>
      buildReports({
        logger,
        brandsPath: ws.brandsPath,
        findingsPath: ws.findingsPath,
        scanStatusPath: ws.scanStatusPath,
        reportsDir: ws.reportsDir,
        summaryCsvPath: ws.summaryCsvPath,
        baseDir: ws.root,
      }),
    ).toThrow(/No valid brands found/i);
    expect(readFileSync(sentinelReportPath, "utf8")).toBe(sentinelReport);
    expect(readFileSync(ws.summaryCsvPath, "utf8")).toBe(sentinelSummary);

    // 3. Unwritable summaryCsvPath (a directory) throws BEFORE modifying or deleting reports
    const ws2 = makeWorkspace();
    writeBrandsFixture(ws2.brandsPath, [
      "ahlens,dtc,Åhléns,Åhléns,ahlens.se,,,,yes,no",
      "spotify,app,Spotify,Spotify,spotify.com,,324684580,324684583,yes,no",
    ]);
    const repA = join(ws2.reportsDir, "ahlens-AbCdEfGhIjKlMnOpQrStUv.json");
    const repB = join(ws2.reportsDir, "spotify-ZyXwVuTsRqPoNmLkJiHgFe.json");
    writeFileSync(repA, sentinelReport, "utf8");
    const spotifyBefore = `${JSON.stringify(
      {
        report_id: "spotify-ZyXwVuTsRqPoNmLkJiHgFe",
        brand_id: "spotify",
        brand_name: "Spotify",
        segment: "app",
        generated_at: "2026-12-29T10:00:00.000Z",
        findings: [makeApp({ brand_id: "spotify", app_id: "501" })],
      },
      null,
      2,
    )}\n`;
    writeFileSync(repB, spotifyBefore, "utf8");
    writeFindingsCsv(ws2.findingsPath, [
      makeShop({ brand_id: "ahlens", shop_domain: "fake-ahlens.se" }),
      makeShop({ brand_id: "ahlens", shop_domain: "second-fake.se" }),
      makeApp({ brand_id: "spotify", app_id: "501", verdict: "rejected" }),
    ]);
    writeScanStatus(ws2.scanStatusPath, {
      unmatched_shop_rows: 0,
      brands: {
        ahlens: { status: "complete", reason: "", scanned_at: "2026-12-29T10:00:00.000Z" },
        spotify: { status: "complete", reason: "", scanned_at: "2026-12-29T10:00:00.000Z" },
      },
    });
    mkdirSync(ws2.summaryCsvPath);

    expect(() =>
      buildReports({
        logger,
        brandsPath: ws2.brandsPath,
        findingsPath: ws2.findingsPath,
        scanStatusPath: ws2.scanStatusPath,
        reportsDir: ws2.reportsDir,
        summaryCsvPath: ws2.summaryCsvPath,
        baseDir: ws2.root,
      }),
    ).toThrow();
    expect(readdirSync(ws2.reportsDir).sort()).toEqual([
      "ahlens-AbCdEfGhIjKlMnOpQrStUv.json",
      "spotify-ZyXwVuTsRqPoNmLkJiHgFe.json",
    ]);
    expect(readFileSync(repA, "utf8")).toBe(sentinelReport);
    expect(readFileSync(repB, "utf8")).toBe(spotifyBefore);
  });

  test("Fix 1: fails cleanly if unmatched_shop_rows is missing from scan_status.json (never assumes zero)", () => {
    const ws = makeWorkspace();
    const logger = createLogger({ silent: true });

    writeBrandsFixture(ws.brandsPath, [
      "ahlens,dtc,Åhléns,Åhléns,ahlens.se,,,,yes,no",
    ]);
    writeFindingsCsv(ws.findingsPath, []);
    writeFileSync(
      ws.scanStatusPath,
      JSON.stringify({
        brands: {
          ahlens: { status: "complete", reason: "", scanned_at: "2026-12-29T10:00:00.000Z" },
        },
      }),
      "utf8",
    );

    expect(() =>
      buildReports({
        logger,
        brandsPath: ws.brandsPath,
        findingsPath: ws.findingsPath,
        scanStatusPath: ws.scanStatusPath,
        reportsDir: ws.reportsDir,
        summaryCsvPath: ws.summaryCsvPath,
        baseDir: ws.root,
      }),
    ).toThrow(/Invalid scan status/i);
    expect(existsSync(ws.summaryCsvPath)).toBe(false);
  });

  test("Fix 4: prints unreviewed App Store findings directly under the App Store clone line without making main shop number PROVISIONAL, and omits when 0", () => {
    const ws = makeWorkspace();
    const logger = createLogger({ silent: true });

    writeBrandsFixture(ws.brandsPath, [
      "spotify,app,Spotify,Spotify,spotify.com,,324684580,324684583,yes,no",
    ]);
    writeScanStatus(ws.scanStatusPath, {
      unmatched_shop_rows: 0,
      brands: {
        spotify: { status: "complete", reason: "", scanned_at: "2026-12-29T10:00:00.000Z" },
      },
    });

    // 1 unreviewed App Store finding, 0 unreviewed shops -> prints line directly under clone line, NOT PROVISIONAL
    writeFindingsCsv(ws.findingsPath, [
      makeApp({ brand_id: "spotify", app_id: "501", verdict: "" }),
    ]);

    const resOne = buildReports({
      logger,
      brandsPath: ws.brandsPath,
      findingsPath: ws.findingsPath,
      scanStatusPath: ws.scanStatusPath,
      reportsDir: ws.reportsDir,
      summaryCsvPath: ws.summaryCsvPath,
      baseDir: ws.root,
    });

    expect(resOne.summary.provisional).toBe(false);
    expect(resOne.outputText).not.toContain("PROVISIONAL");
    expect(resOne.outputText).toContain(
      "  App brands with confirmed App Store clone: 0/1 (0.0%)\n    1 App Store finding(s) still unreviewed",
    );

    // 0 unreviewed App Store findings -> omits line
    writeFindingsCsv(ws.findingsPath, [
      makeApp({ brand_id: "spotify", app_id: "501", verdict: "confirmed" }),
    ]);

    const resZero = buildReports({
      logger,
      brandsPath: ws.brandsPath,
      findingsPath: ws.findingsPath,
      scanStatusPath: ws.scanStatusPath,
      reportsDir: ws.reportsDir,
      summaryCsvPath: ws.summaryCsvPath,
      baseDir: ws.root,
    });

    expect(resZero.summary.app_store.unreviewed_findings).toBe(0);
    expect(resZero.outputText).not.toContain("App Store finding(s) still unreviewed");
  });
});
