import { domainToUnicode } from "node:url";
import type { Brand, Severity, UrlSource } from "./shared/schema.ts";

export interface AdInput {
  page_id: string;
  page_name?: string;
  ad_text?: string;
  ad_titles?: string[];
  ad_descriptions?: string[];
  landing_domain?: string;
  url_source?: UrlSource;
}

export type ExclusionReason = "official_page_id" | "official_manual_domain";

export type FlagResult =
  | { status: "excluded"; reason: ExclusionReason }
  | { status: "no_match" }
  | { status: "flagged"; severity: Severity; flag_reason: string };

const PROMO_KEYWORDS = [
  "rea",
  "utförsäljning",
  "stänger",
  "closing down",
  "sale",
  "outlet",
] as const;

// Accepts ASCII hyphen (-), en dash (–), and Unicode minus (−), values -50% through -90%, optional space before %
const DISCOUNT_PERCENT_REGEX = /(?<!\d)[-–−](?:[5-8]\d|90)[ \u00A0]?%/u;

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function decodeDomain(rawDomain: string): string {
  const cleaned = rawDomain.trim().replace(/\.$/, "");
  if (!cleaned) return "";
  const decoded = domainToUnicode(cleaned);
  return (decoded || cleaned).normalize("NFC").toLowerCase();
}

function stripDomainAccents(value: string): string {
  return value
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase();
}

export function isOfficialDomain(
  landingDomain: string,
  officialDomains: readonly string[],
): boolean {
  const candidate = decodeDomain(landingDomain);
  if (!candidate) return false;

  for (const rawOfficial of officialDomains) {
    const official = decodeDomain(rawOfficial);
    if (!official) continue;
    if (candidate === official || candidate.endsWith(`.${official}`)) {
      return true;
    }
  }

  return false;
}

export function textMatchesWholeWord(text: string, term: string): boolean {
  const normalizedText = text.normalize("NFC");
  const normalizedTerm = term.normalize("NFC").trim();
  if (!normalizedText || !normalizedTerm) return false;

  const escaped = escapeRegExp(normalizedTerm).replace(/\s+/g, "\\s+");
  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}\\p{M}_])${escaped}(?![\\p{L}\\p{N}\\p{M}_])`,
    "iu",
  );
  return pattern.test(normalizedText);
}

export function domainMatchesSearchTerm(
  landingDomain: string,
  term: string,
): boolean {
  const decodedDomain = decodeDomain(landingDomain);
  if (!decodedDomain) return false;

  const foldedDomain = stripDomainAccents(decodedDomain);
  const compactTerm = stripDomainAccents(term).replace(/[\s-]+/g, "");
  if (!compactTerm) return false;

  if (compactTerm.length < 4) {
    const parts = foldedDomain.split(/[.-]+/).filter((part) => part.length > 0);
    return parts.includes(compactTerm);
  }

  const compactDomain = foldedDomain.replace(/[\s-]+/g, "");
  return compactDomain.includes(compactTerm);
}

function findMatchingTextTerm(
  text: string,
  terms: readonly string[],
): string | undefined {
  for (const term of terms) {
    if (textMatchesWholeWord(text, term)) {
      return term;
    }
  }
  return undefined;
}

function findMatchingDomainTerm(
  landingDomain: string,
  terms: readonly string[],
): string | undefined {
  for (const term of terms) {
    if (domainMatchesSearchTerm(landingDomain, term)) {
      return term;
    }
  }
  return undefined;
}

function findPromoTrigger(text: string): string | undefined {
  const normalized = text.normalize("NFC");
  for (const keyword of PROMO_KEYWORDS) {
    if (textMatchesWholeWord(normalized, keyword)) {
      return keyword;
    }
  }

  const percentMatch = normalized.match(DISCOUNT_PERCENT_REGEX);
  if (percentMatch) {
    return percentMatch[0];
  }

  return undefined;
}

function buildCombinedAdText(ad: AdInput): string {
  const chunks: string[] = [];
  if (ad.ad_text) chunks.push(ad.ad_text);
  if (ad.ad_titles) {
    for (const title of ad.ad_titles) {
      if (title) chunks.push(title);
    }
  }
  if (ad.ad_descriptions) {
    for (const desc of ad.ad_descriptions) {
      if (desc) chunks.push(desc);
    }
  }
  return chunks.join("\n").normalize("NFC");
}

function formatFlagReason(
  baseReason: string,
  captionShowsOfficialDomain: boolean,
): string {
  return captionShowsOfficialDomain
    ? `${baseReason}; caption_shows_official_domain`
    : baseReason;
}

export function flagAd(brand: Brand, ad: AdInput): FlagResult {
  // 1. Exclusions
  const pageId = ad.page_id.trim();
  if (pageId && brand.official_fb_page_ids.includes(pageId)) {
    return { status: "excluded", reason: "official_page_id" };
  }

  const landingDomain = ad.landing_domain?.trim() ?? "";
  const hasLandingDomain = landingDomain.length > 0;
  const landingIsOfficial =
    hasLandingDomain && isOfficialDomain(landingDomain, brand.official_domains);

  if (ad.url_source === "manual" && landingIsOfficial) {
    return { status: "excluded", reason: "official_manual_domain" };
  }

  const captionShowsOfficialDomain =
    ad.url_source === "caption" && landingIsOfficial;

  // 2. High rules: page_name contains a search term, or non-official landing_domain contains a search term
  const highReasons: string[] = [];

  if (ad.page_name) {
    const matchedPageTerm = findMatchingTextTerm(
      ad.page_name,
      brand.search_terms,
    );
    if (matchedPageTerm) {
      highReasons.push(`page_name_match:${matchedPageTerm}`);
    }
  }

  if (hasLandingDomain && !landingIsOfficial) {
    const matchedDomainTerm = findMatchingDomainTerm(
      landingDomain,
      brand.search_terms,
    );
    if (matchedDomainTerm) {
      highReasons.push(`landing_domain_match:${matchedDomainTerm}`);
    }
  }

  if (highReasons.length > 0) {
    return {
      status: "flagged",
      severity: "high",
      flag_reason: formatFlagReason(
        highReasons.join("; "),
        captionShowsOfficialDomain,
      ),
    };
  }

  // 3. Medium & Low rules on ad text / titles / descriptions
  const combinedAdText = buildCombinedAdText(ad);
  if (combinedAdText) {
    const matchedTextTerm = findMatchingTextTerm(
      combinedAdText,
      brand.search_terms,
    );
    if (matchedTextTerm) {
      const promoTrigger = findPromoTrigger(combinedAdText);
      if (promoTrigger) {
        return {
          status: "flagged",
          severity: "medium",
          flag_reason: formatFlagReason(
            `ad_text_promo_match:${matchedTextTerm}+${promoTrigger}`,
            captionShowsOfficialDomain,
          ),
        };
      }

      return {
        status: "flagged",
        severity: "low",
        flag_reason: formatFlagReason(
          `ad_text_match:${matchedTextTerm}`,
          captionShowsOfficialDomain,
        ),
      };
    }
  }

  return { status: "no_match" };
}
