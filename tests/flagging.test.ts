import { describe, expect, test } from "bun:test";
import { domainToASCII } from "node:url";
import {
  domainMatchesSearchTerm,
  flagAd,
  isOfficialDomain,
  textMatchesWholeWord,
} from "../src/flagging.ts";
import type { Brand } from "../src/shared/schema.ts";

const ahlensBrand: Brand = {
  brand_id: "ahlens",
  segment: "dtc",
  brand_name: "Åhléns",
  search_terms: ["Åhléns", "Ahlens"],
  official_domains: ["ahlens.se"],
  official_fb_page_ids: ["111222333"],
  app_store_id: undefined,
  official_developer_id: undefined,
  shop_search_done: false,
  known_fake_warning: false,
};

const lfBrand: Brand = {
  brand_id: "lansforsakringar",
  segment: "app",
  brand_name: "Länsförsäkringar",
  search_terms: ["Länsförsäkringar", "LF"],
  official_domains: ["lansforsakringar.se"],
  official_fb_page_ids: ["444555666"],
  app_store_id: "423625202",
  official_developer_id: "423625205",
  shop_search_done: false,
  known_fake_warning: false,
};

const malmoBrand: Brand = {
  brand_id: "malmo-klader",
  segment: "dtc",
  brand_name: "Malmö Klä",
  search_terms: ["Luleå", "Klä", "Malmö"],
  official_domains: ["malmokla.se"],
  official_fb_page_ids: ["777888999"],
  app_store_id: undefined,
  official_developer_id: undefined,
  shop_search_done: false,
  known_fake_warning: false,
};

describe("T4 flagging — exclusions", () => {
  test("excludes when page_id is in official_fb_page_ids", () => {
    const result = flagAd(ahlensBrand, {
      page_id: "111222333",
      page_name: "Åhléns",
      ad_text: "Åhléns utförsäljning -70%",
      landing_domain: "ahlens-fake.com",
      url_source: "caption",
    });

    expect(result).toEqual({
      status: "excluded",
      reason: "official_page_id",
    });
  });

  test("excludes when url_source is manual and landing_domain is official (exact or subdomain)", () => {
    expect(
      flagAd(ahlensBrand, {
        page_id: "999999",
        page_name: "Partner Page",
        ad_text: "Åhléns rea -60%",
        landing_domain: "ahlens.se",
        url_source: "manual",
      }),
    ).toEqual({
      status: "excluded",
      reason: "official_manual_domain",
    });

    expect(
      flagAd(ahlensBrand, {
        page_id: "999999",
        page_name: "Partner Page",
        ad_text: "Åhléns rea -60%",
        landing_domain: "shop.ahlens.se",
        url_source: "manual",
      }),
    ).toEqual({
      status: "excluded",
      reason: "official_manual_domain",
    });
  });

  test("spoofed caption showing official domain never excludes and appends caption_shows_official_domain when flagged", () => {
    const flaggedMedium = flagAd(ahlensBrand, {
      page_id: "999999",
      page_name: "Random Store",
      ad_text: "Åhléns stor rea idag!",
      landing_domain: "ahlens.se",
      url_source: "caption",
    });

    expect(flaggedMedium).toEqual({
      status: "flagged",
      severity: "medium",
      flag_reason:
        "ad_text_promo_match:Åhléns+rea; caption_shows_official_domain",
    });

    const flaggedHigh = flagAd(ahlensBrand, {
      page_id: "999999",
      page_name: "Åhléns Outlet SE",
      ad_text: "Best deals",
      landing_domain: "shop.ahlens.se",
      url_source: "caption",
    });

    expect(flaggedHigh).toEqual({
      status: "flagged",
      severity: "high",
      flag_reason: "page_name_match:Åhléns; caption_shows_official_domain",
    });

    const noMatch = flagAd(ahlensBrand, {
      page_id: "999999",
      page_name: "Unrelated Page",
      ad_text: "Unrelated copy",
      landing_domain: "ahlens.se",
      url_source: "caption",
    });

    expect(noMatch).toEqual({ status: "no_match" });
  });
});

