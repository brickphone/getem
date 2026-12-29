import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseBrandsCsvContent, readBrandsCsv } from "../src/shared/brands.ts";
import { createLogger, redactSecrets } from "../src/shared/logger.ts";
import {
  BRANDS_CSV_COLUMNS,
  BrandReportSchema,
  InfringementItemSchema,
  type InfringementItem,
} from "../src/shared/schema.ts";

describe("brands.csv reader", () => {
  test("parses exact fixture, preserves å/ä/ö, page IDs, segment, and shop flags, does not warn on empty official_fb_page_ids, warns on missing dev ID, skips duplicates and malformed rows", () => {
    const logged: string[] = [];
    const logger = createLogger({
      silent: true,
      sink: (line) => logged.push(line),
    });

    const fixturePath = resolve(import.meta.dir, "fixtures/brands-sample.csv");
    const result = readBrandsCsv(fixturePath, logger);

    expect(result.totalRows).toBe(10);
    expect(result.brands).toHaveLength(4);
    expect(result.skipped).toBe(6);

    // 1. DTC brand with Swedish å/ä/ö and multiple semicolon-separated page IDs
    expect(result.brands[0]).toEqual({
      brand_id: "ahlens",
      segment: "dtc",
      brand_name: "Åhléns",
      search_terms: ["Åhléns", "Ahlens"],
      official_domains: ["ahlens.se", "åhlens.se"],
      official_fb_page_ids: ["111222333", "444555666"],
      app_store_id: undefined,
      official_developer_id: undefined,
      shop_search_done: true,
      known_fake_warning: false,
    });

    // 2. App brand with digits-only string IDs preserved
    expect(result.brands[1]).toEqual({
      brand_id: "lansforsakringar",
      segment: "app",
      brand_name: "Länsförsäkringar",
      search_terms: ["Länsförsäkringar", "LF"],
      official_domains: ["lansforsakringar.se", "länsförsäkringar.se"],
      official_fb_page_ids: ["999888777"],
      app_store_id: "423625202",
      official_developer_id: "423625205",
      shop_search_done: true,
      known_fake_warning: true,
    });

    // 3. DTC brand with empty official_fb_page_ids is kept WITHOUT warning; blank known_fake_warning = false
    expect(result.brands[2]).toEqual({
      brand_id: "oob-se",
      segment: "dtc",
      brand_name: "ÖoB, Sverige",
      search_terms: ["ÖoB", "Överskottsbolaget"],
      official_domains: ["öob.se"],
      official_fb_page_ids: [],
      app_store_id: undefined,
      official_developer_id: undefined,
      shop_search_done: false,
      known_fake_warning: false,
    });

    // 4. App brand with no official_developer_id is kept with warning; blank shop flags = false
    expect(result.brands[3]).toEqual({
      brand_id: "app-no-dev",
      segment: "app",
      brand_name: "Körkort App",
      search_terms: ["Körkort", "Körkortsteori"],
      official_domains: ["korkort.se"],
      official_fb_page_ids: ["555444333"],
      app_store_id: "123456789",
      official_developer_id: undefined,
      shop_search_done: false,
      known_fake_warning: false,
    });

    // Empty official_fb_page_ids must NOT produce a warning
    expect(
      logged.some((l) => l.includes("empty official_fb_page_ids")),
    ).toBe(false);
    // Warning for missing official_developer_id still emitted
    expect(
      logged.some(
        (l) =>
          l.includes("no official_developer_id") && l.includes("app-no-dev"),
      ),
    ).toBe(true);

    // Duplicate brand_id skipped and logged
    expect(
      logged.some(
        (l) => l.includes("duplicate brand_id") && l.includes("ahlens"),
      ),
    ).toBe(true);

    // Malformed rows skipped and logged
    expect(logged.some((l) => l.includes("bad-segment"))).toBe(true);
    expect(logged.some((l) => l.includes("ID must contain digits only"))).toBe(
      true,
    );
    expect(
      logged.some((l) => l.includes("At least one search_term is required")),
    ).toBe(true);
    expect(logged.some((l) => l.includes("wrong column count"))).toBe(true);
    expect(logged.some((l) => l.includes("Unclosed quoted field"))).toBe(true);
  });

  test("stops with a clear error on unknown column header", () => {
    const logger = createLogger({ silent: true });
    const badHeader = [...BRANDS_CSV_COLUMNS, "extra_col"].join(",");
    const csv = `${badHeader}\nspotify,app,Spotify,Spotify,spotify.com,123,324684580,324684583,oops\n`;

    expect(() => parseBrandsCsvContent(csv, logger, "unknown.csv")).toThrow(
      /unknown column\(s\): extra_col/i,
    );
  });

  test("stops with a clear error on missing column header", () => {
    const logger = createLogger({ silent: true });
    const missingHeader = BRANDS_CSV_COLUMNS.filter(
      (c) => c !== "official_developer_id",
    ).join(",");
    const csv = `${missingHeader}\nspotify,app,Spotify,Spotify,spotify.com,123,324684580\n`;

    expect(() => parseBrandsCsvContent(csv, logger, "missing.csv")).toThrow(
      /missing column\(s\): official_developer_id/i,
    );
  });

  test("handles UTF-8 BOM and CRLF line endings with å/ä/ö", () => {
    const logged: string[] = [];
    const logger = createLogger({
      silent: true,
      sink: (line) => logged.push(line),
    });

    const header = BRANDS_CSV_COLUMNS.join(",");
    const csv = `\uFEFF${header}\r\nforening,dtc,Föreningen ÅÄÖ,ÅÄÖ,förening.se,12345,,,yes,\r\n`;
    const result = parseBrandsCsvContent(csv, logger, "bom.csv");

    expect(result.skipped).toBe(0);
    expect(result.brands).toHaveLength(1);
    expect(result.brands[0]?.brand_name).toBe("Föreningen ÅÄÖ");
    expect(result.brands[0]?.official_domains).toEqual(["förening.se"]);
    expect(result.brands[0]?.official_fb_page_ids).toEqual(["12345"]);
    expect(result.brands[0]?.shop_search_done).toBe(true);
    expect(result.brands[0]?.known_fake_warning).toBe(false);
    expect(logged).toHaveLength(0);
  });

  test("skips and logs rows with invalid brand_id slugs or invalid yes/no flags", () => {
    const logged: string[] = [];
    const logger = createLogger({
      silent: true,
      sink: (line) => logged.push(line),
    });

    const header = BRANDS_CSV_COLUMNS.join(",");
    const csv = [
      header,
      "valid-slug-1,app,Valid Brand,Valid,valid.se,123,100,200,yes,no",
      "UpperCase,app,Bad Upper,Bad,bad.se,123,100,200,,",
      "double--hyphen,dtc,Bad Double,Bad,bad.se,123,,,,",
      "has_underscore,dtc,Bad Underscore,Bad,bad.se,123,,,,",
      "-leading-hyphen,dtc,Bad Leading,Bad,bad.se,123,,,,",
      "trailing-hyphen-,dtc,Bad Trailing,Bad,bad.se,123,,,,",
      "../escape,dtc,Bad Path,Bad,bad.se,123,,,,",
      "bad-flag,dtc,Bad Flag,Bad,bad.se,,,,maybe,no",
    ].join("\n");

    const result = parseBrandsCsvContent(csv, logger, "invalid-slugs.csv");

    expect(result.totalRows).toBe(8);
    expect(result.brands).toHaveLength(1);
    expect(result.brands[0]?.brand_id).toBe("valid-slug-1");
    expect(result.skipped).toBe(7);
    expect(logged).toHaveLength(7);
    expect(logged.slice(0, 6).every((l) => l.includes("brand_id must be a lowercase slug"))).toBe(true);
    expect(logged[6]).toContain("shop_search_done");
  });
});

