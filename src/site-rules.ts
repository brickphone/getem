import { isIP } from "node:net";
import { domainToASCII } from "node:url";
import { parse as parseTld } from "tldts";
import { isOfficialDomain } from "./flagging.ts";
import { SHARED_HOSTS } from "./rdap.ts";
import { AsciiDomainSchema, type InfringementItem } from "./shared/schema.ts";

export type MetaAdItem = Extract<InfringementItem, { type: "meta_ad" }>;
export type FakeShopItem = Extract<InfringementItem, { type: "fake_shop" }>;

export type CaptureErrorCode =
  | "no_landing_url"
  | "needs_manual_url"
  | "redirect_to_meta"
  | "redirect_to_official"
  | "captured_other_url"
  | "load_timeout"
  | "screenshot_partial"
  | "download_blocked"
  | "dns_error"
  | "tls_error"
  | "connection_failed"
  | "capture_failed";

const ERROR_PRIORITY: readonly CaptureErrorCode[] = [
  "redirect_to_official",
  "captured_other_url",
  "load_timeout",
  "screenshot_partial",
];

const META_HOSTS = [
  "facebook.com", "fb.com", "fb.me", "fbcdn.net", "fbsbx.com",
  "messenger.com", "m.me", "instagram.com", "instagr.am", "cdninstagram.com",
  "threads.net", "threads.com", "whatsapp.com", "wa.me",
  "meta.com", "oculus.com", "workplace.com",
] as const;

const MANUAL_ONLY_HOSTS = [
  "bit.ly", "tinyurl.com", "t.co", "goo.gl", "ow.ly",
  "cutt.ly", "rebrand.ly", "is.gd", "lnkd.in",
  "play.google.com", "apps.apple.com", "itunes.apple.com",
] as const;

const PLATFORM_RULES: ReadonlyArray<{
  name: string;
  needles: readonly string[];
  headers?: readonly string[];
}> = [
  {
    name: "Shopify",
    needles: [
      "cdn.shopify.com",
      "myshopify.com",
      "shopify.theme",
      "shopify.shop",
      "shopify-section",
    ],
    headers: ["x-shopid", "x-shopify-stage"],
  },
  {
    name: "Shoplazza",
    needles: ["shoplazza.com", "myshoplazza.com", "cdn.shoplazza.com"],
  },
  {
    name: "WooCommerce",
    needles: ["woocommerce", "wc-ajax", "wp-content/plugins/woocommerce"],
  },
];

const PAYMENT_RULES: ReadonlyArray<{
  name: string;
  needles: readonly string[];
  headers?: readonly string[];
}> = [
  {
    name: "Stripe",
    needles: ["js.stripe.com", "checkout.stripe.com", "stripe.com/v3", "data-stripe"],
  },
  {
    name: "Klarna",
    needles: [
      "klarnacdn.net",
      "js.klarna.com",
      "klarna-placement",
      "klarna-payments",
      "klarna.com/web-sdk",
    ],
  },
  {
    name: "PayPal",
    needles: [
      "paypal.com/sdk",
      "paypalobjects.com",
      "paypal.com/cgi-bin",
      "paypal-buttons",
    ],
  },
];

export type TargetUrlResolution =
  | { ok: true; url: string; hostname: string; siteKey: string }
  | { ok: false; capture_error: "no_landing_url" | "needs_manual_url" };

export function normalizeHost(rawHost: string): string {
  return rawHost.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
}

export function hostFromUrl(rawUrl: string): string {
  try {
    return normalizeHost(new URL(rawUrl).hostname);
  } catch {
    return "";
  }
}

function matchesHostList(host: string, list: readonly string[]): boolean {
  if (!host) return false;
  return list.some((entry) => host === entry || host.endsWith(`.${entry}`));
}

export function canonicalSiteKey(rawHost: string): string {
  const host = normalizeHost(rawHost);
  if (host.startsWith("www.")) {
    const rest = host.slice(4);
    if (rest.includes(".") || rest === "localhost") return rest;
  }
  return host;
}

export function extractCaseDomain(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    return null;
  }

  const rawHost = normalizeHost(parsedUrl.hostname);
  if (!rawHost || isIP(rawHost) !== 0) {
    return null;
  }

  const asciiHost = normalizeHost(domainToASCII(rawHost));
  if (!asciiHost || isIP(asciiHost) !== 0 || !asciiHost.includes(".")) {
    return null;
  }

  for (const shared of SHARED_HOSTS) {
    if (asciiHost === shared) {
      return null;
    }
    if (asciiHost.endsWith(`.${shared}`)) {
      const prefix = asciiHost.slice(0, -(shared.length + 1));
      const labels = prefix.split(".").filter((l) => l.length > 0);
      if (labels.length === 0) return null;
      const candidate = `${labels[labels.length - 1]!}.${shared}`;
      return AsciiDomainSchema.safeParse(candidate).success ? candidate : null;
    }
  }

  const tld = parseTld(asciiHost, { allowPrivateDomains: true });
  if (tld.isIp || !tld.domain) {
    return null;
  }

  const caseDomain = normalizeHost(domainToASCII(tld.domain));
  if (!caseDomain || isIP(caseDomain) !== 0) {
    return null;
  }

  return AsciiDomainSchema.safeParse(caseDomain).success ? caseDomain : null;
}

