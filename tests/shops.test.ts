import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { domainToASCII } from "node:url";
import { createLogger } from "../src/shared/logger.ts";
import {
  FakeShopInfringementItemSchema,
  type Brand,
} from "../src/shared/schema.ts";
import {
  SHOPS_CSV_COLUMNS,
  normalizeShopUrl,
  parseShopsCsvContent,
  readShopsCsv,
} from "../src/shops.ts";
import { extractCaseDomain } from "../src/site-rules.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "getem-shops-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const brandAhlens: Brand = {
  brand_id: "ahlens",
  segment: "dtc",
  brand_name: "Åhléns",
  search_terms: ["Åhléns", "Ahlens"],
  official_domains: ["ahlens.se", "åhlens.se"],
  official_fb_page_ids: ["111"],
  app_store_id: undefined,
  official_developer_id: undefined,
  shop_search_done: false,
  known_fake_warning: false,
};

const brandOob: Brand = {
  brand_id: "oob-se",
  segment: "dtc",
  brand_name: "ÖoB",
  search_terms: ["ÖoB"],
  official_domains: ["öob.se"],
  official_fb_page_ids: [],
  app_store_id: undefined,
  official_developer_id: undefined,
  shop_search_done: false,
  known_fake_warning: false,
};

describe("T10a extractCaseDomain", () => {
  test("normalizes subdomains, paths, multi-part TLDs, shared hosts, and IDN/punycode to ASCII case domain", () => {
    expect(extractCaseDomain("https://www.fake.se")).toBe("fake.se");
    expect(extractCaseDomain("https://shop.fake.se/rea")).toBe("fake.se");
    expect(extractCaseDomain("https://fake.se/rea?x=1")).toBe("fake.se");
    expect(extractCaseDomain("https://a.fake.co.uk/sale")).toBe("fake.co.uk");

    // Shared hosts: different subdomains are different cases
    expect(extractCaseDomain("https://a.myshopify.com/products/1")).toBe(
      "a.myshopify.com",
    );
    expect(extractCaseDomain("https://b.myshopify.com")).toBe(
      "b.myshopify.com",
    );
    expect(extractCaseDomain("https://www.a.myshopify.com/cart")).toBe(
      "a.myshopify.com",
    );
    expect(extractCaseDomain("https://store1.wixsite.com/deals")).toBe(
      "store1.wixsite.com",
    );
    expect(extractCaseDomain("https://store2.pages.dev")).toBe(
      "store2.pages.dev",
    );

    // å/ä/ö and punycode resolve to the exact same ASCII case domain
    const idnCase = extractCaseDomain("https://åhléns-rea.se/kampanj");
    const subIdnCase = extractCaseDomain("https://shop.åhléns-rea.se/");
    const punyCase = extractCaseDomain("https://xn--hlns-rea-8za6b.se/outlet");
    expect(idnCase).toBe("xn--hlns-rea-8za6b.se");
    expect(subIdnCase).toBe(idnCase);
    expect(punyCase).toBe(idnCase);
  });

  test("rejects IP addresses, bare public suffixes, bare shared hosts, and invalid URLs", () => {
    for (const bad of [
      "http://127.0.0.1/shop",
      "http://93.184.216.34/shop",
      "http://[::1]/shop",
      "https://co.uk",
      "https://se",
      "https://com",
      "https://myshopify.com",
      "https://wixsite.com",
      "https://github.io",
      "https://blogspot.com",
      "https://localhost/shop",
      "ftp://fake.se/shop",
      "not-a-url",
      "",
    ]) {
      expect(extractCaseDomain(bad)).toBeNull();
    }
  });

  test("Fix 2: gives two distinct cases on myshoplazza, mybigcommerce, myshopline, onshopbase, and bigcartel, and rejects www.<shared host>", () => {
    for (const platform of [
      "myshoplazza.com",
      "mybigcommerce.com",
      "myshopline.com",
      "onshopbase.com",
      "bigcartel.com",
    ]) {
      expect(extractCaseDomain(`https://a.${platform}/sale`)).toBe(`a.${platform}`);
      expect(extractCaseDomain(`https://b.${platform}/sale`)).toBe(`b.${platform}`);
      expect(extractCaseDomain(`https://www.a.${platform}/sale`)).toBe(`a.${platform}`);
      expect(extractCaseDomain(`https://${platform}`)).toBeNull();
      expect(extractCaseDomain(`https://www.${platform}`)).toBeNull();
    }

    // www.<shared host> rejected on other shared hosts and private suffixes too
    expect(extractCaseDomain("https://www.myshopify.com")).toBeNull();
    expect(extractCaseDomain("https://www.square.site")).toBeNull();
    expect(extractCaseDomain("https://www.web.app")).toBeNull();

    // Ordinary domains and .co.uk still work as before
    expect(extractCaseDomain("https://www.fake.se")).toBe("fake.se");
    expect(extractCaseDomain("https://a.fake.co.uk")).toBe("fake.co.uk");
  });
});