describe("redacting logger", () => {
  test("redacts fake tokens in Error messages, URL-encoded access_token%3D and encoded render_ad URLs even when not in .env", () => {
    const prevEnv = process.env.META_ACCESS_TOKEN;
    delete process.env.META_ACCESS_TOKEN;

    const fakeNotInEnvToken = "unconfiguredSecretTok98765";
    const fakeDoubleEncodedToken = "doubleEncSecret43210";
    const fakeMetaToken = "EAAFakeTokenSecret1234567890abcdef";
    const rawSnapshotUrl =
      "https://www.facebook.com/ads/archive/render_ad/?id=987654321&access_token=rawSnapSecret111";
    const encodedSnapshotUrl = encodeURIComponent(
      "https://www.facebook.com/ads/archive/render_ad/?id=987654321&access_token=encSnapSecret222",
    );
    const encodedApiUrl = `https://proxy.example/fetch?target=https%3A%2F%2Fgraph.facebook.com%2Fv27.0%2Fads_archive%3Faccess_token%3D${fakeNotInEnvToken}%26limit%3D25`;
    const doubleEncodedApiUrl = `https://proxy.example/fetch?target=https%253A%252F%252Fgraph.facebook.com%252Fv27.0%252Fads_archive%253Faccess_token%253D${fakeDoubleEncodedToken}%2526limit%253D25`;

    const tempDir = mkdtempSync(join(tmpdir(), "getem-logger-test-"));
    const logFile = join(tempDir, "test.log");
    const sinkLines: string[] = [];

    try {
      const logger = createLogger({
        silent: true,
        logFile,
        sink: (line) => sinkLines.push(line),
      });

      const err = new Error(
        `API failed: token=${fakeMetaToken} raw=${rawSnapshotUrl} encSnap=${encodedSnapshotUrl} encTok=${encodedApiUrl} dblEnc=${doubleEncodedApiUrl}`,
      );
      logger.error("Request failed", { err });

      const fileContents = readFileSync(logFile, "utf8");
      const combined = `${sinkLines.join("\n")}\n${fileContents}`;

      // None of the tokens or render_ad URLs may ever be written
      expect(combined).not.toContain(fakeMetaToken);
      expect(combined).not.toContain(fakeNotInEnvToken);
      expect(combined).not.toContain(fakeDoubleEncodedToken);
      expect(combined).not.toContain("rawSnapSecret111");
      expect(combined).not.toContain("encSnapSecret222");
      expect(combined).not.toContain("render_ad");

      // Redaction markers should be present and trailing query params preserved
      expect(combined).toContain("[REDACTED_META_SNAPSHOT_URL]");
      expect(combined).toContain("[REDACTED_META_TOKEN]");
      expect(combined).toContain("access_token%3D[REDACTED]%26limit%3D25");
      expect(combined).toContain(
        "access_token%253D[REDACTED]%2526limit%253D25",
      );
    } finally {
      if (prevEnv === undefined) {
        delete process.env.META_ACCESS_TOKEN;
      } else {
        process.env.META_ACCESS_TOKEN = prevEnv;
      }
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("redacts META_ACCESS_TOKEN env var and URL-encoded variants", () => {
    const prevEnv = process.env.META_ACCESS_TOKEN;
    const rawSecret = "tok+with/special=chars999";
    process.env.META_ACCESS_TOKEN = rawSecret;

    try {
      const encoded = encodeURIComponent(rawSecret);
      const output = redactSecrets(
        `raw=${rawSecret} url=https://example.test/?k=${encoded}`,
      );
      expect(output).not.toContain(rawSecret);
      expect(output).not.toContain(encoded);
      expect(output).toContain("[REDACTED]");
    } finally {
      if (prevEnv === undefined) {
        delete process.env.META_ACCESS_TOKEN;
      } else {
        process.env.META_ACCESS_TOKEN = prevEnv;
      }
    }
  });
});

describe("InfringementItem & BrandReport schemas", () => {
  const baseFakeShop: InfringementItem = {
    finding_id: "shop_fake-ahlens.se",
    type: "fake_shop",
    brand_id: "ahlens",
    segment: "dtc",
    brand_name: "Åhléns",
    flag_reason: "Found on Google for Åhléns rea",
    review_url: "https://fake-ahlens.se/deal",
    detected_at: "2026-12-29T14:00:00.000Z",
    verdict: "confirmed",
    shop_url: "https://fake-ahlens.se/deal",
    shop_domain: "fake-ahlens.se",
    sources: ["google"],
    rdap_status: "rdap_unsupported",
    nameservers: ["ns1.example.se", "ns2.example.se"],
  };

  test("parses fake_shop and app_store items with exact fields; verdict and segment survive parsing", () => {
    const parsedShop = InfringementItemSchema.parse(baseFakeShop);
    expect(parsedShop.type).toBe("fake_shop");
    if (parsedShop.type === "fake_shop") {
      expect(parsedShop.shop_domain).toBe("fake-ahlens.se");
      expect(parsedShop.segment).toBe("dtc");
      expect(parsedShop.verdict).toBe("confirmed");
      expect(parsedShop.sources).toEqual(["google"]);
      expect(parsedShop.registrar).toBeUndefined();
      expect(parsedShop.domain_age_days).toBeUndefined();
    }

    const parsedRejected = InfringementItemSchema.parse({
      ...baseFakeShop,
      verdict: "rejected",
    });
    expect(parsedRejected.verdict).toBe("rejected");

    const parsedBlank = InfringementItemSchema.parse({
      ...baseFakeShop,
      verdict: "",
    });
    expect(parsedBlank.verdict).toBe("");

    const parsedApp = InfringementItemSchema.parse({
      finding_id: "app_se_987654321",
      type: "app_store",
      brand_id: "lansforsakringar",
      segment: "app",
      brand_name: "Länsförsäkringar",
      flag_reason: "Developer ID mismatch",
      review_url: "https://apps.apple.com/se/app/id987654321",
      detected_at: "2026-12-21T14:00:00.000Z",
      verdict: "confirmed",
      storefront: "se",
      app_id: "987654321",
      app_name: "Länsförsäkringar Clone",
      developer_id: "11223344",
      developer_name: "Suspicious Dev AB",
      rank: 2,
    });
    expect(parsedApp.type).toBe("app_store");
    expect(parsedApp.segment).toBe("app");
    expect(parsedApp.verdict).toBe("confirmed");
  });

  test("rejects removed meta_ad type, website type, extra fields, and Meta snapshot URLs", () => {
    const metaAdItem = InfringementItemSchema.safeParse({
      finding_id: "ad_1234567890",
      type: "meta_ad",
      brand_id: "ahlens",
      segment: "dtc",
      brand_name: "Åhléns",
      flag_reason: "old ad",
      review_url: "https://www.facebook.com/ads/library/?id=1234567890",
      detected_at: "2026-12-21T14:00:00.000Z",
      verdict: "",
      ad_id: "1234567890",
      page_id: "9988776655",
      severity: "high",
    });
    expect(metaAdItem.success).toBe(false);

    const websiteItem = InfringementItemSchema.safeParse({
      ...baseFakeShop,
      type: "website",
    });
    expect(websiteItem.success).toBe(false);

    const extraFieldItem = InfringementItemSchema.safeParse({
      ...baseFakeShop,
      invented_field: "nope",
    });
    expect(extraFieldItem.success).toBe(false);

    const snapshotUrlItem = InfringementItemSchema.safeParse({
      ...baseFakeShop,
      review_url:
        "https://www.facebook.com/ads/archive/render_ad/?id=1234567890&access_token=abc123",
    });
    expect(snapshotUrlItem.success).toBe(false);

    const tokenInShopUrl = InfringementItemSchema.safeParse({
      ...baseFakeShop,
      shop_url: "https://fake-ahlens.se/?access_token=secret123",
    });
    expect(tokenInShopUrl.success).toBe(false);
  });

  test("BrandReport passes with confirmed findings and valid report_id", () => {
    const report = BrandReportSchema.parse({
      report_id: "ahlens-AbCdEfGhIjKlMnOp",
      brand_id: "ahlens",
      brand_name: "Åhléns",
      segment: "dtc",
      generated_at: "2026-12-21T14:30:00.000Z",
      findings: [baseFakeShop],
    });

    expect(report.report_id).toBe("ahlens-AbCdEfGhIjKlMnOp");
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]?.verdict).toBe("confirmed");
  });

  test("BrandReport fails on rejected verdict, blank verdict, empty findings, or mismatched brand_id", () => {
    const withRejected = BrandReportSchema.safeParse({
      report_id: "ahlens-AbCdEfGhIjKlMnOp",
      brand_id: "ahlens",
      brand_name: "Åhléns",
      segment: "dtc",
      generated_at: "2026-12-21T14:30:00.000Z",
      findings: [{ ...baseFakeShop, verdict: "rejected" }],
    });
    expect(withRejected.success).toBe(false);

    const withBlank = BrandReportSchema.safeParse({
      report_id: "ahlens-AbCdEfGhIjKlMnOp",
      brand_id: "ahlens",
      brand_name: "Åhléns",
      segment: "dtc",
      generated_at: "2026-12-21T14:30:00.000Z",
      findings: [{ ...baseFakeShop, verdict: "" }],
    });
    expect(withBlank.success).toBe(false);

    const withEmptyFindings = BrandReportSchema.safeParse({
      report_id: "ahlens-AbCdEfGhIjKlMnOp",
      brand_id: "ahlens",
      brand_name: "Åhléns",
      segment: "dtc",
      generated_at: "2026-12-21T14:30:00.000Z",
      findings: [],
    });
    expect(withEmptyFindings.success).toBe(false);

    const withWrongBrand = BrandReportSchema.safeParse({
      report_id: "ahlens-AbCdEfGhIjKlMnOp",
      brand_id: "ahlens",
      brand_name: "Åhléns",
      segment: "dtc",
      generated_at: "2026-12-21T14:30:00.000Z",
      findings: [{ ...baseFakeShop, brand_id: "other-brand" }],
    });
    expect(withWrongBrand.success).toBe(false);
  });

  test("BrandReport fails on short or malformed report_id", () => {
    const shortSuffix = BrandReportSchema.safeParse({
      report_id: "ahlens-123456789012345",
      brand_id: "ahlens",
      brand_name: "Åhléns",
      segment: "dtc",
      generated_at: "2026-12-21T14:30:00.000Z",
      findings: [baseFakeShop],
    });
    expect(shortSuffix.success).toBe(false);

    const multiHyphenShort = BrandReportSchema.safeParse({
      report_id: "oob-se-short12345",
      brand_id: "oob-se",
      brand_name: "ÖoB",
      segment: "dtc",
      generated_at: "2026-12-21T14:30:00.000Z",
      findings: [{ ...baseFakeShop, brand_id: "oob-se" }],
    });
    expect(multiHyphenShort.success).toBe(false);

    const nonUrlSafe = BrandReportSchema.safeParse({
      report_id: "ahlens-123456789012345!",
      brand_id: "ahlens",
      brand_name: "Åhléns",
      segment: "dtc",
      generated_at: "2026-12-21T14:30:00.000Z",
      findings: [baseFakeShop],
    });
    expect(nonUrlSafe.success).toBe(false);
  });
});
