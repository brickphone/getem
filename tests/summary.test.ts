import { describe, expect, test } from "bun:test";
import type { Brand, InfringementItem } from "../src/shared/schema.ts";
import {
  SUMMARY_CSV_COLUMNS,
  serializeSummaryCsv,
  summarizeScan,
} from "../src/summary.ts";

const dtcA: Brand = {
  brand_id: "ahlens",
  segment: "dtc",
  brand_name: "Åhléns",
  search_terms: ["Åhléns"],
  official_domains: ["ahlens.se"],
  official_fb_page_ids: [],
  app_store_id: undefined,
  official_developer_id: undefined,
  shop_search_done: true,
  known_fake_warning: false,
};

const dtcB: Brand = {
  brand_id: "oob-se",
  segment: "dtc",
  brand_name: "ÖoB",
  search_terms: ["ÖoB"],
  official_domains: ["öob.se"],
  official_fb_page_ids: [],
  app_store_id: undefined,
  official_developer_id: undefined,
  shop_search_done: true,
  known_fake_warning: false,
};

const dtcWarning: Brand = {
  brand_id: "known-warn-dtc",
  segment: "dtc",
  brand_name: "Warn Brand",
  search_terms: ["Warn"],
  official_domains: ["warn.se"],
  official_fb_page_ids: [],
  app_store_id: undefined,
  official_developer_id: undefined,
  shop_search_done: true,
  known_fake_warning: true,
};

const dtcIncomplete: Brand = {
  brand_id: "kappahl",
  segment: "dtc",
  brand_name: "KappAhl",
  search_terms: ["KappAhl"],
  official_domains: ["kappahl.com"],
  official_fb_page_ids: [],
  app_store_id: undefined,
  official_developer_id: undefined,
  shop_search_done: false,
  known_fake_warning: false,
};

const appA: Brand = {
  brand_id: "spotify",
  segment: "app",
  brand_name: "Spotify",
  search_terms: ["Spotify"],
  official_domains: ["spotify.com"],
  official_fb_page_ids: [],
  app_store_id: "324684580",
  official_developer_id: "324684583",
  shop_search_done: true,
  known_fake_warning: false,
};

const appB: Brand = {
  brand_id: "klarna",
  segment: "app",
  brand_name: "Klarna",
  search_terms: ["Klarna"],
  official_domains: ["klarna.com"],
  official_fb_page_ids: [],
  app_store_id: "1115120118",
  official_developer_id: "521258124",
  shop_search_done: true,
  known_fake_warning: false,
};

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