describe("T10a shops.csv input and deduplication", () => {
  test("collapses ten URLs on one domain into one finding, keeps first URL, combines sources without duplicates, and creates one finding per brand for shared shops", () => {
    const logger = createLogger({ silent: true });
    const rows = [
      "ahlens,https://www.fake-ahlens.se/rea,google,Found on Google page 1",
      "ahlens,https://shop.fake-ahlens.se/jackor,google,",
      "ahlens,https://fake-ahlens.se/skor,customer_tip,Customer email tip",
      "ahlens,https://m.fake-ahlens.se/kassa,brand_warning,",
      "ahlens,https://outlet.fake-ahlens.se/1,lookalike_domain,",
      "ahlens,https://deal.fake-ahlens.se/2,meta_ad,",
      "ahlens,https://sale.fake-ahlens.se/3,other,",
      "ahlens,https://fake-ahlens.se/4,google,Found on Google page 1",
      "ahlens,https://fake-ahlens.se/5,customer_tip,",
      "ahlens,https://fake-ahlens.se/6,other,",
      // Same fake shop copying a second brand -> separate finding for oob-se
      "oob-se,https://fake-ahlens.se/oob-rea,google,Also copies ÖoB",
      // IDN + punycode collapse into one ASCII case domain
      "ahlens,https://åhléns-kopia.se/a,google,",
      `ahlens,https://${domainToASCII("åhléns-kopia.se")}/b,customer_tip,Punycode match`,
    ];
    const csv = `${SHOPS_CSV_COLUMNS.join(",")}\n${rows.join("\n")}\n`;

    const result = parseShopsCsvContent(csv, [brandAhlens, brandOob], logger, {
      nowFn: () => Date.parse("2026-12-29T10:00:00.000Z"),
    });

    expect(result.skipped).toBe(0);
    expect(result.totalRows).toBe(13);
    expect(result.findings).toHaveLength(3);

    const ahlensShop = result.findings.find(
      (f) => f.brand_id === "ahlens" && f.shop_domain === "fake-ahlens.se",
    )!;
    expect(ahlensShop.finding_id).toBe("shop_fake-ahlens.se");
    expect(ahlensShop.shop_url).toBe("https://www.fake-ahlens.se/rea");
    expect(ahlensShop.review_url).toBe("https://www.fake-ahlens.se/rea");
    expect(ahlensShop.sources).toEqual([
      "google",
      "customer_tip",
      "brand_warning",
      "lookalike_domain",
      "meta_ad",
      "other",
    ]);
    expect(ahlensShop.flag_reason).toBe(
      "Found on Google page 1; Customer email tip",
    );
    expect(ahlensShop.verdict).toBe("");

    const oobShop = result.findings.find(
      (f) => f.brand_id === "oob-se" && f.shop_domain === "fake-ahlens.se",
    )!;
    expect(oobShop.finding_id).toBe("shop_fake-ahlens.se");
    expect(oobShop.brand_name).toBe("ÖoB");
    expect(oobShop.flag_reason).toBe("Also copies ÖoB");

    const expectedPuny = domainToASCII("åhléns-kopia.se");
    const idnShop = result.findings.find(
      (f) => f.brand_id === "ahlens" && f.shop_domain === expectedPuny,
    )!;
    expect(idnShop.finding_id).toBe(`shop_${expectedPuny}`);
    expect(idnShop.shop_url).toBe("https://åhléns-kopia.se/a");
    expect(idnShop.sources).toEqual(["google", "customer_tip"]);
    expect(idnShop.flag_reason).toBe("Punycode match");
  });

  test("skips, logs, and counts invalid rows (unknown brand, bad URL, invalid source, official domain, Meta page, shortener, app store, IP, bare shared host)", () => {
    const logged: string[] = [];
    const logger = createLogger({ silent: true, sink: (l) => logged.push(l) });

    const dir = makeTempDir();
    const shopsPath = join(dir, "shops.csv");
    const rows = [
      // Valid row (blank note -> fallback flag_reason)
      "ahlens,https://fake-outlet.se/rea,google,",
      // Invalid rows:
      "unknown-brand,https://fake1.se,google,unknown brand",
      "ahlens,not-a-url,google,bad url",
      "ahlens,https://fake2.se,tiktok,bad source",
      "ahlens,https://www.ahlens.se/rea,google,official domain",
      "ahlens,https://åhlens.se/kampanj,google,official IDN domain",
      "ahlens,https://www.facebook.com/fakeahlens,meta_ad,meta page",
      "ahlens,https://instagram.com/fakeahlens,other,meta page ig",
      "ahlens,https://bit.ly/3fake,google,shortener",
      "ahlens,https://apps.apple.com/se/app/id123,other,app store",
      "ahlens,https://play.google.com/store/apps/details?id=x,other,play store",
      "ahlens,http://127.0.0.1/shop,google,ip address",
      "ahlens,https://myshopify.com,google,bare shared host",
    ];
    writeFileSync(
      shopsPath,
      `${SHOPS_CSV_COLUMNS.join(",")}\n${rows.join("\n")}\n`,
      "utf8",
    );

    const res = readShopsCsv(shopsPath, [brandAhlens], logger, {
      nowFn: () => Date.parse("2026-12-29T10:00:00.000Z"),
    });

    expect(res.findings).toHaveLength(1);
    expect(res.findings[0]?.finding_id).toBe("shop_fake-outlet.se");
    expect(res.findings[0]?.flag_reason).toBe("source:google");
    expect(res.skipped).toBe(12);
    expect(res.unmatchedSkipped).toBe(1);
    expect(res.skippedByBrand).toEqual({ ahlens: 11 });
    expect(logged.length).toBeGreaterThanOrEqual(12);
  });

  test("Fix 1: accepts scheme-less shop_url by prepending https://, rejects non-http schemes and non-domain text, and splits skippedByBrand vs unmatchedSkipped", () => {
    expect(normalizeShopUrl("fake-b.com")).toBe("https://fake-b.com");
    expect(normalizeShopUrl("fake-b.com/rea?x=1")).toBe("https://fake-b.com/rea?x=1");
    expect(normalizeShopUrl("ftp://fake-b.com")).toBeNull();
    expect(normalizeShopUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeShopUrl("not a domain")).toBeNull();
    expect(normalizeShopUrl("/relative/path")).toBeNull();

    const logger = createLogger({ silent: true });
    const rows = [
      "ahlens,fake-b.com,google,No scheme domain",
      "ahlens,fake-c.com/rea,customer_tip,No scheme with path",
      "ahlens,ftp://fake-ftp.se,google,Bad scheme",
      "ahlens,javascript:alert(1),google,JS scheme",
      "ahlens,notadomain,google,Not a domain",
      "unknown-brand,fake-d.com,google,Unknown brand",
    ];
    const res = parseShopsCsvContent(
      `${SHOPS_CSV_COLUMNS.join(",")}\n${rows.join("\n")}\n`,
      [brandAhlens],
      logger,
      { nowFn: () => Date.parse("2026-12-29T10:00:00.000Z") },
    );

    expect(res.findings.map((f) => [f.finding_id, f.shop_url])).toEqual([
      ["shop_fake-b.com", "https://fake-b.com"],
      ["shop_fake-c.com", "https://fake-c.com/rea"],
    ]);
    expect(res.skipped).toBe(4);
    expect(res.skippedByBrand).toEqual({ ahlens: 3 });
    expect(res.unmatchedSkipped).toBe(1);
  });

  test("accepts a header-only shops.csv and rejects non-ASCII shop_domain in schema", () => {
    const logger = createLogger({ silent: true });
    const res = parseShopsCsvContent(
      `${SHOPS_CSV_COLUMNS.join(",")}\n`,
      [brandAhlens],
      logger,
    );
    expect(res).toEqual({
      findings: [],
      skipped: 0,
      skippedByBrand: {},
      unmatchedSkipped: 0,
      totalRows: 0,
    });

    const invalid = FakeShopInfringementItemSchema.safeParse({
      finding_id: "shop_åhléns.se",
      type: "fake_shop",
      brand_id: "ahlens",
      segment: "dtc",
      brand_name: "Åhléns",
      flag_reason: "test",
      review_url: "https://åhléns.se",
      detected_at: "2026-12-29T10:00:00.000Z",
      verdict: "",
      shop_url: "https://åhléns.se",
      shop_domain: "åhléns.se",
      sources: ["google"],
    });
    expect(invalid.success).toBe(false);
  });
});
