import { describe, expect, test } from "bun:test";
import { domainToASCII } from "node:url";
import {
  domainMatchesSearchTerm,
  isOfficialDomain,
  textMatchesWholeWord,
} from "../src/domain-match.ts";

describe("domain-match helpers (moved from flagging)", () => {
  test("isOfficialDomain matches exact domain, subdomains, and punycode IDN official domains, and rejects lookalikes", () => {
    expect(isOfficialDomain("ahlens.se", ["ahlens.se"])).toBe(true);
    expect(isOfficialDomain("shop.ahlens.se", ["ahlens.se"])).toBe(true);
    expect(isOfficialDomain("ahlens.se.evil.com", ["ahlens.se"])).toBe(false);

    const punyOfficial = domainToASCII("åhlens.se");
    expect(isOfficialDomain(punyOfficial, ["ahlens.se", "åhlens.se"])).toBe(true);
    expect(isOfficialDomain("åhlens.se", [punyOfficial])).toBe(true);
    expect(isOfficialDomain("", ["ahlens.se"])).toBe(false);
  });

  test('"rea" does not match "area"', () => {
    expect(textMatchesWholeWord("Great area in Stockholm", "rea")).toBe(false);
    expect(textMatchesWholeWord("Stor REA idag", "rea")).toBe(true);
  });

  test("terms ending in å, ä, ö match whole words (NFC-normalized) and reject partial word matches", () => {
    expect(textMatchesWholeWord("Besök Luleå idag!", "Luleå")).toBe(true);
    expect(textMatchesWholeWord("Besök Lulea\u030A idag!", "Luleå")).toBe(true);
    expect(textMatchesWholeWord("Luleåbor älskar kaffe", "Luleå")).toBe(false);

    expect(textMatchesWholeWord("Handla Klä nu", "Klä")).toBe(true);
    expect(textMatchesWholeWord("Nya kläder idag", "Klä")).toBe(false);

    expect(textMatchesWholeWord("Vi finns i MALMÖ!", "Malmö")).toBe(true);
    expect(textMatchesWholeWord("Malmöiterna firar", "Malmö")).toBe(false);

    // Text matching does NOT strip accents
    expect(textMatchesWholeWord("Ahlens Outlet", "Åhléns")).toBe(false);
  });

  test("punycode domain is decoded and Swedish å/ä/ö folded for domain matching", () => {
    const punyAhlens = domainToASCII("åhlens-outlet.se");
    expect(punyAhlens.startsWith("xn--")).toBe(true);
    expect(domainMatchesSearchTerm(punyAhlens, "Åhléns")).toBe(true);
    expect(domainMatchesSearchTerm("ahlens-rea.com", "Åhléns")).toBe(true);
    expect(domainMatchesSearchTerm("ahléns-rea.com", "Åhléns")).toBe(true);
    expect(domainMatchesSearchTerm("ahlens.se.evil.com", "Åhléns")).toBe(true);
  });

  test('short term "LF" does not match golf.se and matches lf-rea.com', () => {
    expect(domainMatchesSearchTerm("golf.se", "LF")).toBe(false);
    expect(domainMatchesSearchTerm("lf-rea.com", "LF")).toBe(true);
  });
});
