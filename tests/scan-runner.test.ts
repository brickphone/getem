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

const tempDirs: string[] = [];

function makeWorkspace(): {
  root: string;
  brandsPath: string;
  findingsPath: string;
  scanStatusPath: string;
  rawDir: string;
  reportsDir: string;
  summaryCsvPath: string;
} {
  const root = mkdtempSync(join(tmpdir(), "getem-scan-test-"));
  tempDirs.push(root);
  const dataDir = join(root, "data");
  const outputDir = join(dataDir, "output");
  const rawDir = join(dataDir, "raw");
  const reportsDir = join(dataDir, "reports");
  mkdirSync(outputDir, { recursive: true });
  mkdirSync(rawDir, { recursive: true });
  mkdirSync(reportsDir, { recursive: true });

  return {
    root,
    brandsPath: join(dataDir, "brands.csv"),
    findingsPath: join(outputDir, "findings.csv"),
    scanStatusPath: join(outputDir, "scan_status.json"),
    rawDir,
    reportsDir,
    summaryCsvPath: join(outputDir, "brand_summary.csv"),
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createFakeClock(startMs = Date.parse("2026-12-21T15:00:00.000Z")) {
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

function jsonResponse(results: ItunesAppResult[], status = 200): Response {
  return new Response(
    JSON.stringify({ resultCount: results.length, results }),
    {
      status,
      headers: { "Content-Type": "application/json" },
    },
  );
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
    verdict: "",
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
    brand_id: "lansforsakringar",
    segment: "app",
    brand_name: "Länsförsäkringar",
    flag_reason: "app_name_match:Länsförsäkringar",
    review_url: `https://apps.apple.com/${storefront}/app/id${appId}`,
    detected_at: "2026-12-21T15:00:00.000Z",
    verdict: "",
    storefront,
    app_id: appId,
    app_name: "Länsförsäkringar Clone",
    developer_id: "888",
    rank: 2,
    ...overrides,
  };
}

describe("T7b scan-runner (App Store wiring)", () => {
  test("scans one dtc and two app brands with å/ä/ö intact and writes findings and statuses", async () => {
    const ws = makeWorkspace();
    const clock = createFakeClock();
    const logger = createLogger({ silent: true });

    writeBrandsFixture(ws.brandsPath, [
      "ahlens,dtc,Åhléns,Åhléns,ahlens.se,111,,",
      "lansforsakringar,app,Länsförsäkringar,Länsförsäkringar,lansforsakringar.se,222,10001,20001",
      "oppna-appen,app,Öppna Appen,Öppna Appen,oppna.se,333,10002,20002",
    ]);

    const fetchedTerms: string[] = [];
    const fetchFn: FetchLike = async (input) => {
      const url = new URL(String(input));
      const term = url.searchParams.get("term") ?? "";
      fetchedTerms.push(term);

      if (term === "Länsförsäkringar") {
        return jsonResponse([
          // Official developer -> skipped
          {
            trackId: 10001,
            trackName: "Länsförsäkringar",
            trackViewUrl: "https://apps.apple.com/se/app/id10001",
            artistId: 20001,
            sellerName: "Länsförsäkringar AB",
          },
          // Clone -> flagged with å/ä/ö intact
          {
            trackId: 50001,
            trackName: "Länsförsäkringar Hjälp åäö",
            trackViewUrl: "https://apps.apple.com/se/app/id50001",
            artistId: 99001,
            sellerName: "Övrig Utvecklare AB",
          },
        ]);
      }

      if (term === "Öppna Appen") {
        return jsonResponse([
          {
            trackId: 50002,
            trackName: "Öppna Appen Plus",
            trackViewUrl: "https://apps.apple.com/se/app/id50002",
            artistId: 99002,
            sellerName: "Kopia AB",
          },
        ]);
      }

      return jsonResponse([]);
    };

    const result = await runScan({
      logger,
      brandsPath: ws.brandsPath,
      findingsPath: ws.findingsPath,
      scanStatusPath: ws.scanStatusPath,
      rawDir: ws.rawDir,
      storefronts: ["se"],
      fetchFn,
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
    });

    // DTC brand never called iTunes
    expect(fetchedTerms).toEqual(["Länsförsäkringar", "Öppna Appen"]);

    expect(result.brandsScanned).toBe(3);
    expect(result.incompleteCount).toBe(3);
    expect(result.findingCount).toBe(2);
    expect(result.skippedBrands).toBe(0);
    expect(result.outputText).toContain("3");
    expect(result.outputText).toContain("2");

    // Verify findings.csv on disk preserves å/ä/ö
    const diskFindings = readFindingsCsv(ws.findingsPath);
    expect(diskFindings).toHaveLength(2);
    const lf = diskFindings.find((f) => f.brand_id === "lansforsakringar");
    const oa = diskFindings.find((f) => f.brand_id === "oppna-appen");
    expect(lf?.type).toBe("app_store");
    if (lf?.type === "app_store") {
      expect(lf.brand_name).toBe("Länsförsäkringar");
      expect(lf.app_name).toBe("Länsförsäkringar Hjälp åäö");
      expect(lf.developer_name).toBe("Övrig Utvecklare AB");
      expect(lf.rank).toBe(2);
    }
    expect(oa?.type).toBe("app_store");
    if (oa?.type === "app_store") {
      expect(oa.brand_name).toBe("Öppna Appen");
      expect(oa.app_name).toBe("Öppna Appen Plus");
      expect(oa.rank).toBe(1);
    }

    // Verify scan_status.json has exactly one entry per valid brand
    const diskStatuses = readScanStatus(ws.scanStatusPath);
    expect(Object.keys(diskStatuses)).toEqual([
      "ahlens",
      "lansforsakringar",
      "oppna-appen",
    ]);
    expect(diskStatuses.ahlens?.status).toBe("incomplete");
    expect(diskStatuses.ahlens?.reason).toBe("meta_not_scanned");
    expect(diskStatuses.lansforsakringar?.status).toBe("incomplete");
    expect(diskStatuses.lansforsakringar?.reason).toBe("meta_not_scanned");
    expect(diskStatuses["oppna-appen"]?.status).toBe("incomplete");
    expect(diskStatuses["oppna-appen"]?.reason).toBe("meta_not_scanned");
  });

  test("failing app brand gets itunes_failed; meta_not_scanned, keeps old unreviewed rows, and other brand is still scanned", async () => {
    const ws = makeWorkspace();
    const clock = createFakeClock();
    const logged: string[] = [];
    const logger = createLogger({
      silent: true,
      sink: (line) => logged.push(line),
    });

    writeBrandsFixture(ws.brandsPath, [
      "failing-app,app,FailingApp,FailingApp,failing.com,111,10001,20001",
      "healthy-app,app,HealthyApp,HealthyApp,healthy.com,222,10002,20002",
    ]);

    // Existing unreviewed row for the failing app brand
    const oldUnreviewedRow = makeApp({
      brand_id: "failing-app",
      brand_name: "FailingApp",
      app_id: "77701",
      app_name: "FailingApp Fake",
      flag_reason: "app_name_match:FailingApp",
      verdict: "",
    });
    writeFindingsCsv(ws.findingsPath, [oldUnreviewedRow]);

    const fetchFn: FetchLike = async (input) => {
      const url = new URL(String(input));
      const term = url.searchParams.get("term") ?? "";
      if (term === "FailingApp") {
        return new Response("Service Unavailable", { status: 503 });
      }
      return jsonResponse([
        {
          trackId: 88801,
          trackName: "HealthyApp Clone",
          trackViewUrl: "https://apps.apple.com/se/app/id88801",
          artistId: 99888,
          sellerName: "Clone Studio",
        },
      ]);
    };

    const result = await runScan({
      logger,
      brandsPath: ws.brandsPath,
      findingsPath: ws.findingsPath,
      scanStatusPath: ws.scanStatusPath,
      rawDir: ws.rawDir,
      storefronts: ["se"],
      fetchFn,
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
      maxAttempts: 2,
    });

    const statuses = readScanStatus(ws.scanStatusPath);
    expect(statuses["failing-app"]?.status).toBe("incomplete");
    expect(statuses["failing-app"]?.reason).toBe(
      "itunes_failed; meta_not_scanned",
    );
    expect(statuses["healthy-app"]?.status).toBe("incomplete");
    expect(statuses["healthy-app"]?.reason).toBe("meta_not_scanned");

    // Failed brand's old unreviewed row is kept AND healthy brand's new finding is written
    const findings = readFindingsCsv(ws.findingsPath);
    expect(findings.map((f) => `${f.brand_id}:${f.finding_id}`)).toEqual([
      "healthy-app:app_se_88801",
      "failing-app:app_se_77701",
    ]);
    expect(result.findingCount).toBe(2);
    expect(logged.some((l) => l.includes("iTunes search failed"))).toBe(true);
  });

  test("an unexpected throw for one brand does not stop the others and never leaks raw error text into reason", async () => {
    const ws = makeWorkspace();
    const clock = createFakeClock();
    const logged: string[] = [];
    const logger = createLogger({
      silent: true,
      sink: (line) => logged.push(line),
    });

    writeBrandsFixture(ws.brandsPath, [
      "boom-app,app,BoomApp,BoomApp,boom.com,111,10001,20001",
      "ok-app,app,OkApp,OkApp,ok.com,222,10002,20002",
    ]);

    const fetchFn: FetchLike = async () =>
      jsonResponse([
        {
          trackId: 66601,
          trackName: "OkApp Clone",
          trackViewUrl: "https://apps.apple.com/se/app/id66601",
          artistId: 99666,
        },
      ]);

    const result = await runScan({
      logger,
      brandsPath: ws.brandsPath,
      findingsPath: ws.findingsPath,
      scanStatusPath: ws.scanStatusPath,
      rawDir: ws.rawDir,
      storefronts: ["se"],
      fetchFn,
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
      searchItunesFn: async (brand, opts) => {
        if (brand.brand_id === "boom-app") {
          throw new Error("secret internal crash details");
        }
        return searchItunesForBrand(brand, opts);
      },
    });

    const statuses = readScanStatus(ws.scanStatusPath);
    expect(statuses["boom-app"]?.status).toBe("incomplete");
    expect(statuses["boom-app"]?.reason).toBe(
      "itunes_failed; meta_not_scanned",
    );
    expect(statuses["boom-app"]?.reason).not.toContain("secret internal crash");
    expect(statuses["ok-app"]?.status).toBe("incomplete");
    expect(statuses["ok-app"]?.reason).toBe("meta_not_scanned");

    expect(logged.some((l) => l.includes("secret internal crash details"))).toBe(
      true,
    );
    expect(result.findings.map((f) => f.finding_id)).toEqual(["app_se_66601"]);
  });

  test("preserves existing verdicts, unreviewed meta_ad rows, and rows for a brand_id missing from brands.csv", async () => {
    const ws = makeWorkspace();
    const clock = createFakeClock();
    const logger = createLogger({ silent: true });

    writeBrandsFixture(ws.brandsPath, [
      "ahlens,dtc,Åhléns,Åhléns,ahlens.se,111,,",
      "lansforsakringar,app,Länsförsäkringar,Länsförsäkringar,lansforsakringar.se,222,10001,20001",
    ]);

    const confirmedApp = makeApp({
      brand_id: "lansforsakringar",
      app_id: "50001",
      app_name: "Länsförsäkringar Old Name",
      verdict: "confirmed",
    });
    const unreviewedDtcAd = makeAd({
      brand_id: "ahlens",
      ad_id: "2001",
      verdict: "",
    });
    const unreviewedAppAd = makeAd({
      brand_id: "lansforsakringar",
      segment: "app",
      brand_name: "Länsförsäkringar",
      ad_id: "2002",
      verdict: "",
    });
    const orphanRow = makeAd({
      brand_id: "removed-brand",
      brand_name: "Removed Brand",
      ad_id: "2003",
      verdict: "",
    });
    writeFindingsCsv(ws.findingsPath, [
      confirmedApp,
      unreviewedDtcAd,
      unreviewedAppAd,
      orphanRow,
    ]);

    // Pre-existing scan_status.json also has removed-brand -> must NOT remain in scan_status.json
    writeScanStatus(ws.scanStatusPath, {
      "removed-brand": {
        status: "incomplete",
        reason: "meta_not_scanned",
        scanned_at: "2026-12-20T10:00:00.000Z",
      },
    });

    const fetchFn: FetchLike = async () =>
      jsonResponse([
        {
          trackId: 50001,
          trackName: "Länsförsäkringar Updated Name",
          trackViewUrl: "https://apps.apple.com/se/app/id50001",
          artistId: 888,
        },
      ]);

    await runScan({
      logger,
      brandsPath: ws.brandsPath,
      findingsPath: ws.findingsPath,
      scanStatusPath: ws.scanStatusPath,
      rawDir: ws.rawDir,
      storefronts: ["se"],
      fetchFn,
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
    });

    const findings = readFindingsCsv(ws.findingsPath);
    expect(findings).toHaveLength(4);

    // Existing verdict preserved on refreshed app finding
    const refreshedApp = findings.find(
      (f) => f.brand_id === "lansforsakringar" && f.finding_id === "app_se_50001",
    );
    expect(refreshedApp?.verdict).toBe("confirmed");
    if (refreshedApp?.type === "app_store") {
      expect(refreshedApp.app_name).toBe("Länsförsäkringar Updated Name");
    }

    // Unreviewed meta_ad rows and orphan brand row all survive
    expect(
      findings.some((f) => f.brand_id === "ahlens" && f.finding_id === "ad_2001"),
    ).toBe(true);
    expect(
      findings.some(
        (f) => f.brand_id === "lansforsakringar" && f.finding_id === "ad_2002",
      ),
    ).toBe(true);
    expect(
      findings.some(
        (f) => f.brand_id === "removed-brand" && f.finding_id === "ad_2003",
      ),
    ).toBe(true);

    // scan_status.json has exactly one entry per valid brand in brands.csv
    const statuses = readScanStatus(ws.scanStatusPath);
    expect(Object.keys(statuses)).toEqual(["ahlens", "lansforsakringar"]);
  });

  test("second run with a later clock makes zero fetch calls and writes byte-identical findings.csv and scan_status.json", async () => {
    const ws = makeWorkspace();
    const clock = createFakeClock(Date.parse("2026-12-21T15:00:00.000Z"));
    const logger = createLogger({ silent: true });

    writeBrandsFixture(ws.brandsPath, [
      "ahlens,dtc,Åhléns,Åhléns,ahlens.se,111,,",
      "spotify,app,Spotify,Spotify,spotify.com,222,324684580,324684583",
    ]);

    // Include an existing unreviewed meta_ad so carried-over row ordering is tested too
    writeFindingsCsv(ws.findingsPath, [
      makeAd({ brand_id: "ahlens", ad_id: "3001", verdict: "" }),
    ]);

    let fetchCount = 0;
    const fetchFn: FetchLike = async () => {
      fetchCount += 1;
      return jsonResponse([
        {
          trackId: 55501,
          trackName: "Spotify Free MP3",
          trackViewUrl: "https://apps.apple.com/se/app/id55501",
          artistId: 99555,
        },
      ]);
    };

    await runScan({
      logger,
      brandsPath: ws.brandsPath,
      findingsPath: ws.findingsPath,
      scanStatusPath: ws.scanStatusPath,
      rawDir: ws.rawDir,
      storefronts: ["se"],
      fetchFn,
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
    });

    expect(fetchCount).toBe(1);
    const findingsAfterRun1 = readFileSync(ws.findingsPath, "utf8");
    const statusAfterRun1 = readFileSync(ws.scanStatusPath, "utf8");

    // Advance clock to next day and rerun
    clock.setTime("2026-12-22T18:30:00.000Z");
    fetchCount = 0;

    await runScan({
      logger,
      brandsPath: ws.brandsPath,
      findingsPath: ws.findingsPath,
      scanStatusPath: ws.scanStatusPath,
      rawDir: ws.rawDir,
      storefronts: ["se"],
      fetchFn,
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
    });

    expect(fetchCount).toBe(0);
    expect(readFileSync(ws.findingsPath, "utf8")).toBe(findingsAfterRun1);
    expect(readFileSync(ws.scanStatusPath, "utf8")).toBe(statusAfterRun1);
  });

  test("stops with zero fetch calls and no file changes on invalid findings.csv or invalid scan_status.json", async () => {
    const ws = makeWorkspace();
    const clock = createFakeClock();
    const logger = createLogger({ silent: true });

    writeBrandsFixture(ws.brandsPath, [
      "spotify,app,Spotify,Spotify,spotify.com,222,324684580,324684583",
    ]);

    let fetchCount = 0;
    const fetchFn: FetchLike = async () => {
      fetchCount += 1;
      return jsonResponse([]);
    };

    // Case 1: invalid findings.csv + valid scan_status.json
    const badFindingsBytes = "finding_id,type\nnot-valid\n";
    const validStatus: ScanStatusFile = {
      spotify: {
        status: "incomplete",
        reason: "meta_not_scanned",
        scanned_at: "2026-12-21T14:00:00.000Z",
      },
    };
    writeFileSync(ws.findingsPath, badFindingsBytes, "utf8");
    writeScanStatus(ws.scanStatusPath, validStatus);
    const validStatusBytes = readFileSync(ws.scanStatusPath, "utf8");

    await expect(
      runScan({
        logger,
        brandsPath: ws.brandsPath,
        findingsPath: ws.findingsPath,
        scanStatusPath: ws.scanStatusPath,
        rawDir: ws.rawDir,
        storefronts: ["se"],
        fetchFn,
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
      }),
    ).rejects.toThrow(/Invalid findings CSV/i);

    expect(fetchCount).toBe(0);
    expect(readFileSync(ws.findingsPath, "utf8")).toBe(badFindingsBytes);
    expect(readFileSync(ws.scanStatusPath, "utf8")).toBe(validStatusBytes);

    // Case 2: valid findings.csv + invalid scan_status.json
    writeFindingsCsv(ws.findingsPath, [
      makeAd({ brand_id: "spotify", segment: "app", brand_name: "Spotify", ad_id: "4001" }),
    ]);
    const validFindingsBytes = readFileSync(ws.findingsPath, "utf8");
    const badStatusBytes = '{"spotify": {"status": "incomplete", "reason": "", "scanned_at": "2026-12-21T14:00:00.000Z"}}';
    writeFileSync(ws.scanStatusPath, badStatusBytes, "utf8");

    await expect(
      runScan({
        logger,
        brandsPath: ws.brandsPath,
        findingsPath: ws.findingsPath,
        scanStatusPath: ws.scanStatusPath,
        rawDir: ws.rawDir,
        storefronts: ["se"],
        fetchFn,
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
      }),
    ).rejects.toThrow(/Invalid scan status/i);

    expect(fetchCount).toBe(0);
    expect(readFileSync(ws.findingsPath, "utf8")).toBe(validFindingsBytes);
    expect(readFileSync(ws.scanStatusPath, "utf8")).toBe(badStatusBytes);

    // Case 3: missing brands.csv and brands.csv with only invalid rows
    writeScanStatus(ws.scanStatusPath, validStatus);
    const validStatusBytes2 = readFileSync(ws.scanStatusPath, "utf8");
    const missingBrandsPath = join(ws.root, "data", "does-not-exist.csv");

    await expect(
      runScan({
        logger,
        brandsPath: missingBrandsPath,
        findingsPath: ws.findingsPath,
        scanStatusPath: ws.scanStatusPath,
        rawDir: ws.rawDir,
        storefronts: ["se"],
        fetchFn,
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
      }),
    ).rejects.toThrow(/Brands CSV not found/i);

    writeBrandsFixture(ws.brandsPath, [
      "BAD SLUG,app,Bad,Bad,bad.com,111,,",
    ]);
    await expect(
      runScan({
        logger,
        brandsPath: ws.brandsPath,
        findingsPath: ws.findingsPath,
        scanStatusPath: ws.scanStatusPath,
        rawDir: ws.rawDir,
        storefronts: ["se"],
        fetchFn,
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
      }),
    ).rejects.toThrow(/No valid brands found/i);

    expect(fetchCount).toBe(0);
    expect(readFileSync(ws.findingsPath, "utf8")).toBe(validFindingsBytes);
    expect(readFileSync(ws.scanStatusPath, "utf8")).toBe(validStatusBytes2);
  });

  test("buildReports runs on scan output and shows 'no data', never 0%", async () => {
    const ws = makeWorkspace();
    const clock = createFakeClock();
    const logger = createLogger({ silent: true });

    writeBrandsFixture(ws.brandsPath, [
      "ahlens,dtc,Åhléns,Åhléns,ahlens.se,111,,",
      "spotify,app,Spotify,Spotify,spotify.com,222,324684580,324684583",
    ]);

    const fetchFn: FetchLike = async () =>
      jsonResponse([
        {
          trackId: 55599,
          trackName: "Spotify Clone",
          trackViewUrl: "https://apps.apple.com/se/app/id55599",
          artistId: 99555,
        },
      ]);

    await runScan({
      logger,
      brandsPath: ws.brandsPath,
      findingsPath: ws.findingsPath,
      scanStatusPath: ws.scanStatusPath,
      rawDir: ws.rawDir,
      storefronts: ["se"],
      fetchFn,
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

    expect(reportRes.summary.deciding.dtc_confirmed_ad_with_reach.display).toBe(
      "no data",
    );
    expect(reportRes.summary.deciding.app_confirmed_ad_with_reach.display).toBe(
      "no data",
    );
    expect(reportRes.summary.deciding.app_confirmed_clone.display).toBe(
      "no data",
    );
    expect(reportRes.outputText).toContain(
      "DTC brands with confirmed ad with SE reach: no data",
    );
    expect(reportRes.outputText).toContain(
      "App brands with confirmed ad with EU reach: no data",
    );
    expect(reportRes.outputText).toContain(
      "App brands with confirmed App Store clone:  no data",
    );
    expect(reportRes.outputText).not.toContain("0%");
    expect(reportRes.outputText).not.toContain("0.0%");
    expect(reportRes.outputText).toContain("ahlens (dtc): meta_not_scanned");
    expect(reportRes.outputText).toContain("spotify (app): meta_not_scanned");
  });

  test("per-source carry-over: drops unreviewed app_store row once official_developer_id excludes it, keeps confirmed app_store row, keeps unreviewed app_store row when one storefront fails, and keeps unreviewed meta_ad in all cases", async () => {
    const officialAppResult: ItunesAppResult = {
      trackId: 90100,
      trackName: "Länsförsäkringar",
      trackViewUrl: "https://apps.apple.com/se/app/id90100",
      artistId: 20001,
      sellerName: "Länsförsäkringar AB",
    };

    const unreviewedMetaAd = makeAd({
      brand_id: "lansforsakringar",
      segment: "app",
      brand_name: "Länsförsäkringar",
      ad_id: "9101",
      verdict: "",
    });

    // Case 1: unreviewed app row -> official_developer_id added & iTunes succeeds -> app row is dropped, meta_ad stays
    {
      const ws = makeWorkspace();
      const clock = createFakeClock();
      const logger = createLogger({ silent: true });

      // Initial scan without official_developer_id flags trackId 90100
      writeBrandsFixture(ws.brandsPath, [
        "lansforsakringar,app,Länsförsäkringar,Länsförsäkringar,lansforsakringar.se,222,,",
      ]);
      writeFindingsCsv(ws.findingsPath, [unreviewedMetaAd]);

      const fetchFn: FetchLike = async () => jsonResponse([officialAppResult]);

      await runScan({
        logger,
        brandsPath: ws.brandsPath,
        findingsPath: ws.findingsPath,
        scanStatusPath: ws.scanStatusPath,
        rawDir: ws.rawDir,
        storefronts: ["se"],
        fetchFn,
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
      });

      const afterFirst = readFindingsCsv(ws.findingsPath);
      expect(afterFirst.map((f) => f.finding_id).sort()).toEqual([
        "ad_9101",
        "app_se_90100",
      ]);

      // Now add official_developer_id=20001 and rerun -> unreviewed app row must be gone, meta_ad stays
      writeBrandsFixture(ws.brandsPath, [
        "lansforsakringar,app,Länsförsäkringar,Länsförsäkringar,lansforsakringar.se,222,,20001",
      ]);
      await runScan({
        logger,
        brandsPath: ws.brandsPath,
        findingsPath: ws.findingsPath,
        scanStatusPath: ws.scanStatusPath,
        rawDir: ws.rawDir,
        storefronts: ["se"],
        fetchFn,
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
      });

      const afterSecond = readFindingsCsv(ws.findingsPath);
      expect(afterSecond.map((f) => f.finding_id)).toEqual(["ad_9101"]);

      // Unchanged rerun with later clock -> zero fetch calls and byte-identical outputs
      const findingsBefore = readFileSync(ws.findingsPath, "utf8");
      const statusBefore = readFileSync(ws.scanStatusPath, "utf8");
      clock.setTime("2026-12-23T12:00:00.000Z");
      let fetchCalls = 0;
      await runScan({
        logger,
        brandsPath: ws.brandsPath,
        findingsPath: ws.findingsPath,
        scanStatusPath: ws.scanStatusPath,
        rawDir: ws.rawDir,
        storefronts: ["se"],
        fetchFn: async () => {
          fetchCalls += 1;
          return jsonResponse([officialAppResult]);
        },
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
      });
      expect(fetchCalls).toBe(0);
      expect(readFileSync(ws.findingsPath, "utf8")).toBe(findingsBefore);
      expect(readFileSync(ws.scanStatusPath, "utf8")).toBe(statusBefore);
    }

    // Case 2: confirmed app row -> official_developer_id added & iTunes succeeds -> confirmed row stays with verdict, meta_ad stays
    {
      const ws = makeWorkspace();
      const clock = createFakeClock();
      const logger = createLogger({ silent: true });

      writeBrandsFixture(ws.brandsPath, [
        "lansforsakringar,app,Länsförsäkringar,Länsförsäkringar,lansforsakringar.se,222,,20001",
      ]);
      const confirmedApp = makeApp({
        brand_id: "lansforsakringar",
        app_id: "90100",
        app_name: "Länsförsäkringar",
        developer_id: "20001",
        verdict: "confirmed",
      });
      writeFindingsCsv(ws.findingsPath, [confirmedApp, unreviewedMetaAd]);

      let fetchCalls = 0;
      const fetchFn: FetchLike = async () => {
        fetchCalls += 1;
        return jsonResponse([officialAppResult]);
      };

      await runScan({
        logger,
        brandsPath: ws.brandsPath,
        findingsPath: ws.findingsPath,
        scanStatusPath: ws.scanStatusPath,
        rawDir: ws.rawDir,
        storefronts: ["se"],
        fetchFn,
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
      });

      expect(fetchCalls).toBe(1);
      const after = readFindingsCsv(ws.findingsPath);
      expect(after.map((f) => f.finding_id).sort()).toEqual([
        "ad_9101",
        "app_se_90100",
      ]);
      const keptApp = after.find((f) => f.finding_id === "app_se_90100");
      expect(keptApp?.verdict).toBe("confirmed");

      // Unchanged rerun with later clock -> zero fetch calls and byte-identical outputs
      const findingsBefore = readFileSync(ws.findingsPath, "utf8");
      const statusBefore = readFileSync(ws.scanStatusPath, "utf8");
      clock.setTime("2026-12-23T12:00:00.000Z");
      fetchCalls = 0;
      await runScan({
        logger,
        brandsPath: ws.brandsPath,
        findingsPath: ws.findingsPath,
        scanStatusPath: ws.scanStatusPath,
        rawDir: ws.rawDir,
        storefronts: ["se"],
        fetchFn,
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
      });
      expect(fetchCalls).toBe(0);
      expect(readFileSync(ws.findingsPath, "utf8")).toBe(findingsBefore);
      expect(readFileSync(ws.scanStatusPath, "utf8")).toBe(statusBefore);
    }

    // Case 3: unreviewed app row + official_developer_id added, but one storefront fails -> unreviewed app row stays, meta_ad stays
    {
      const ws = makeWorkspace();
      const clock = createFakeClock();
      const logger = createLogger({ silent: true });

      writeBrandsFixture(ws.brandsPath, [
        "lansforsakringar,app,Länsförsäkringar,Länsförsäkringar,lansforsakringar.se,222,,20001",
      ]);
      const unreviewedApp = makeApp({
        brand_id: "lansforsakringar",
        storefront: "se",
        app_id: "90100",
        app_name: "Länsförsäkringar",
        developer_id: "20001",
        verdict: "",
      });
      writeFindingsCsv(ws.findingsPath, [unreviewedApp, unreviewedMetaAd]);

      const fetchFn: FetchLike = async (input) => {
        const url = new URL(String(input));
        const country = url.searchParams.get("country");
        if (country === "us") {
          return new Response("Service Unavailable", { status: 503 });
        }
        return jsonResponse([officialAppResult]);
      };

      await runScan({
        logger,
        brandsPath: ws.brandsPath,
        findingsPath: ws.findingsPath,
        scanStatusPath: ws.scanStatusPath,
        rawDir: ws.rawDir,
        storefronts: ["us", "se"],
        fetchFn,
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
        maxAttempts: 2,
      });

      const statuses = readScanStatus(ws.scanStatusPath);
      expect(statuses.lansforsakringar?.reason).toBe(
        "itunes_failed; meta_not_scanned",
      );

      const after = readFindingsCsv(ws.findingsPath);
      expect(after.map((f) => f.finding_id).sort()).toEqual([
        "ad_9101",
        "app_se_90100",
      ]);
    }
  });
});
