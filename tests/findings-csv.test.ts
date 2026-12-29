import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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

const sampleFakeShop: InfringementItem = {
  finding_id: "shop_fake-ahlens.se",
  type: "fake_shop",
  brand_id: "ahlens",
  segment: "dtc",
  brand_name: 'Åhléns, "Sverige"',
  flag_reason: 'Stor utförsäljning på Åhléns!\n"Allt ska bort", -70% idag\nGoogle #1',
  review_url: "https://fake-ahlens.se/rea",
  detected_at: "2026-12-28T09:00:00.000Z",
  verdict: "confirmed",
  shop_url: "https://fake-ahlens.se/rea",
  shop_domain: "fake-ahlens.se",
  sources: ["google", "customer_tip"],
  final_url: "https://real-scam-shop.example/checkout",
  http_status: 200,
  platform_hints: ["Shopify"],
  payment_hints: ["Klarna", "Stripe"],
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

describe("findings CSV read/write/merge (shop-first)", () => {
  test("full round trip preserves å/ä/ö, commas, quotes, line breaks, lists, and 17-digit prefixed app IDs, with no ad columns", () => {
    const dir = makeTempDir();
    const csvPath = join(dir, "findings.csv");

    writeFindingsCsv(csvPath, [sampleFakeShop, sampleAppClone]);
    const rawCsv = readFileSync(csvPath, "utf8");

    const firstLine = rawCsv.split("\n")[0]!;
    expect(firstLine).toBe(FINDINGS_CSV_COLUMNS.join(","));
    expect(firstLine).not.toContain("ad_id");
    expect(firstLine).not.toContain("page_id");
    expect(firstLine).not.toContain("se_reach");
    expect(firstLine).not.toContain("eu_total_reach");
    expect(firstLine).not.toContain("ad_screenshot_path");

    expect(rawCsv).toContain("app_10293847561029384");
    expect(rawCsv).toContain("dev_56473829105647382");
    expect(rawCsv).toContain("google;customer_tip");
    expect(rawCsv).toContain("Klarna;Stripe");

    const parsed = readFindingsCsv(csvPath);
    expect(parsed).toEqual([sampleFakeShop, sampleAppClone]);
  });

  test("escapes formula-like text (=, +, -, @, tab, CR) on write and accepts both with and without ' on read", () => {
    const triggers = [
      '=HYPERLINK("http://evil")',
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
      finding_id: `shop_fake${idx}.se`,
      type: "fake_shop",
      brand_id: "ahlens",
      segment: "dtc",
      brand_name: "Åhléns",
      flag_reason: text.trim() || "note",
      review_url: `https://fake${idx}.se/rea`,
      detected_at: "2026-12-29T15:00:00.000Z",
      verdict: "",
      shop_url: `https://fake${idx}.se/rea`,
      shop_domain: `fake${idx}.se`,
      sources: ["google"],
      registrar: text.trim() || undefined,
    }));

    const csvWithQuotes = serializeFindingsCsv(items);
    expect(csvWithQuotes).toContain("'-70% REA idag!");
    expect(csvWithQuotes).toContain("'@scamhandle");

    const readWithPrefix = parseFindingsCsvContent(csvWithQuotes);
    expect(readWithPrefix).toEqual(items);

    const csvWithoutPrefix = csvWithQuotes
      .replaceAll("'-70% REA idag!", "-70% REA idag!")
      .replaceAll("'@scamhandle", "@scamhandle")
      .replaceAll("'+46 70 123 45 67", "+46 70 123 45 67");
    const readWithoutPrefix = parseFindingsCsvContent(csvWithoutPrefix);
    expect(readWithoutPrefix).toEqual(items);
  });

  test("merge keeps verdict, original detected_at, combines shop sources, isolates same finding_id across two brands, and never drops reviewed rows", () => {
    const existing: InfringementItem[] = [
      // Brand A reviewed shop -> verdict & detected_at kept, sources combined
      {
        ...sampleFakeShop,
        brand_id: "ahlens",
        finding_id: "shop_shared.se",
        shop_domain: "shared.se",
        shop_url: "https://shared.se/a",
        review_url: "https://shared.se/a",
        detected_at: "2026-12-20T09:00:00.000Z",
        verdict: "confirmed",
        sources: ["google"],
      },
      // Brand B SAME finding_id -> independent verdict
      {
        ...sampleFakeShop,
        brand_id: "oob-se",
        brand_name: "ÖoB",
        finding_id: "shop_shared.se",
        shop_domain: "shared.se",
        shop_url: "https://shared.se/b",
        review_url: "https://shared.se/b",
        detected_at: "2026-12-21T09:00:00.000Z",
        verdict: "rejected",
        sources: ["customer_tip"],
      },
      // Reviewed app missing from incoming -> MUST BE KEPT
      {
        ...sampleAppClone,
        brand_id: "lansforsakringar",
        finding_id: "app_se_999",
        app_id: "999",
        verdict: "confirmed",
      },
      // Unreviewed shop missing from incoming -> dropped
      {
        ...sampleFakeShop,
        brand_id: "ahlens",
        finding_id: "shop_gone.se",
        shop_domain: "gone.se",
        shop_url: "https://gone.se",
        review_url: "https://gone.se",
        verdict: "",
      },
    ];

    const incoming: InfringementItem[] = [
      {
        ...sampleFakeShop,
        brand_id: "ahlens",
        finding_id: "shop_shared.se",
        shop_domain: "shared.se",
        shop_url: "https://shared.se/a",
        review_url: "https://shared.se/a",
        detected_at: "2026-12-29T15:00:00.000Z",
        verdict: "",
        sources: ["google", "brand_warning"],
      },
      {
        ...sampleFakeShop,
        brand_id: "oob-se",
        brand_name: "ÖoB",
        finding_id: "shop_shared.se",
        shop_domain: "shared.se",
        shop_url: "https://shared.se/b",
        review_url: "https://shared.se/b",
        detected_at: "2026-12-29T15:00:00.000Z",
        verdict: "",
        sources: ["other"],
      },
    ];

    const merged = mergeFindings(existing, incoming);
    expect(merged).toHaveLength(3);

    const ahlensShop = merged.find(
      (i) => i.brand_id === "ahlens" && i.finding_id === "shop_shared.se",
    )!;
    const oobShop = merged.find(
      (i) => i.brand_id === "oob-se" && i.finding_id === "shop_shared.se",
    )!;
    const keptReviewed = merged.find((i) => i.finding_id === "app_se_999");
    const droppedUnreviewed = merged.find((i) => i.finding_id === "shop_gone.se");

    expect(ahlensShop.verdict).toBe("confirmed");
    expect(ahlensShop.detected_at).toBe("2026-12-20T09:00:00.000Z");
    if (ahlensShop.type === "fake_shop") {
      expect(ahlensShop.sources).toEqual(["google", "brand_warning"]);
    }

    expect(oobShop.verdict).toBe("rejected");
    expect(oobShop.detected_at).toBe("2026-12-21T09:00:00.000Z");
    if (oobShop.type === "fake_shop") {
      expect(oobShop.sources).toEqual(["customer_tip", "other"]);
    }

    expect(keptReviewed?.verdict).toBe("confirmed");
    expect(droppedUnreviewed).toBeUndefined();
  });

  test("stops with spreadsheet row number (ignoring embedded newlines) and finding_id on invalid verdict, never overwriting file", () => {
    const dir = makeTempDir();
    const csvPath = join(dir, "findings.csv");

    // Row 2 has embedded line breaks in flag_reason; Row 3 is sampleAppClone with invalid verdict
    const validCsv = serializeFindingsCsv([
      sampleFakeShop,
      { ...sampleAppClone, verdict: "confirmed" },
    ]);
    const lastConfirmedIdx = validCsv.lastIndexOf(",confirmed,");
    const brokenCsv =
      validCsv.slice(0, lastConfirmedIdx) +
      ",maybe_fake," +
      validCsv.slice(lastConfirmedIdx + ",confirmed,".length);
    writeFileSync(csvPath, brokenCsv, "utf8");

    expect(() => readFindingsCsv(csvPath)).toThrow(
      /Row 3 \(finding_id=app_se_10293847561029384\).*verdict/i,
    );
    expect(() => mergeAndWriteFindingsCsv(csvPath, [sampleFakeShop])).toThrow(
      /Row 3 \(finding_id=app_se_10293847561029384\).*verdict/i,
    );

    expect(readFileSync(csvPath, "utf8")).toBe(brokenCsv);
  });

  test("rejects removed meta_ad rows and reports locked file clearly on rename failure", () => {
    const dir = makeTempDir();
    const csvPath = join(dir, "findings.csv");

    const badTypeCsv = serializeFindingsCsv([sampleFakeShop]).replace(
      ",fake_shop,",
      ",meta_ad,",
    );
    expect(() => parseFindingsCsvContent(badTypeCsv)).toThrow(/invalid type "meta_ad"/i);

    const lockedRename = () => {
      const err = new Error("EBUSY: resource busy or locked") as NodeJS.ErrnoException;
      err.code = "EBUSY";
      throw err;
    };

    expect(() =>
      writeFindingsCsv(csvPath, [sampleFakeShop], { renameFn: lockedRename }),
    ).toThrow(/file is locked/i);

    expect(existsSync(csvPath)).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  });
});