export function isMetaHost(rawHost: string): boolean {
  return matchesHostList(normalizeHost(rawHost), META_HOSTS);
}

export function isManualOnlyHost(rawHost: string): boolean {
  return matchesHostList(normalizeHost(rawHost), MANUAL_ONLY_HOSTS);
}

export function isPublicHostname(rawHost: string): boolean {
  const host = normalizeHost(rawHost);
  if (!host || isIP(host) !== 0) return false;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return false;
  }
  return host.includes(".");
}

export function normalizeUrlForCompare(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const host = canonicalSiteKey(u.hostname);
    const port = u.port ? `:${u.port}` : "";
    const path = u.pathname.replace(/\/+$/, "");
    return `${u.protocol.toLowerCase()}//${host}${port}${path}${u.search}`;
  } catch {
    return rawUrl.trim();
  }
}

export function classifyCaptureError(err: unknown): CaptureErrorCode {
  const name = err instanceof Error ? err.name : "";
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();

  if (name === "TimeoutError" || msg.includes("timeout") || msg.includes("timed out")) {
    return "load_timeout";
  }
  if (msg.includes("download is starting")) return "download_blocked";
  if (
    msg.includes("err_name_not_resolved") ||
    msg.includes("enotfound") ||
    msg.includes("eai_again") ||
    msg.includes("err_dns_")
  ) {
    return "dns_error";
  }
  if (
    msg.includes("err_cert_") ||
    msg.includes("err_ssl_") ||
    msg.includes("err_tls_") ||
    msg.includes("ssl_error") ||
    msg.includes("unable_to_verify_leaf_signature") ||
    msg.includes("cert_has_expired")
  ) {
    return "tls_error";
  }
  if (
    msg.includes("err_connection_") ||
    msg.includes("err_address_unreachable") ||
    msg.includes("err_network_") ||
    msg.includes("err_internet_disconnected") ||
    msg.includes("err_socket_") ||
    msg.includes("err_empty_response") ||
    msg.includes("err_timed_out") ||
    msg.includes("econnrefused") ||
    msg.includes("econnreset")
  ) {
    return "connection_failed";
  }
  return "capture_failed";
}

export function pickCaptureError(
  codes: readonly CaptureErrorCode[],
): CaptureErrorCode | undefined {
  if (codes.length === 0) return undefined;
  for (const preferred of ERROR_PRIORITY) {
    if (codes.includes(preferred)) return preferred;
  }
  return codes[0];
}

export function resolveTargetUrl(
  item: FakeShopItem | MetaAdItem,
  officialDomains: readonly string[],
  allowPrivateHosts = false,
): TargetUrlResolution {
  const candidate =
    item.type === "fake_shop"
      ? item.shop_url.trim()
      : item.landing_url_manual?.trim() ||
        item.landing_url?.trim() ||
        (item.landing_domain?.trim() ? `https://${item.landing_domain.trim()}/` : "");

  if (!candidate) return { ok: false, capture_error: "no_landing_url" };

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return { ok: false, capture_error: "no_landing_url" };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, capture_error: "no_landing_url" };
  }

  const hostname = normalizeHost(parsed.hostname);
  if (!hostname) return { ok: false, capture_error: "no_landing_url" };
  if (
    isMetaHost(hostname) ||
    isManualOnlyHost(hostname) ||
    isOfficialDomain(hostname, officialDomains)
  ) {
    return { ok: false, capture_error: "needs_manual_url" };
  }
  if (!allowPrivateHosts && !isPublicHostname(hostname)) {
    return { ok: false, capture_error: "no_landing_url" };
  }

  return {
    ok: true,
    url: parsed.toString(),
    hostname,
    siteKey: canonicalSiteKey(hostname),
  };
}

interface HintSignals {
  html: string;
  headers: Record<string, string>;
  urls: readonly string[];
  finalUrl?: string;
}

function matchHintRules(
  signals: HintSignals,
  rules: ReadonlyArray<{
    name: string;
    needles: readonly string[];
    headers?: readonly string[];
  }>,
): string[] {
  const haystack = [
    signals.html,
    signals.finalUrl ?? "",
    ...signals.urls,
    ...Object.entries(signals.headers).map(([k, v]) => `${k}:${v}`),
  ]
    .join("\n")
    .toLowerCase();

  return rules
    .filter(
      (rule) =>
        rule.needles.some((needle) => haystack.includes(needle)) ||
        (rule.headers?.some((h) => h in signals.headers) ?? false),
    )
    .map((rule) => rule.name);
}

export function detectPlatformHints(signals: HintSignals): string[] {
  return matchHintRules(signals, PLATFORM_RULES);
}

export function detectPaymentHints(signals: HintSignals): string[] {
  return matchHintRules(signals, PAYMENT_RULES);
}
