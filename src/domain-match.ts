import { domainToUnicode } from "node:url";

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
