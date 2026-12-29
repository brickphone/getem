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
  const padded = rows.map((row) =>
    row.split(",").length === 8 ? `${row},yes,no` : row,
  );
  const content = `${BRANDS_CSV_COLUMNS.join(",")}\n${padded.join("\n")}\n`;
  writeFileSync(brandsPath, content, "utf8");
}

function makeAd(
  overrides: Partial<Extract<InfringementItem, { type: "meta_ad" }>>,
): Extract<InfringementItem, { type: "meta_ad" }> {
  const adId = overrides.ad_id ?? "1001";
  return {
    finding_id: `ad_${adId}`,
    type: "meta_ad",
    brand_id: "ahlens",
    segment: "dtc",
    brand_name: "Åhléns",
    flag_reason: "page_name_match:Åhléns",
    review_url: `https://www.facebook.com/ads/library/?id=${adId}`,
    detected_at: "2026-12-21T15:00:00.000Z",
    verdict: "confirmed",
    ad_id: adId,
    page_id: "999",
    severity: "high",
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
    detected_at: "2026-12-21T15:00:00.000Z",
    verdict: "confirmed",
    storefront,
    app_id: appId,
    app_name: "Spotify Clone",
    developer_id: "888",
    rank: 2,
    ...overrides,
  };
}

describe("T8 report-builder", () => {
  test("writes confirmed-only BrandReports with >=16 random chars, excludes blank/rejected, keeps stable ID & identical rerun, deletes report when verdict changes to rejected, and leaves unrelated files untouched", () => {
    const ws = makeWorkspace();
    const logged: string[] = [];
    const logger = createLogger({
      silent: true,
      sink: (l) => logged.push(l),
    });

    // Existing valid screenshot for ad_101
    const shotRelPath = join("screenshots", "ad_101.png");
    mkdirSync(join(ws.root, "screenshots"), { recursive: true });
    writeFileSync(join(ws.root, shotRelPath), "png-bytes", "utf8");

    // Unrelated files in reportsDir (must remain untouched and logged)
    const notePath = join(ws.reportsDir, "notes.txt");
    const otherJsonPath = join(ws.reportsDir, "custom-meta.json");
    writeFileSync(notePath, "keep me", "utf8");
    writeFileSync(otherJsonPath, JSON.stringify({ hello: "world" }), "utf8");

    writeBrandsFixture(ws.brandsPath, [
      "ahlens,dtc,Åhléns,Åhléns,ahlens.se,111,,",
      "spotify,app,Spotify,Spotify,spotify.com,222,324684580,324684583",
    ]);

    const findings1: InfringementItem[] = [
      makeAd({
        brand_id: "ahlens",
        ad_id: "101",
        verdict: "confirmed",
        se_reach: 450,
        ad_screenshot_path: shotRelPath,
      }),
      makeAd({
        brand_id: "ahlens",
        ad_id: "102",
        verdict: "rejected",
        se_reach: 9000,
      }),
      makeAd({
        brand_id: "ahlens",
        ad_id: "103",
        severity: "low",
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
      ahlens: { status: "complete", reason: "", scanned_at: "2026-12-21T16:00:00.000Z" },
      spotify: { status: "complete", reason: "", scanned_at: "2026-12-21T16:00:00.000Z" },
    };
    writeScanStatus(ws.scanStatusPath, status);

    let nowMs = Date.parse("2026-12-21T16:10:00.000Z");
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

    // Confirmed only; blank and rejected excluded
    expect(ahlensRep1.findings.map((f) => f.finding_id)).toEqual(["ad_101"]);
    expect(spotifyRep1.findings.map((f) => f.finding_id)).toEqual(["app_se_501"]);

    // report_id = brand_id + "-" + at least 16 random URL-safe chars (22 from 16 bytes base64url)
    expect(ahlensRep1.report_id.startsWith("ahlens-")).toBe(true);
    const suffix = ahlensRep1.report_id.slice("ahlens-".length);
    expect(suffix.length).toBeGreaterThanOrEqual(16);
    expect(/^[A-Za-z0-9_-]{16,}$/.test(suffix)).toBe(true);

    // Validated against BrandReportSchema on disk
    const ahlensPath = join(ws.reportsDir, `${ahlensRep1.report_id}.json`);
    const spotifyPath = join(ws.reportsDir, `${spotifyRep1.report_id}.json`);
    const rawAhlens1 = readFileSync(ahlensPath, "utf8");
    expect(BrandReportSchema.parse(JSON.parse(rawAhlens1))).toEqual(ahlensRep1);

    // Unrelated files untouched and logged
    expect(readFileSync(notePath, "utf8")).toBe("keep me");
    expect(JSON.parse(readFileSync(otherJsonPath, "utf8"))).toEqual({ hello: "world" });
    expect(logged.some((l) => l.includes("notes.txt"))).toBe(true);
    expect(logged.some((l) => l.includes("custom-meta.json"))).toBe(true);

    // Rerun after clock advances -> identical file, same report_id and same generated_at
    nowMs = Date.parse("2026-12-22T09:00:00.000Z");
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

    // Change findings for ahlens (add another confirmed ad) -> report_id stays stable, generated_at updates
    nowMs = Date.parse("2026-12-22T12:00:00.000Z");
    writeFindingsCsv(ws.findingsPath, [
      ...findings1.filter((f) => f.finding_id !== "ad_102"),
      makeAd({
        brand_id: "ahlens",
        ad_id: "102",
        verdict: "confirmed",
        se_reach: 100,
        ad_screenshot_path: shotRelPath,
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
    expect(ahlensRep3.generated_at).toBe("2026-12-22T12:00:00.000Z");
    expect(ahlensRep3.findings).toHaveLength(2);

    // Change spotify's only finding verdict to rejected -> old spotify report deleted, unrelated files still untouched
    writeFindingsCsv(ws.findingsPath, [
      makeAd({
        brand_id: "ahlens",
        ad_id: "101",
        verdict: "confirmed",
        se_reach: 450,
        ad_screenshot_path: shotRelPath,
      }),
      makeApp({
        brand_id: "spotify",
        app_id: "501",
        verdict: "rejected",
      }),
    ]);
    const run4 = buildReports({
      logger,
      brandsPath: ws.brandsPath,
      findingsPath: ws.findingsPath,
      scanStatusPath: ws.scanStatusPath,
      reportsDir: ws.reportsDir,
      summaryCsvPath: ws.summaryCsvPath,
      baseDir: ws.root,
      nowFn: () => nowMs,
    });
    expect(run4.deletedPaths).toEqual([spotifyPath]);
    expect(existsSync(spotifyPath)).toBe(false);
    expect(existsSync(ahlensPath)).toBe(true);
    expect(existsSync(notePath)).toBe(true);
    expect(existsSync(otherJsonPath)).toBe(true);
  });

  test("fails cleanly with zero changes when scan_status.json is missing or findings.csv is invalid", () => {
    const ws = makeWorkspace();
    const logger = createLogger({ silent: true });

    writeBrandsFixture(ws.brandsPath, [
      "ahlens,dtc,Åhléns,Åhléns,ahlens.se,111,,",
    ]);
    writeFindingsCsv(ws.findingsPath, [
      makeAd({ brand_id: "ahlens", ad_id: "201", verdict: "confirmed" }),
    ]);

    // Pre-existing report & summary that must NOT be modified on error
    const sentinelReport = join(ws.reportsDir, "ahlens-AbCdEfGhIjKlMnOpQrStUv.json");
    const sentinelSummary = "brand_id,sentinel\n";
    writeFileSync(
      sentinelReport,
      JSON.stringify({
        report_id: "ahlens-AbCdEfGhIjKlMnOpQrStUv",
        brand_id: "ahlens",
        brand_name: "Åhléns",
        segment: "dtc",
        generated_at: "2026-12-21T15:00:00.000Z",
        findings: [makeAd({ brand_id: "ahlens", ad_id: "201", verdict: "confirmed" })],
      }),
      "utf8",
    );
    writeFileSync(ws.summaryCsvPath, sentinelSummary, "utf8");

    // 1. Missing scan_status.json -> throws, nothing changed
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
    ).toThrow(/Scan status file not found/i);

    expect(existsSync(sentinelReport)).toBe(true);
    expect(readFileSync(ws.summaryCsvPath, "utf8")).toBe(sentinelSummary);

    // 2. Now add valid scan_status.json, but corrupt findings.csv -> throws, nothing changed
    writeScanStatus(ws.scanStatusPath, {
      ahlens: { status: "complete", reason: "", scanned_at: "2026-12-21T16:00:00.000Z" },
    });
    const badFindings = readFileSync(ws.findingsPath, "utf8").replace(
      ",confirmed,",
      ",bogus_verdict,",
    );
    writeFileSync(ws.findingsPath, badFindings, "utf8");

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
    ).toThrow(/Row 2 \(finding_id=ad_201\).*verdict/i);

    expect(readdirSync(ws.reportsDir)).toEqual(["ahlens-AbCdEfGhIjKlMnOpQrStUv.json"]);
    expect(readFileSync(ws.summaryCsvPath, "utf8")).toBe(sentinelSummary);
  });

  test("warns on missing ad screenshot path or missing file while still writing the report", () => {
    const ws = makeWorkspace();
    const logged: string[] = [];
    const logger = createLogger({
      silent: true,
      sink: (l) => logged.push(l),
    });

    writeBrandsFixture(ws.brandsPath, [
      "ahlens,dtc,Åhléns,Åhléns,ahlens.se,111,,",
    ]);
    writeFindingsCsv(ws.findingsPath, [
      // Confirmed ad with NO ad_screenshot_path
      makeAd({ brand_id: "ahlens", ad_id: "301", verdict: "confirmed", se_reach: 100 }),
      // Confirmed ad with ad_screenshot_path pointing to missing file
      makeAd({
        brand_id: "ahlens",
        ad_id: "302",
        verdict: "confirmed",
        se_reach: 200,
        ad_screenshot_path: "screenshots/does-not-exist.png",
      }),
    ]);
    writeScanStatus(ws.scanStatusPath, {
      ahlens: { status: "complete", reason: "", scanned_at: "2026-12-21T16:00:00.000Z" },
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

    // Report is STILL written despite both warnings
    expect(res.reports).toHaveLength(1);
    expect(res.reports[0]?.findings).toHaveLength(2);
    expect(existsSync(join(ws.reportsDir, `${res.reports[0]!.report_id}.json`))).toBe(true);

    expect(logged.some((l) => l.includes("no ad_screenshot_path") && l.includes("ad_301"))).toBe(true);
    expect(logged.some((l) => l.includes("screenshot file does not exist") && l.includes("ad_302"))).toBe(true);
  });

  test("hand-counted fixture: deciding numbers, unscanned brand marked incomplete, PROVISIONAL flag, and brand_summary.csv", () => {
    const ws = makeWorkspace();
    const logger = createLogger({ silent: true });

    // 6 brands:
    // DTC complete (3):
    //   - dtc-1: confirmed ad with se_reach=250 -> counts! (1)
    //   - dtc-2: confirmed ad with se_reach=0 -> does NOT count!
    //   - dtc-3: confirmed ad with se_reach=100 -> counts! (2)
    //   => DTC deciding = 2/3 (66.7%)
    // DTC unscanned (1):
    //   - dtc-unscanned: NOT in scan_status.json -> incomplete ("not_scanned"), excluded from 2/3!
    // App complete (2):
    //   - app-1: confirmed ad with eu_total_reach=5000 + confirmed clone -> counts for both!
    //   - app-2: unreviewed Medium ad (makes run PROVISIONAL!) + rejected clone -> counts for neither!
    //   => App ad deciding = 1/2 (50.0%), App clone deciding = 1/2 (50.0%)
    // App incomplete (1):
    //   - app-inc: status incomplete ("itunes_failed") -> excluded from 1/2!
    writeBrandsFixture(ws.brandsPath, [
      "dtc-1,dtc,DTC Ett,DTC Ett,dtc1.se,101,,",
      "dtc-2,dtc,DTC Två,DTC Två,dtc2.se,102,,",
      "dtc-3,dtc,DTC Tre,DTC Tre,dtc3.se,103,,",
      "dtc-unscanned,dtc,DTC Oskannad,DTC Oskannad,dtc4.se,104,,",
      "app-1,app,App Ett,App Ett,app1.com,201,1001,2001",
      "app-2,app,App Två,App Två,app2.com,202,1002,2002",
      "app-inc,app,App Fel,App Fel,app3.com,203,1003,2003",
    ]);

    writeFindingsCsv(ws.findingsPath, [
      makeAd({ brand_id: "dtc-1", brand_name: "DTC Ett", ad_id: "1", verdict: "confirmed", se_reach: 250 }),
      makeAd({ brand_id: "dtc-2", brand_name: "DTC Två", ad_id: "2", verdict: "confirmed", se_reach: 0 }),
      makeAd({ brand_id: "dtc-3", brand_name: "DTC Tre", ad_id: "3", verdict: "confirmed", se_reach: 100 }),
      makeAd({ brand_id: "dtc-unscanned", brand_name: "DTC Oskannad", ad_id: "4", verdict: "confirmed", se_reach: 999 }),
      makeAd({ brand_id: "app-1", segment: "app", brand_name: "App Ett", ad_id: "5", verdict: "confirmed", eu_total_reach: 5000 }),
      makeApp({ brand_id: "app-1", brand_name: "App Ett", app_id: "5001", verdict: "confirmed" }),
      makeAd({ brand_id: "app-2", segment: "app", brand_name: "App Två", ad_id: "6", severity: "medium", verdict: "" }),
      makeApp({ brand_id: "app-2", brand_name: "App Två", app_id: "5002", verdict: "rejected" }),
      makeApp({ brand_id: "app-inc", brand_name: "App Fel", app_id: "5003", verdict: "confirmed" }),
    ]);

    writeScanStatus(ws.scanStatusPath, {
      "dtc-1": { status: "complete", reason: "", scanned_at: "2026-12-21T16:00:00.000Z" },
      "dtc-2": { status: "complete", reason: "", scanned_at: "2026-12-21T16:00:00.000Z" },
      "dtc-3": { status: "complete", reason: "", scanned_at: "2026-12-21T16:00:00.000Z" },
      // dtc-unscanned intentionally omitted
      "app-1": { status: "complete", reason: "", scanned_at: "2026-12-21T16:00:00.000Z" },
      "app-2": { status: "complete", reason: "", scanned_at: "2026-12-21T16:00:00.000Z" },
      "app-inc": { status: "incomplete", reason: "itunes_failed", scanned_at: "2026-12-21T16:00:00.000Z" },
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

    // Hand-counted deciding numbers
    expect(res.summary.deciding.dtc_confirmed_ad_with_reach).toEqual({
      numerator: 2,
      denominator: 3,
      share: 2 / 3,
      display: "2/3 (66.7%)",
    });
    expect(res.summary.deciding.app_confirmed_ad_with_reach).toEqual({
      numerator: 1,
      denominator: 2,
      share: 0.5,
      display: "1/2 (50.0%)",
    });
    expect(res.summary.deciding.app_confirmed_clone).toEqual({
      numerator: 1,
      denominator: 2,
      share: 0.5,
      display: "1/2 (50.0%)",
    });

    // Provisional & incomplete list in output text
    expect(res.summary.provisional).toBe(true);
    expect(res.outputText).toContain("PROVISIONAL");
    expect(res.outputText).toContain("2/3 (66.7%)");
    expect(res.outputText).toContain("1/2 (50.0%)");
    expect(res.outputText).toContain("dtc-unscanned (dtc): not_scanned");
    expect(res.outputText).toContain("app-inc (app): itunes_failed");

    // brand_summary.csv rebuilt cleanly
    const summaryCsv = readFileSync(ws.summaryCsvPath, "utf8");
    expect(summaryCsv).toContain("dtc-unscanned,dtc,DTC Oskannad,incomplete,not_scanned,");
    expect(summaryCsv).toContain("app-inc,app,App Fel,incomplete,itunes_failed,");
  });

  test("prints extra unknown-reach line for complete DTC brand with blank se_reach, omits when se_reach = 0", () => {
    const ws = makeWorkspace();
    const logger = createLogger({ silent: true });

    writeBrandsFixture(ws.brandsPath, [
      "ahlens,dtc,Åhléns,Åhléns,ahlens.se,111,,",
    ]);
    writeScanStatus(ws.scanStatusPath, {
      ahlens: { status: "complete", reason: "", scanned_at: "2026-12-21T16:00:00.000Z" },
    });

    // Blank se_reach -> extra line shows 1
    writeFindingsCsv(ws.findingsPath, [
      makeAd({ brand_id: "ahlens", ad_id: "401", verdict: "confirmed", se_reach: undefined }),
    ]);

    const resUnknown = buildReports({
      logger,
      brandsPath: ws.brandsPath,
      findingsPath: ws.findingsPath,
      scanStatusPath: ws.scanStatusPath,
      reportsDir: ws.reportsDir,
      summaryCsvPath: ws.summaryCsvPath,
      baseDir: ws.root,
    });

    expect(resUnknown.summary.deciding.dtc_confirmed_ad_with_reach.display).toBe("0/1 (0.0%)");
    expect(resUnknown.summary.deciding.dtc_confirmed_ad_reach_unknown_only).toBe(1);
    expect(resUnknown.outputText).toContain(
      "  DTC brands with confirmed ad with SE reach: 0/1 (0.0%)\n    + 1 brand(s) with confirmed ads but unknown SE reach (not counted above)",
    );

    // Explicit se_reach = 0 -> no extra line
    writeFindingsCsv(ws.findingsPath, [
      makeAd({ brand_id: "ahlens", ad_id: "401", verdict: "confirmed", se_reach: 0 }),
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

    expect(resZero.summary.deciding.dtc_confirmed_ad_with_reach.display).toBe("0/1 (0.0%)");
    expect(resZero.summary.deciding.dtc_confirmed_ad_reach_unknown_only).toBe(0);
    expect(resZero.outputText).not.toContain("unknown SE reach");
  });

  test("prints extra unknown-reach line for complete app brand with blank eu_total_reach", () => {
    const ws = makeWorkspace();
    const logger = createLogger({ silent: true });

    writeBrandsFixture(ws.brandsPath, [
      "spotify,app,Spotify,Spotify,spotify.com,222,324684580,324684583",
    ]);
    writeScanStatus(ws.scanStatusPath, {
      spotify: { status: "complete", reason: "", scanned_at: "2026-12-21T16:00:00.000Z" },
    });
    writeFindingsCsv(ws.findingsPath, [
      makeAd({
        brand_id: "spotify",
        segment: "app",
        brand_name: "Spotify",
        ad_id: "402",
        verdict: "confirmed",
        se_reach: 500,
        eu_total_reach: undefined,
      }),
    ]);

    const res = buildReports({
      logger,
      brandsPath: ws.brandsPath,
      findingsPath: ws.findingsPath,
      scanStatusPath: ws.scanStatusPath,
      reportsDir: ws.reportsDir,
      summaryCsvPath: ws.summaryCsvPath,
      baseDir: ws.root,
    });

    expect(res.summary.deciding.app_confirmed_ad_with_reach.display).toBe("0/1 (0.0%)");
    expect(res.summary.deciding.app_confirmed_ad_reach_unknown_only).toBe(1);
    expect(res.outputText).toContain(
      "  App brands with confirmed ad with EU reach: 0/1 (0.0%)\n    + 1 brand(s) with confirmed ads but unknown EU reach (not counted above)",
    );
  });

  test("brand with one unknown-reach ad and one ad with reach > 0 is counted in numerator and not in extra line", () => {
    const ws = makeWorkspace();
    const logger = createLogger({ silent: true });

    writeBrandsFixture(ws.brandsPath, [
      "ahlens,dtc,Åhléns,Åhléns,ahlens.se,111,,",
      "kappahl,dtc,KappAhl,KappAhl,kappahl.com,333,,",
    ]);
    writeScanStatus(ws.scanStatusPath, {
      ahlens: { status: "complete", reason: "", scanned_at: "2026-12-21T16:00:00.000Z" },
      // Incomplete brand with unknown-reach ad must not appear in extra line either
      kappahl: { status: "incomplete", reason: "meta_failed", scanned_at: "2026-12-21T16:00:00.000Z" },
    });
    writeFindingsCsv(ws.findingsPath, [
      makeAd({ brand_id: "ahlens", ad_id: "403", verdict: "confirmed", se_reach: undefined }),
      makeAd({ brand_id: "ahlens", ad_id: "404", verdict: "confirmed", se_reach: 120 }),
      makeAd({ brand_id: "kappahl", brand_name: "KappAhl", ad_id: "405", verdict: "confirmed", se_reach: undefined }),
    ]);

    const res = buildReports({
      logger,
      brandsPath: ws.brandsPath,
      findingsPath: ws.findingsPath,
      scanStatusPath: ws.scanStatusPath,
      reportsDir: ws.reportsDir,
      summaryCsvPath: ws.summaryCsvPath,
      baseDir: ws.root,
    });

    expect(res.summary.deciding.dtc_confirmed_ad_with_reach.display).toBe("1/1 (100.0%)");
    expect(res.summary.deciding.dtc_confirmed_ad_reach_unknown_only).toBe(0);
    expect(res.outputText).not.toContain("unknown SE reach");
  });

  test("prints WARNING when brands.csv has skipped invalid rows", () => {
    const ws = makeWorkspace();
    const logger = createLogger({ silent: true });

    writeBrandsFixture(ws.brandsPath, [
      "ahlens,dtc,Åhléns,Åhléns,ahlens.se,111,,",
      "BAD SLUG,dtc,Invalid Brand,Invalid,invalid.se,222,,",
    ]);
    writeFindingsCsv(ws.findingsPath, []);
    writeScanStatus(ws.scanStatusPath, {
      ahlens: { status: "complete", reason: "", scanned_at: "2026-12-21T16:00:00.000Z" },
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

    expect(res.skippedBrands).toBe(1);
    expect(res.outputText).toContain(
      "WARNING: 1 brands.csv row(s) skipped as invalid, not included in any number",
    );
  });

  test("throws when brands.csv has only invalid rows, leaving reports and summary byte-identical", () => {
    const ws = makeWorkspace();
    const logger = createLogger({ silent: true });

    writeBrandsFixture(ws.brandsPath, [
      "BAD SLUG,dtc,Invalid Brand,Invalid,invalid.se,222,,",
    ]);
    writeFindingsCsv(ws.findingsPath, []);
    writeScanStatus(ws.scanStatusPath, {});

    const sentinelReportPath = join(ws.reportsDir, "ahlens-AbCdEfGhIjKlMnOpQrStUv.json");
    const sentinelReportBytes = JSON.stringify({
      report_id: "ahlens-AbCdEfGhIjKlMnOpQrStUv",
      brand_id: "ahlens",
      brand_name: "Åhléns",
      segment: "dtc",
      generated_at: "2026-12-21T15:00:00.000Z",
      findings: [makeAd({ brand_id: "ahlens", ad_id: "201", verdict: "confirmed" })],
    });
    const sentinelSummaryBytes = "brand_id,sentinel\n";
    writeFileSync(sentinelReportPath, sentinelReportBytes, "utf8");
    writeFileSync(ws.summaryCsvPath, sentinelSummaryBytes, "utf8");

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

    expect(readdirSync(ws.reportsDir)).toEqual(["ahlens-AbCdEfGhIjKlMnOpQrStUv.json"]);
    expect(readFileSync(sentinelReportPath, "utf8")).toBe(sentinelReportBytes);
    expect(readFileSync(ws.summaryCsvPath, "utf8")).toBe(sentinelSummaryBytes);
  });

  test("writes brand_summary.csv before touching reports so an unwritable summary leaves data/reports/ byte-identical", () => {
    const ws = makeWorkspace();
    const logger = createLogger({ silent: true });

    writeBrandsFixture(ws.brandsPath, [
      "ahlens,dtc,Åhléns,Åhléns,ahlens.se,111,,",
      "spotify,app,Spotify,Spotify,spotify.com,222,324684580,324684583",
    ]);

    // Existing report for ahlens (would be updated) and spotify (would be deleted)
    const ahlensReportPath = join(ws.reportsDir, "ahlens-AbCdEfGhIjKlMnOpQrStUv.json");
    const spotifyReportPath = join(ws.reportsDir, "spotify-ZyXwVuTsRqPoNmLkJiHgFe.json");
    const ahlensBefore = `${JSON.stringify(
      {
        report_id: "ahlens-AbCdEfGhIjKlMnOpQrStUv",
        brand_id: "ahlens",
        brand_name: "Åhléns",
        segment: "dtc",
        generated_at: "2026-12-21T15:00:00.000Z",
        findings: [makeAd({ brand_id: "ahlens", ad_id: "101", verdict: "confirmed", se_reach: 100 })],
      },
      null,
      2,
    )}\n`;
    const spotifyBefore = `${JSON.stringify(
      {
        report_id: "spotify-ZyXwVuTsRqPoNmLkJiHgFe",
        brand_id: "spotify",
        brand_name: "Spotify",
        segment: "app",
        generated_at: "2026-12-21T15:00:00.000Z",
        findings: [makeApp({ brand_id: "spotify", app_id: "501", verdict: "confirmed" })],
      },
      null,
      2,
    )}\n`;
    writeFileSync(ahlensReportPath, ahlensBefore, "utf8");
    writeFileSync(spotifyReportPath, spotifyBefore, "utf8");

    // Findings update ahlens (adds ad_102) and reject spotify (would delete spotify report)
    writeFindingsCsv(ws.findingsPath, [
      makeAd({ brand_id: "ahlens", ad_id: "101", verdict: "confirmed", se_reach: 100 }),
      makeAd({ brand_id: "ahlens", ad_id: "102", verdict: "confirmed", se_reach: 200 }),
      makeApp({ brand_id: "spotify", app_id: "501", verdict: "rejected" }),
    ]);
    writeScanStatus(ws.scanStatusPath, {
      ahlens: { status: "complete", reason: "", scanned_at: "2026-12-21T16:00:00.000Z" },
      spotify: { status: "complete", reason: "", scanned_at: "2026-12-21T16:00:00.000Z" },
    });

    // Make summaryCsvPath an existing directory so writing it fails
    mkdirSync(ws.summaryCsvPath);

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
    ).toThrow();

    // data/reports/ must be completely byte-identical
    expect(readdirSync(ws.reportsDir).sort()).toEqual([
      "ahlens-AbCdEfGhIjKlMnOpQrStUv.json",
      "spotify-ZyXwVuTsRqPoNmLkJiHgFe.json",
    ]);
    expect(readFileSync(ahlensReportPath, "utf8")).toBe(ahlensBefore);
    expect(readFileSync(spotifyReportPath, "utf8")).toBe(spotifyBefore);
  });
});
