import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FINDINGS_CSV_COLUMNS,
  escapeSpreadsheetText,
  mergeAndWriteFindingsCsv,
  mergeFindings,
  parseFindingsCsvContent,
  readFindingsCsv,
  serializeFindingsCsv,
  unescapeSpreadsheetText,
  writeFindingsCsv,
} from "../src/findings-csv.ts";
import { parseCsvRecords } from "../src/shared/csv.ts";
import type { InfringementItem } from "../src/shared/schema.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "getem-csv-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const sampleMetaAd: InfringementItem = {
  finding_id: "ad_12345678901234567",
  type: "meta_ad",
  brand_id: "ahlens",
  segment: "dtc",
  brand_name: 'Åhléns, "Sverige"',
  flag_reason: "page_name_match:Åhléns; caption_shows_official_domain",
  review_url: "https://www.facebook.com/ads/library/?id=12345678901234567",
  detected_at: "2026-12-21T15:00:00.000Z",
  verdict: "confirmed",
  ad_id: "12345678901234567",
  page_id: "98765432109876543",
  severity: "high",
  page_name: 'Åhléns "Outlet", Malmö',
  ad_text: 'Stor utförsäljning på Åhléns!\n"Allt ska bort", -70% idag\nSkynda dig!',
  eu_total_reach: 15000,
  se_reach: 4200,
  landing_url: "https://fake-ahlens.se/rea",
  url_source: "caption",
  landing_url_manual: "https://real-scam-shop.example/checkout",
  landing_domain: "fake-ahlens.se",
  final_url: "https://real-scam-shop.example/checkout",
  http_status: 200,
  platform_hints: ["Shopify", "Klarna"],
  registrar: "NameCheap, Inc.",
  domain_age_days: 12,
  rdap_status: "ok",
  nameservers: ["ns1.cloudflare.com", "ns2.cloudflare.com"],
  landing_screenshot_path: "screenshots/_sites/fake-ahlens.se.png",
};

const sampleAppClone: InfringementItem = {
  finding_id: "app_se_10293847561029384",
  type: "app_store",
  brand_id: "lansforsakringar",
  segment: "app",
  brand_name: "Länsförsäkringar",
  flag_reason: "app_name_match:Länsförsäkringar; official_developer_unknown",
  review_url: "https://apps.apple.com/se/app/id10293847561029384",
  detected_at: "2026-12-21T15:05:00.000Z",
  verdict: "",
  storefront: "se",
  app_id: "10293847561029384",
  app_name: 'Länsförsäkringar, "Guide" åäö',
  developer_id: "56473829105647382",
  rank: 2,
  developer_name: "Överraskning AB",
};