describe("T10d pure shop-first scan summary", () => {
  test("counts one shop copying two brands as one unique shop and two affected brands, excludes known_fake_warning and incomplete brands, and keeps App Store clones outside the main number", () => {
    const findings: InfringementItem[] = [
      // One shared fake shop copying both dtcA and dtcB -> 1 unique domain, 2 affected brands
      makeShop({
        brand_id: "ahlens",
        brand_name: "Åhléns",
        shop_domain: "shared-scam.se",
        verdict: "confirmed",
      }),
      makeShop({
        brand_id: "oob-se",
        brand_name: "ÖoB",
        shop_domain: "shared-scam.se",
        verdict: "confirmed",
      }),
      // Rejected shop on dtcB does not count
      makeShop({
        brand_id: "oob-se",
        brand_name: "ÖoB",
        shop_domain: "rejected-shop.se",
        verdict: "rejected",
      }),
      // Confirmed shop on known_fake_warning brand -> unique domain counts, brand excluded from main share
      makeShop({
        brand_id: "known-warn-dtc",
        brand_name: "Warn Brand",
        shop_domain: "warn-scam.se",
        verdict: "confirmed",
      }),
      // Confirmed shop on incomplete brand -> counted in uncounted_incomplete_with_confirmed_shop, not main share
      makeShop({
        brand_id: "kappahl",
        brand_name: "KappAhl",
        shop_domain: "incomplete-scam.se",
        verdict: "confirmed",
      }),
      // App brand with confirmed App Store clone ONLY (no confirmed fake_shop) -> 0 affected brands in main number!
      makeApp({
        brand_id: "spotify",
        brand_name: "Spotify",
        app_id: "7001",
        verdict: "confirmed",
      }),
    ];

    const summary = summarizeScan(
      [dtcA, dtcB, dtcWarning, dtcIncomplete, appA, appB],
      findings,
      {
        ahlens: { status: "complete", reason: "" },
        "oob-se": { status: "complete", reason: "" },
        "known-warn-dtc": { status: "complete", reason: "" },
        kappahl: { status: "incomplete", reason: "shop_search_not_done" },
        spotify: { status: "complete", reason: "" },
        klarna: { status: "complete", reason: "itunes_failed" },
      },
    );

    expect(summary.provisional).toBe(false);
    expect(summary.provisional_unreviewed_count).toBe(0);

    // Main numbers: eligible complete DTC = 2 (dtcA, dtcB), both affected -> 2/2 (100.0%)
    expect(summary.deciding.dtc_confirmed_shop).toEqual({
      numerator: 2,
      denominator: 2,
      share: 1,
      display: "2/2 (100.0%)",
    });
    // Eligible complete App = 2 (spotify, klarna), 0 have confirmed fake_shop (clone does not count!) -> 0/2 (0.0%)
    expect(summary.deciding.app_confirmed_shop).toEqual({
      numerator: 0,
      denominator: 2,
      share: 0,
      display: "0/2 (0.0%)",
    });

    // Unique confirmed shop domains: shared-scam.se, warn-scam.se, incomplete-scam.se -> 3
    expect(summary.unique_confirmed_shop_domains).toBe(3);
    expect(summary.excluded_known_fake_warning_brands).toBe(1);
    expect(summary.uncounted_incomplete_with_confirmed_shop).toBe(1);

    // App Store detail line (klarna failed iTunes -> denominator is 1, failures = 1)
    expect(summary.app_store).toEqual({
      confirmed_clone: {
        numerator: 1,
        denominator: 1,
        share: 1,
        display: "1/1 (100.0%)",
      },
      unreviewed_findings: 0,
      failed_searches: 1,
    });

    // Summary CSV has shop columns and zero ad/reach columns
    const csv = serializeSummaryCsv(summary.brands);
    const header = csv.split("\n")[0];
    expect(header).toBe(SUMMARY_CSV_COLUMNS.join(","));
    expect(header).not.toContain("reach");
    expect(header).not.toContain("confirmed_ads");
    expect(csv).toContain("ahlens,dtc,Åhléns,complete,,no,1,0,1,0,0,0,0\n");
    expect(csv).toContain("known-warn-dtc,dtc,Warn Brand,complete,,yes,1,0,1,0,0,0,0\n");
  });

  test("marks summary PROVISIONAL when any fake_shop is unreviewed, but NOT for unreviewed app_store findings", () => {
    const withUnreviewedShop = summarizeScan(
      [dtcA],
      [makeShop({ verdict: "" })],
      { ahlens: { status: "complete", reason: "" } },
    );
    expect(withUnreviewedShop.provisional).toBe(true);
    expect(withUnreviewedShop.provisional_unreviewed_count).toBe(1);

    const withUnreviewedAppOnly = summarizeScan(
      [appA],
      [makeApp({ verdict: "" })],
      { spotify: { status: "complete", reason: "" } },
    );
    expect(withUnreviewedAppOnly.provisional).toBe(false);
    expect(withUnreviewedAppOnly.app_store.unreviewed_findings).toBe(1);
  });

  test('brand with no explicit status is incomplete ("not_scanned") and returns "no data" (never 0%) when no eligible complete brands exist', () => {
    const summary = summarizeScan(
      [dtcIncomplete, dtcWarning],
      [],
      { "known-warn-dtc": { status: "complete", reason: "" } },
    );

    const kappahlRow = summary.brands.find((b) => b.brand_id === "kappahl")!;
    expect(kappahlRow.status).toBe("incomplete");
    expect(kappahlRow.incomplete_reason).toBe("not_scanned");

    expect(summary.deciding.dtc_confirmed_shop).toEqual({
      numerator: 0,
      denominator: 0,
      share: null,
      display: "no data",
    });
    expect(summary.deciding.app_confirmed_shop).toEqual({
      numerator: 0,
      denominator: 0,
      share: null,
      display: "no data",
    });
    expect(summary.app_store.confirmed_clone).toEqual({
      numerator: 0,
      denominator: 0,
      share: null,
      display: "no data",
    });
  });
});