describe("T4 flagging — severity rules & priority", () => {
  test("High: page_name contains a search term", () => {
    const result = flagAd(ahlensBrand, {
      page_id: "999999",
      page_name: "Billiga Åhléns Fynd",
      ad_text: "Välkommen till oss",
    });

    expect(result).toEqual({
      status: "flagged",
      severity: "high",
      flag_reason: "page_name_match:Åhléns",
    });
  });

  test("High: non-official landing_domain contains a search term (including ahlens.se.evil.com)", () => {
    expect(isOfficialDomain("shop.ahlens.se", ["ahlens.se"])).toBe(true);
    expect(isOfficialDomain("ahlens.se.evil.com", ["ahlens.se"])).toBe(false);

    const result = flagAd(ahlensBrand, {
      page_id: "999999",
      page_name: "Promo Shop",
      ad_text: "Shop now",
      landing_domain: "ahlens.se.evil.com",
      url_source: "manual",
    });

    expect(result).toEqual({
      status: "flagged",
      severity: "high",
      flag_reason: "landing_domain_match:Åhléns",
    });
  });

  test("Medium: ad text/titles/descriptions contains a search term AND each promo keyword", () => {
    const promoWords = [
      "rea",
      "utförsäljning",
      "stänger",
      "closing down",
      "sale",
      "outlet",
    ];

    for (const promo of promoWords) {
      const result = flagAd(ahlensBrand, {
        page_id: "999999",
        page_name: "Generic Store",
        ad_titles: ["Åhléns kampanj"],
        ad_descriptions: [`Stor ${promo} hela veckan!`],
      });

      expect(result).toEqual({
        status: "flagged",
        severity: "medium",
        flag_reason: `ad_text_promo_match:Åhléns+${promo}`,
      });
    }
  });

  test("Medium: percentage boundaries -49%, -50%, -90%, -91% and dash/space variants", () => {
    const testPct = (snippet: string) =>
      flagAd(ahlensBrand, {
        page_id: "999999",
        page_name: "Generic Store",
        ad_text: `Åhléns special ${snippet} idag`,
      });

    // Out of range -> falls back to Low (brand term only)
    expect(testPct("-49%")).toEqual({
      status: "flagged",
      severity: "low",
      flag_reason: "ad_text_match:Åhléns",
    });
    expect(testPct("-91%")).toEqual({
      status: "flagged",
      severity: "low",
      flag_reason: "ad_text_match:Åhléns",
    });

    // In range with -, – (en dash), − (minus), optional space before %
    expect(testPct("-50%")).toEqual({
      status: "flagged",
      severity: "medium",
      flag_reason: "ad_text_promo_match:Åhléns+-50%",
    });
    expect(testPct("-90%")).toEqual({
      status: "flagged",
      severity: "medium",
      flag_reason: "ad_text_promo_match:Åhléns+-90%",
    });
    expect(testPct("–75 %")).toEqual({
      status: "flagged",
      severity: "medium",
      flag_reason: "ad_text_promo_match:Åhléns+–75 %",
    });
    expect(testPct("−60%")).toEqual({
      status: "flagged",
      severity: "medium",
      flag_reason: "ad_text_promo_match:Åhléns+−60%",
    });
  });

  test("Low: ad text contains a search term only", () => {
    const result = flagAd(ahlensBrand, {
      page_id: "999999",
      page_name: "Generic Store",
      ad_text: "Vi jämför produkter från Åhléns i vår blogg.",
    });

    expect(result).toEqual({
      status: "flagged",
      severity: "low",
      flag_reason: "ad_text_match:Åhléns",
    });
  });

  test("An ad matching both High and Medium returns High", () => {
    const result = flagAd(ahlensBrand, {
      page_id: "999999",
      page_name: "Åhléns Sverige",
      ad_text: "Åhléns utförsäljning -80% allt ska bort!",
      landing_domain: "ahlens-fynd.com",
      url_source: "caption",
    });

    expect(result.status).toBe("flagged");
    if (result.status === "flagged") {
      expect(result.severity).toBe("high");
      expect(result.flag_reason).toContain("page_name_match:Åhléns");
      expect(result.flag_reason).toContain("landing_domain_match:Åhléns");
    }
  });

  test("Handles empty or missing landing_domain cleanly", () => {
    expect(
      flagAd(ahlensBrand, {
        page_id: "999999",
        page_name: "Generic Store",
        ad_text: "No brand mention here",
        landing_domain: "",
      }),
    ).toEqual({ status: "no_match" });

    expect(
      flagAd(ahlensBrand, {
        page_id: "999999",
        page_name: "Generic Store",
        ad_text: "Åhléns nyheter",
        landing_domain: "",
      }),
    ).toEqual({
      status: "flagged",
      severity: "low",
      flag_reason: "ad_text_match:Åhléns",
    });
  });
});

