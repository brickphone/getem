import { describe, expect, test } from "bun:test";
import type { Brand, InfringementItem } from "../src/shared/schema.ts";
import { serializeSummaryCsv, summarizeScan } from "../src/summary.ts";

const dtcA: Brand = {
  brand_id: "ahlens",
  segment: "dtc",
  brand_name: "Åhléns",
  search_terms: ["Åhléns"],
  official_domains: ["ahlens.se"],
  official_fb_page_ids: ["111"],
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
  official_fb_page_ids: ["222"],
  app_store_id: undefined,
  official_developer_id: undefined,
  shop_search_done: true,
  known_fake_warning: false,
};

const dtcIncomplete: Brand = {
  brand_id: "kappahl",
  segment: "dtc",
  brand_name: "KappAhl",
  search_terms: ["KappAhl"],
  official_domains: ["kappahl.com"],
  official_fb_page_ids: ["333"],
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
  official_fb_page_ids: ["444"],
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
  official_fb_page_ids: ["555"],
  app_store_id: "1115120118",
  official_developer_id: "521258124",
  shop_search_done: true,
  known_fake_warning: false,
};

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

describe("T7a pure scan summary", () => {
  test("distinguishes blank reach vs 0 reach, sums confirmed ads only, and computes deciding shares over complete brands", () => {
    const findings: InfringementItem[] = [
      // dtcA: 1 confirmed ad with se_reach = 500, 1 confirmed ad with blank se_reach, 1 rejected ad with huge reach (must not be summed!), 1 unreviewed low ad
      makeAd({ brand_id: "ahlens", ad_id: "1", severity: "high", verdict: "confirmed", se_reach: 500, eu_total_reach: 1200 }),
      makeAd({ brand_id: "ahlens", ad_id: "2", severity: "medium", verdict: "confirmed", se_reach: undefined, eu_total_reach: 300 }),
      makeAd({ brand_id: "ahlens", ad_id: "3", severity: "high", verdict: "rejected", se_reach: 99999, eu_total_reach: 99999 }),
      makeAd({ brand_id: "ahlens", ad_id: "4", severity: "low", verdict: "", se_reach: 1000 }),

      // dtcB: 1 confirmed ad with explicit se_reach = 0 (NOT with_reach, NOT unknown, sum = 0!)
      makeAd({ brand_id: "oob-se", brand_name: "ÖoB", ad_id: "5", severity: "high", verdict: "confirmed", se_reach: 0, eu_total_reach: undefined }),

      // dtcIncomplete: confirmed ad with reach, but brand is incomplete -> excluded from deciding denominator & numerator!
      makeAd({ brand_id: "kappahl", brand_name: "KappAhl", ad_id: "6", severity: "high", verdict: "confirmed", se_reach: 800, eu_total_reach: 800 }),

      // appA (Spotify): confirmed ad with eu_total_reach = 2000 (se_reach blank -> still counts as with_reach for app!) + confirmed app clone
      makeAd({ brand_id: "spotify", segment: "app", brand_name: "Spotify", ad_id: "7", severity: "high", verdict: "confirmed", se_reach: undefined, eu_total_reach: 2000 }),
      makeApp({ brand_id: "spotify", app_id: "7001", verdict: "confirmed" }),

      // appB (Klarna): confirmed ad with blank eu_total_reach -> reach unknown (sum blank!), rejected app clone
      makeAd({ brand_id: "klarna", segment: "app", brand_name: "Klarna", ad_id: "8", severity: "medium", verdict: "confirmed", se_reach: undefined, eu_total_reach: undefined }),
      makeApp({ brand_id: "klarna", brand_name: "Klarna", app_id: "7002", verdict: "rejected" }),
    ];

    const summary = summarizeScan(
      [dtcA, dtcB, dtcIncomplete, appA, appB],
      findings,
      {
        ahlens: { status: "complete" },
        "oob-se": { status: "complete" },
        kappahl: { status: "incomplete", reason: "meta_rate_limited" },
        spotify: { status: "complete" },
        klarna: { status: "complete" },
      },
    );

    // Only a Low finding is unreviewed -> NOT provisional!
    expect(summary.provisional).toBe(false);
    expect(summary.provisional_unreviewed_count).toBe(0);
    expect(summary.reach_note.toLowerCase()).not.toContain("unique people");

    // Incomplete brands listed separately
    expect(summary.incomplete_brands).toEqual([
      {
        brand_id: "kappahl",
        segment: "dtc",
        brand_name: "KappAhl",
        incomplete_reason: "meta_rate_limited",
      },
    ]);

    // dtcA checks
    const rowAhlens = summary.brands.find((b) => b.brand_id === "ahlens")!;
    expect(rowAhlens).toEqual({
      brand_id: "ahlens",
      segment: "dtc",
      brand_name: "Åhléns",
      status: "complete",
      incomplete_reason: "",
      high: 2,
      medium: 1,
      low: 1,
      app_flags: 0,
      unreviewed: 1,
      confirmed_ads: 2,
      confirmed_ads_with_reach: 1,
      confirmed_ads_reach_unknown: 1,
      confirmed_apps: 0,
      se_reach_sum: 500,
      eu_total_reach_sum: 1500,
    });

    // dtcB: explicit 0 reach vs blank reach
    const rowOob = summary.brands.find((b) => b.brand_id === "oob-se")!;
    expect(rowOob.confirmed_ads).toBe(1);
    expect(rowOob.confirmed_ads_with_reach).toBe(0);
    expect(rowOob.confirmed_ads_reach_unknown).toBe(0);
    expect(rowOob.se_reach_sum).toBe(0);
    expect(rowOob.eu_total_reach_sum).toBeUndefined();

    // appB: blank eu_total_reach -> unknown = 1, sum = undefined (blank, NOT 0!)
    const rowKlarna = summary.brands.find((b) => b.brand_id === "klarna")!;
    expect(rowKlarna.confirmed_ads).toBe(1);
    expect(rowKlarna.confirmed_ads_with_reach).toBe(0);
    expect(rowKlarna.confirmed_ads_reach_unknown).toBe(1);
    expect(rowKlarna.se_reach_sum).toBeUndefined();
    expect(rowKlarna.eu_total_reach_sum).toBeUndefined();

    // Deciding numbers (complete brands only: 2 dtc, 2 app)
    expect(summary.deciding.dtc_confirmed_ad_with_reach).toEqual({
      numerator: 1,
      denominator: 2,
      share: 0.5,
      display: "1/2 (50.0%)",
    });
    expect(summary.deciding.app_confirmed_ad_with_reach).toEqual({
      numerator: 1,
      denominator: 2,
      share: 0.5,
      display: "1/2 (50.0%)",
    });
    expect(summary.deciding.app_confirmed_clone).toEqual({
      numerator: 1,
      denominator: 2,
      share: 0.5,
      display: "1/2 (50.0%)",
    });

    // Summary CSV renders explicit 0 as "0" and unknown as ""
    const csv = serializeSummaryCsv(summary.brands);
    expect(csv).toContain("oob-se,dtc,ÖoB,complete,,1,0,0,0,0,1,0,0,0,0,\n");
    expect(csv).toContain("klarna,app,Klarna,complete,,0,1,0,1,0,1,0,1,0,,\n");
  });

  test("marks summary provisional if any High, Medium, or app finding is unreviewed", () => {
    const withUnreviewedMedium = summarizeScan(
      [dtcA],
      [makeAd({ severity: "medium", verdict: "" })],
      { ahlens: { status: "complete" } },
    );
    expect(withUnreviewedMedium.provisional).toBe(true);
    expect(withUnreviewedMedium.provisional_unreviewed_count).toBe(1);

    const withUnreviewedApp = summarizeScan(
      [appA],
      [makeApp({ verdict: "" })],
      { spotify: { status: "complete" } },
    );
    expect(withUnreviewedApp.provisional).toBe(true);
    expect(withUnreviewedApp.provisional_unreviewed_count).toBe(1);

    const withOnlyUnreviewedLow = summarizeScan(
      [dtcA],
      [makeAd({ severity: "low", verdict: "" })],
      { ahlens: { status: "complete" } },
    );
    expect(withOnlyUnreviewedLow.provisional).toBe(false);
  });

  test('brand with no explicit status is incomplete with reason "not_scanned" and never counts as complete', () => {
    const summary = summarizeScan(
      [dtcA, dtcB],
      [makeAd({ brand_id: "ahlens", verdict: "confirmed", se_reach: 500 })],
      { ahlens: { status: "complete" } }, // oob-se omitted -> not_scanned
    );

    const rowOob = summary.brands.find((b) => b.brand_id === "oob-se")!;
    expect(rowOob.status).toBe("incomplete");
    expect(rowOob.incomplete_reason).toBe("not_scanned");
    expect(summary.incomplete_brands).toEqual([
      {
        brand_id: "oob-se",
        segment: "dtc",
        brand_name: "ÖoB",
        incomplete_reason: "not_scanned",
      },
    ]);
    // Denominator is 1 (only ahlens is complete), NOT 2!
    expect(summary.deciding.dtc_confirmed_ad_with_reach).toEqual({
      numerator: 1,
      denominator: 1,
      share: 1,
      display: "1/1 (100.0%)",
    });
  });

  test('returns "no data" (never 0%) when there are no complete brands in a segment', () => {
    const summary = summarizeScan(
      [dtcIncomplete],
      [],
      { kappahl: { status: "incomplete", reason: "meta_failed" } },
    );

    expect(summary.deciding.dtc_confirmed_ad_with_reach).toEqual({
      numerator: 0,
      denominator: 0,
      share: null,
      display: "no data",
    });
    expect(summary.deciding.app_confirmed_ad_with_reach).toEqual({
      numerator: 0,
      denominator: 0,
      share: null,
      display: "no data",
    });
    expect(summary.deciding.app_confirmed_clone).toEqual({
      numerator: 0,
      denominator: 0,
      share: null,
      display: "no data",
    });
    expect(summary.incomplete_brands).toHaveLength(1);
  });
});
