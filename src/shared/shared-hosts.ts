import { isIP } from "node:net";
import { domainToASCII } from "node:url";
import { parse as parseTld } from "tldts";

export const SHARED_HOSTS = [
  "myshopify.com",
  "myshoplazza.com",
  "mybigcommerce.com",
  "myshopline.com",
  "onshopbase.com",
  "bigcartel.com",
  "wixsite.com",
  "webflow.io",
  "vercel.app",
  "netlify.app",
  "pages.dev",
  "github.io",
  "blogspot.com",
] as const;

function toAsciiHost(rawHost: string): string {
  const cleaned = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!cleaned || isIP(cleaned) !== 0) return "";
  return domainToASCII(cleaned).trim().toLowerCase().replace(/\.$/, "");
}

/**
 * Returns the shared-platform suffix (from SHARED_HOSTS or tldts private PSL
 * suffixes, e.g. "myshoplazza.com", "square.site", "web.app") if rawHost is a
 * shared host or subdomain of one; otherwise null.
 */
export function getSharedHostSuffix(rawHost: string): string | null {
  const asciiHost = toAsciiHost(rawHost);
  if (!asciiHost || isIP(asciiHost) !== 0 || !asciiHost.includes(".")) {
    return null;
  }

  for (const shared of SHARED_HOSTS) {
    if (asciiHost === shared || asciiHost.endsWith(`.${shared}`)) {
      return shared;
    }
  }

  const parsed = parseTld(asciiHost, { allowPrivateDomains: true });
  if (parsed.isPrivate && parsed.publicSuffix) {
    return parsed.publicSuffix;
  }

  return null;
}

export function isSharedHost(rawHost: string): boolean {
  return getSharedHostSuffix(rawHost) !== null;
}