describe("T4 flagging — Unicode text & domain matching edge cases", () => {
  test('"rea" does not match "area"', () => {
    expect(textMatchesWholeWord("Great area in Stockholm", "rea")).toBe(false);

    const result = flagAd(ahlensBrand, {
      page_id: "999999",
      page_name: "Generic Store",
      ad_text: "Visit Åhléns in the central area today",
    });

    // Should be Low (only brand term), NOT Medium
    expect(result).toEqual({
      status: "flagged",
      severity: "low",
      flag_reason: "ad_text_match:Åhléns",
    });
  });

  test("terms ending in å, ä, ö match whole words (NFC-normalized) and reject partial word matches", () => {
    // Ending in å (including NFD decomposed input)
    expect(textMatchesWholeWord("Besök Luleå idag!", "Luleå")).toBe(true);
    expect(textMatchesWholeWord("Besök Lulea\u030A idag!", "Luleå")).toBe(true);
    expect(textMatchesWholeWord("Luleåbor älskar kaffe", "Luleå")).toBe(false);

    // Ending in ä
    expect(textMatchesWholeWord("Handla Klä nu", "Klä")).toBe(true);
    expect(textMatchesWholeWord("Nya kläder idag", "Klä")).toBe(false);

    // Ending in ö
    expect(textMatchesWholeWord("Vi finns i MALMÖ!", "Malmö")).toBe(true);
    expect(textMatchesWholeWord("Malmöiterna firar", "Malmö")).toBe(false);

    expect(
      flagAd(malmoBrand, {
        page_id: "999999",
        page_name: "Butik i Luleå",
        ad_text: "Välkommen",
      }),
    ).toEqual({
      status: "flagged",
      severity: "high",
      flag_reason: "page_name_match:Luleå",
    });

    expect(
      flagAd(malmoBrand, {
        page_id: "999999",
        page_name: "Luleåbor Kläder Malmöiter",
        ad_text: "Ingen exakt träff",
      }),
    ).toEqual({ status: "no_match" });
  });

  test("punycode domain is decoded and Swedish å/ä/ö folded for domain matching", () => {
    const punyAhlens = domainToASCII("åhlens-outlet.se");
    expect(punyAhlens.startsWith("xn--")).toBe(true);

    const result = flagAd(ahlensBrand, {
      page_id: "999999",
      page_name: "Deals SE",
      ad_text: "Stora fynd",
      landing_domain: punyAhlens,
      url_source: "caption",
    });

    expect(result).toEqual({
      status: "flagged",
      severity: "high",
      flag_reason: "landing_domain_match:Åhléns",
    });

    // Also verify punycode official domain exclusion when listed in official_domains
    const punyOfficial = domainToASCII("åhlens.se");
    const brandWithIdnOfficial: Brand = {
      ...ahlensBrand,
      official_domains: ["ahlens.se", "åhlens.se"],
    };
    expect(
      flagAd(brandWithIdnOfficial, {
        page_id: "999999",
        page_name: "Partner",
        landing_domain: punyOfficial,
        url_source: "manual",
      }),
    ).toEqual({
      status: "excluded",
      reason: "official_manual_domain",
    });
  });

  test('short term "LF" does not match golf.se and matches lf-rea.com', () => {
    expect(domainMatchesSearchTerm("golf.se", "LF")).toBe(false);
    expect(domainMatchesSearchTerm("lf-rea.com", "LF")).toBe(true);

    expect(
      flagAd(lfBrand, {
        page_id: "999999",
        page_name: "Golf Club",
        ad_text: "Spela golf",
        landing_domain: "golf.se",
        url_source: "caption",
      }),
    ).toEqual({ status: "no_match" });

    expect(
      flagAd(lfBrand, {
        page_id: "999999",
        page_name: "Deals",
        ad_text: "Kolla in detta",
        landing_domain: "lf-rea.com",
        url_source: "caption",
      }),
    ).toEqual({
      status: "flagged",
      severity: "high",
      flag_reason: "landing_domain_match:LF",
    });
  });

  test('domain accent stripping with ONLY search term "Åhléns" (no "Ahlens" variant)', () => {
    const ahlensOnlyBrand: Brand = {
      brand_id: "ahlens",
      segment: "dtc",
      brand_name: "Åhléns",
      search_terms: ["Åhléns"],
      official_domains: ["ahlens.se"],
      official_fb_page_ids: ["111222333"],
      app_store_id: undefined,
      official_developer_id: undefined,
      shop_search_done: false,
      known_fake_warning: false,
    };

    expect(
      flagAd(ahlensOnlyBrand, {
        page_id: "999999",
        page_name: "Deals SE",
        landing_domain: "ahlens-rea.com",
        url_source: "caption",
      }),
    ).toEqual({
      status: "flagged",
      severity: "high",
      flag_reason: "landing_domain_match:Åhléns",
    });

    expect(isOfficialDomain("ahlens.se.evil.com", ahlensOnlyBrand.official_domains)).toBe(
      false,
    );
    expect(
      flagAd(ahlensOnlyBrand, {
        page_id: "999999",
        page_name: "Deals SE",
        landing_domain: "ahlens.se.evil.com",
        url_source: "manual",
      }),
    ).toEqual({
      status: "flagged",
      severity: "high",
      flag_reason: "landing_domain_match:Åhléns",
    });

    expect(
      flagAd(ahlensOnlyBrand, {
        page_id: "999999",
        page_name: "Deals SE",
        landing_domain: "ahléns-rea.com",
        url_source: "caption",
      }),
    ).toEqual({
      status: "flagged",
      severity: "high",
      flag_reason: "landing_domain_match:Åhléns",
    });

    // Text matching does NOT strip accents -> "Ahlens Outlet" with no landing domain does not match "Åhléns"
    expect(
      flagAd(ahlensOnlyBrand, {
        page_id: "999999",
        page_name: "Ahlens Outlet",
      }),
    ).toEqual({ status: "no_match" });
  });
});