describe("T7a findings CSV read/write/merge", () => {
  test("full round trip preserves å/ä/ö, commas, quotes, line breaks, lists, and 17-digit prefixed IDs", () => {
    const dir = makeTempDir();
    const csvPath = join(dir, "findings.csv");

    writeFindingsCsv(csvPath, [sampleMetaAd, sampleAppClone]);
    const rawCsv = readFileSync(csvPath, "utf8");

    // Verify exact fixed column header order
    const firstLine = rawCsv.split("\n")[0];
    expect(firstLine).toBe(FINDINGS_CSV_COLUMNS.join(","));

    // Verify Google Sheets anti-rounding prefixes on 17-digit IDs
    expect(rawCsv).toContain("ad_12345678901234567");
    expect(rawCsv).toContain("page_98765432109876543");
    expect(rawCsv).toContain("app_10293847561029384");
    expect(rawCsv).toContain("dev_56473829105647382");
    expect(rawCsv).toContain("Shopify;Klarna");

    const parsed = readFindingsCsv(csvPath);
    expect(parsed).toEqual([sampleMetaAd, sampleAppClone]);
  });

  test("escapes formula-like text (=, +, -, @, tab, CR) on write and accepts both with and without ' on read", () => {
    const triggers = [
      "=HYPERLINK(\"http://evil\")",
      "+46 70 123 45 67",
      "-70% REA idag!",
      "@scamhandle",
      "\tTabbed copy",
      "\rCR copy",
    ];

    for (const text of triggers) {
      const escaped = escapeSpreadsheetText(text);
      expect(escaped.startsWith("'")).toBe(true);
      expect(unescapeSpreadsheetText(escaped)).toBe(text);
      expect(unescapeSpreadsheetText(text)).toBe(text);
    }

    const items: InfringementItem[] = triggers.map((text, idx) => ({
      finding_id: `ad_${1000 + idx}`,
      type: "meta_ad",
      brand_id: "ahlens",
      segment: "dtc",
      brand_name: "Åhléns",
      flag_reason: "ad_text_match:Åhléns",
      review_url: `https://www.facebook.com/ads/library/?id=${1000 + idx}`,
      detected_at: "2026-12-21T15:00:00.000Z",
      verdict: "",
      ad_id: String(1000 + idx),
      page_id: "555555",
      severity: "medium",
      page_name: text.trim() || "Normal Page",
      ad_text: text,
    }));

    const csvWithQuotes = serializeFindingsCsv(items);
    expect(csvWithQuotes).toContain("'-70% REA idag!");
    expect(csvWithQuotes).toContain("'@scamhandle");

    // Round-trip WITH the leading '
    const readWithPrefix = parseFindingsCsvContent(csvWithQuotes);
    expect(readWithPrefix).toEqual(items);

    // Also accept CSV where a spreadsheet stripped the leading '
    const csvWithoutPrefix = csvWithQuotes
      .replace("'-70% REA idag!", "-70% REA idag!")
      .replace("'@scamhandle", "@scamhandle")
      .replace("'+46 70 123 45 67", "+46 70 123 45 67");
    const readWithoutPrefix = parseFindingsCsvContent(csvWithoutPrefix);
    expect(readWithoutPrefix).toEqual(items);
  });

  test("merge keeps verdict and landing_url_manual, isolates same finding_id across two brands, and never drops reviewed/manual rows", () => {
    const existing: InfringementItem[] = [
      // Brand A reviewed ad (present in new scan -> verdict, manual URL & ad_screenshot_path kept, reach updated)
      {
        ...sampleMetaAd,
        brand_id: "ahlens",
        finding_id: "ad_555",
        ad_id: "555",
        verdict: "confirmed",
        landing_url_manual: "https://manual-a.example/deal",
        ad_screenshot_path: "screenshots/manual/ad_555.png",
        se_reach: 100,
      },
      // Brand B SAME finding_id (different brand_id -> independent verdict!)
      {
        ...sampleMetaAd,
        brand_id: "oob-se",
        brand_name: "ÖoB",
        finding_id: "ad_555",
        ad_id: "555",
        verdict: "rejected",
        landing_url_manual: undefined,
      },
      // Reviewed row missing from new scan -> MUST BE KEPT
      {
        ...sampleAppClone,
        brand_id: "lansforsakringar",
        finding_id: "app_se_999",
        app_id: "999",
        verdict: "confirmed",
      },
      // Blank verdict but has landing_url_manual, missing from new scan -> MUST BE KEPT
      {
        ...sampleMetaAd,
        brand_id: "ahlens",
        finding_id: "ad_777",
        ad_id: "777",
        verdict: "",
        landing_url_manual: "https://kept-because-manual.example/shop",
      },
      // Blank verdict and no landing_url_manual, but has hand-filled ad_screenshot_path -> MUST BE KEPT
      {
        ...sampleMetaAd,
        brand_id: "ahlens",
        finding_id: "ad_778",
        ad_id: "778",
        verdict: "",
        landing_url_manual: undefined,
        ad_screenshot_path: "screenshots/manual/ad_778.png",
      },
      // Unreviewed row with no manual data missing from new scan -> dropped
      {
        ...sampleMetaAd,
        brand_id: "ahlens",
        finding_id: "ad_888",
        ad_id: "888",
        verdict: "",
        landing_url_manual: undefined,
        ad_screenshot_path: undefined,
      },
    ];

    const incoming: InfringementItem[] = [
      {
        ...sampleMetaAd,
        brand_id: "ahlens",
        finding_id: "ad_555",
        ad_id: "555",
        verdict: "",
        landing_url_manual: undefined,
        ad_screenshot_path: undefined,
        se_reach: 999,
      },
      {
        ...sampleMetaAd,
        brand_id: "oob-se",
        brand_name: "ÖoB",
        finding_id: "ad_555",
        ad_id: "555",
        verdict: "",
        landing_url_manual: undefined,
        se_reach: 250,
      },
    ];

    const merged = mergeFindings(existing, incoming);
    expect(merged).toHaveLength(5);

    const ahlens555 = merged.find(
      (i) => i.brand_id === "ahlens" && i.finding_id === "ad_555",
    );
    const oob555 = merged.find(
      (i) => i.brand_id === "oob-se" && i.finding_id === "ad_555",
    );
    const keptReviewed = merged.find((i) => i.finding_id === "app_se_999");
    const keptManual = merged.find((i) => i.finding_id === "ad_777");
    const keptAdShot = merged.find((i) => i.finding_id === "ad_778");
    const droppedUnreviewed = merged.find((i) => i.finding_id === "ad_888");

    expect(ahlens555?.verdict).toBe("confirmed");
    expect(ahlens555?.type === "meta_ad" && ahlens555.landing_url_manual).toBe(
      "https://manual-a.example/deal",
    );
    expect(ahlens555?.type === "meta_ad" && ahlens555.ad_screenshot_path).toBe(
      "screenshots/manual/ad_555.png",
    );
    expect(ahlens555?.type === "meta_ad" && ahlens555.se_reach).toBe(999);

    expect(oob555?.verdict).toBe("rejected");
    expect(oob555?.type === "meta_ad" && oob555.se_reach).toBe(250);

    expect(keptReviewed?.verdict).toBe("confirmed");
    expect(
      keptManual?.type === "meta_ad" && keptManual.landing_url_manual,
    ).toBe("https://kept-because-manual.example/shop");
    expect(
      keptAdShot?.type === "meta_ad" && keptAdShot.ad_screenshot_path,
    ).toBe("screenshots/manual/ad_778.png");
    expect(droppedUnreviewed).toBeUndefined();
  });

  test("stops with spreadsheet row number (ignoring embedded newlines) and finding_id on invalid verdict, never overwriting file", () => {
    const dir = makeTempDir();
    const csvPath = join(dir, "findings.csv");

    // Row 2 has 3 embedded line breaks in ad_text; Row 3 is sampleAppClone with invalid verdict
    const validCsv = serializeFindingsCsv([
      sampleMetaAd,
      { ...sampleAppClone, verdict: "confirmed" },
    ]);
    // Replace only row 3's verdict (leave row 2 confirmed)
    const lastConfirmedIdx = validCsv.lastIndexOf(",confirmed,");
    const brokenCsv =
      validCsv.slice(0, lastConfirmedIdx) +
      ",maybe_fake," +
      validCsv.slice(lastConfirmedIdx + ",confirmed,".length);
    writeFileSync(csvPath, brokenCsv, "utf8");

    // File line is 5, but spreadsheet row is Row 3, and finding_id must appear in error
    expect(() => readFindingsCsv(csvPath)).toThrow(
      /Row 3 \(finding_id=app_se_10293847561029384\).*verdict/i,
    );
    expect(() => mergeAndWriteFindingsCsv(csvPath, [sampleMetaAd])).toThrow(
      /Row 3 \(finding_id=app_se_10293847561029384\).*verdict/i,
    );

    // Existing file must NOT have been overwritten
    expect(readFileSync(csvPath, "utf8")).toBe(brokenCsv);
  });

  test("reports locked file clearly on rename failure and cleans up temporary file", () => {
    const dir = makeTempDir();
    const csvPath = join(dir, "findings.csv");

    const lockedRename = () => {
      const err = new Error("EBUSY: resource busy or locked") as NodeJS.ErrnoException;
      err.code = "EBUSY";
      throw err;
    };

    expect(() =>
      writeFindingsCsv(csvPath, [sampleMetaAd], { renameFn: lockedRename }),
    ).toThrow(/file is locked/i);

    // Temp file cleaned up, target file not created
    expect(existsSync(csvPath)).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  });

  test("T10a: Google-found fake_shop survives save/reload with all ad fields blank, and merge preserves verdict, original detected_at, and combined sources", () => {
    const dir = makeTempDir();
    const csvPath = join(dir, "findings.csv");

    const shop: Extract<InfringementItem, { type: "fake_shop" }> = {
      finding_id: "shop_fake-ahlens.se",
      type: "fake_shop",
      brand_id: "ahlens",
      segment: "dtc",
      brand_name: "Åhléns",
      flag_reason: "Found on Google for Åhléns rea",
      review_url: "https://www.fake-ahlens.se/rea",
      detected_at: "2026-12-28T09:00:00.000Z",
      verdict: "confirmed",
      shop_url: "https://www.fake-ahlens.se/rea",
      shop_domain: "fake-ahlens.se",
      sources: ["google"],
      final_url: "https://www.fake-ahlens.se/rea",
      http_status: 200,
      platform_hints: ["Shopify"],
      payment_hints: ["Klarna", "Stripe"],
      registrar: "NameCheap, Inc.",
      domain_age_days: 5,
      rdap_status: "ok",
      nameservers: ["ns1.example.net"],
      landing_screenshot_path: "screenshots/_sites/fake-ahlens.se.png",
    };

    writeFindingsCsv(csvPath, [shop]);
    const rawCsv = readFileSync(csvPath, "utf8");
    const parsedRecords = parseCsvRecords(rawCsv);
    const headers = parsedRecords[0]!.ok ? parsedRecords[0]!.fields : [];
    const rowValues = parsedRecords[1]!.ok ? parsedRecords[1]!.fields : [];
    const adOnlyCols = [
      "ad_id",
      "page_id",
      "severity",
      "page_name",
      "ad_text",
      "eu_total_reach",
      "se_reach",
      "landing_url",
      "url_source",
      "landing_url_manual",
      "landing_domain",
      "ad_screenshot_path",
    ];
    for (const col of adOnlyCols) {
      const idx = headers.indexOf(col);
      expect(idx).toBeGreaterThanOrEqual(0);
      expect(rowValues[idx]).toBe("");
    }

    const loaded = readFindingsCsv(csvPath);
    expect(loaded).toEqual([shop]);

    // Rerun finds the same shop later from a second source -> keeps verdict & original detected_at, combines sources
    const incoming: InfringementItem = {
      ...shop,
      detected_at: "2026-12-29T15:00:00.000Z",
      verdict: "",
      sources: ["google", "customer_tip"],
    };
    const merged = mergeAndWriteFindingsCsv(csvPath, [incoming]);
    expect(merged).toHaveLength(1);
    const updated = merged[0]!;
    expect(updated.verdict).toBe("confirmed");
    expect(updated.detected_at).toBe("2026-12-28T09:00:00.000Z");
    if (updated.type === "fake_shop") {
      expect(updated.sources).toEqual(["google", "customer_tip"]);
    }
  });
});
