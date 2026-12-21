import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { dirname, join } from "node:path";
import { chromium, type Browser } from "playwright";
import { isOfficialDomain } from "./flagging.ts";
import { lookupDomainData, type DomainLookupOptions } from "./rdap.ts";
import type { Logger } from "./shared/logger.ts";
import {
  DomainSchema,
  InfringementItemSchema,
  type InfringementItem,
} from "./shared/schema.ts";

export const SITE_CAPTURE_TIMEOUT_MS = 30_000;

const META_HOSTS = [
  "facebook.com", "fb.com", "fb.me", "fbcdn.net", "fbsbx.com",
  "messenger.com", "m.me", "instagram.com", "instagr.am", "cdninstagram.com",
  "threads.net", "threads.com", "whatsapp.com", "wa.me",
  "meta.com", "oculus.com", "workplace.com",
] as const;

const PLATFORM_RULES: ReadonlyArray<{
  name: string;
  needles: readonly string[];
  headers?: readonly string[];
}> = [
  {
    name: "Shopify",
    needles: ["cdn.shopify.com", "myshopify.com", "shopify.theme", "shopify.shop", "shopify-section"],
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
  {
    name: "Stripe",
    needles: ["js.stripe.com", "checkout.stripe.com", "stripe.com/v3", "data-stripe"],
  },
  {
    name: "Klarna",
    needles: ["klarnacdn.net", "js.klarna.com", "klarna-placement", "klarna-payments", "klarna.com/web-sdk"],
  },
  {
    name: "PayPal",
    needles: ["paypal.com/sdk", "paypalobjects.com", "paypal.com/cgi-bin", "paypal-buttons"],
  },
];

export type MetaAdItem = Extract<InfringementItem, { type: "meta_ad" }>;

export interface CachedSiteCapture {
  hostname: string;
  captured_at: string;
  final_url?: string;
  http_status?: number;
  platform_hints?: string[];
  landing_screenshot_path?: string;
  capture_error?: string;
}

export interface SiteCaptureSession {
  sites: Map<string, CachedSiteCapture>;
}

export function createSiteCaptureSession(): SiteCaptureSession {
  return { sites: new Map() };
}

export interface CaptureOptions {
  logger: Logger;
  rawDir?: string;
  screenshotsDir?: string;
  allowPrivateHosts?: boolean;
  timeoutMs?: number;
  nowFn?: () => number;
  browser?: Browser;
  session?: SiteCaptureSession;
  rdap?: Omit<DomainLookupOptions, "logger" | "rawDir">;
}

export type TargetUrlResolution =
  | { ok: true; url: string; hostname: string }
  | { ok: false; capture_error: "no_landing_url" | "needs_manual_url" };

function normalizeHost(rawHost: string): string {
  return rawHost.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
}

export function isMetaHost(rawHost: string): boolean {
  const host = normalizeHost(rawHost);
  if (!host) return false;
  return META_HOSTS.some((meta) => host === meta || host.endsWith(`.${meta}`));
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

export function resolveTargetUrl(
  item: MetaAdItem,
  officialDomains: readonly string[],
  allowPrivateHosts = false,
): TargetUrlResolution {
  const candidate =
    item.landing_url_manual?.trim() ||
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
  if (isMetaHost(hostname) || isOfficialDomain(hostname, officialDomains)) {
    return { ok: false, capture_error: "needs_manual_url" };
  }
  if (!allowPrivateHosts && !isPublicHostname(hostname)) {
    return { ok: false, capture_error: "no_landing_url" };
  }

  return { ok: true, url: parsed.toString(), hostname };
}

export function detectPlatformHints(signals: {
  html: string;
  headers: Record<string, string>;
  urls: readonly string[];
  finalUrl?: string;
}): string[] {
  const haystack = [
    signals.html,
    signals.finalUrl ?? "",
    ...signals.urls,
    ...Object.entries(signals.headers).map(([k, v]) => `${k}:${v}`),
  ]
    .join("\n")
    .toLowerCase();

  return PLATFORM_RULES.filter(
    (rule) =>
      rule.needles.some((needle) => haystack.includes(needle)) ||
      (rule.headers?.some((h) => h in signals.headers) ?? false),
  ).map((rule) => rule.name);
}

function safeCacheFilename(hostname: string): string {
  return hostname.replace(/[^a-z0-9.-]/gi, "_");
}

function readSiteCache(path: string): CachedSiteCapture | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<CachedSiteCapture>;
    if (typeof parsed.hostname === "string" && typeof parsed.captured_at === "string") {
      return parsed as CachedSiteCapture;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function writeSiteCache(path: string, record: CachedSiteCapture): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(record, null, 2), "utf8");
}

async function loadSiteOnce(
  browser: Browser,
  targetUrl: string,
  hostname: string,
  screenshotPath: string,
  options: { logger: Logger; allowPrivateHosts: boolean; timeoutMs: number; capturedAt: string },
): Promise<CachedSiteCapture> {
  const { logger, allowPrivateHosts, timeoutMs, capturedAt } = options;
  const context = await browser.newContext({ acceptDownloads: false });

  let redirectedToMeta = false;
  let downloadBlocked = false;
  const observedUrls: string[] = [];

  try {
    await context.route("**/*", (route) => {
      const reqUrl = route.request().url();
      let reqParsed: URL;
      try {
        reqParsed = new URL(reqUrl);
      } catch {
        return route.continue();
      }

      const reqHost = normalizeHost(reqParsed.hostname);
      if (isMetaHost(reqHost)) {
        if (route.request().isNavigationRequest()) redirectedToMeta = true;
        return route.abort("blockedbyclient");
      }

      if (
        !allowPrivateHosts &&
        (reqParsed.protocol === "http:" || reqParsed.protocol === "https:") &&
        !isPublicHostname(reqHost)
      ) {
        return route.abort("blockedbyclient");
      }

      observedUrls.push(reqUrl);
      return route.continue();
    });

    const page = await context.newPage();
    context.on("page", (extra) => {
      if (extra !== page) extra.close().catch(() => {});
    });
    page.on("popup", (popup) => {
      popup.close().catch(() => {});
    });
    page.on("dialog", (dialog) => {
      dialog.dismiss().catch(() => {});
    });
    page.on("download", (download) => {
      downloadBlocked = true;
      download.cancel().catch(() => {});
    });
    page.on("response", (res) => {
      if (res.request().isNavigationRequest() && res.status() >= 300 && res.status() < 400) {
        const loc = res.headers()["location"];
        if (!loc) return;
        try {
          if (isMetaHost(normalizeHost(new URL(loc, res.url()).hostname))) {
            redirectedToMeta = true;
            page.close().catch(() => {});
          }
        } catch {
          // Ignore malformed Location header
        }
      }
    });
    page.on("request", (req) => {
      if (!req.isNavigationRequest()) return;
      try {
        if (isMetaHost(normalizeHost(new URL(req.url()).hostname))) {
          redirectedToMeta = true;
          page.close().catch(() => {});
        }
      } catch {
        // Ignore invalid URL
      }
    });

    let response;
    try {
      response = await page.goto(targetUrl, { waitUntil: "load", timeout: timeoutMs });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (redirectedToMeta) {
        logger.warn("Stopped site capture: redirect to Meta host", { hostname });
        return { hostname, captured_at: capturedAt, capture_error: "redirect_to_meta" };
      }
      if (downloadBlocked || msg.toLowerCase().includes("download is starting")) {
        logger.warn("Stopped site capture: download refused", { hostname });
        return { hostname, captured_at: capturedAt, capture_error: "download_blocked" };
      }
      logger.warn("Site capture failed", { hostname, error: msg });
      return { hostname, captured_at: capturedAt, capture_error: msg };
    }

    const finalUrl = page.url();
    let finalHost = "";
    try {
      finalHost = normalizeHost(new URL(finalUrl).hostname);
    } catch {
      finalHost = "";
    }

    if (redirectedToMeta || (finalHost && isMetaHost(finalHost))) {
      logger.warn("Stopped site capture: redirect to Meta host", { hostname });
      return { hostname, captured_at: capturedAt, capture_error: "redirect_to_meta" };
    }
    if (downloadBlocked) {
      logger.warn("Stopped site capture: download refused", { hostname });
      return { hostname, captured_at: capturedAt, capture_error: "download_blocked" };
    }

    const mainHeaders: Record<string, string> = {};
    if (response) {
      for (const [k, v] of Object.entries(response.headers())) {
        mainHeaders[k.toLowerCase()] = v;
      }
    }

    const html = await page.content();
    const platformHints = detectPlatformHints({ html, headers: mainHeaders, urls: observedUrls, finalUrl });

    mkdirSync(dirname(screenshotPath), { recursive: true });
    await page.screenshot({ path: screenshotPath, fullPage: true });

    const httpStatus = response?.status();
    return {
      hostname,
      captured_at: capturedAt,
      ...(finalUrl && finalUrl !== "about:blank" ? { final_url: finalUrl } : {}),
      ...(httpStatus !== undefined ? { http_status: httpStatus } : {}),
      ...(platformHints.length > 0 ? { platform_hints: platformHints } : {}),
      landing_screenshot_path: screenshotPath,
    };
  } finally {
    await context.close().catch(() => {});
  }
}

export async function captureLandingSites(
  items: readonly InfringementItem[],
  officialDomains: readonly string[],
  options: CaptureOptions,
): Promise<InfringementItem[]> {
  const {
    logger,
    rawDir = join("data", "raw"),
    screenshotsDir = "screenshots",
    allowPrivateHosts = false,
    timeoutMs = SITE_CAPTURE_TIMEOUT_MS,
    nowFn = () => Date.now(),
    session = createSiteCaptureSession(),
    rdap,
  } = options;

  let ownedBrowser: Browser | undefined;
  const getBrowser = async (): Promise<Browser> => {
    if (options.browser) return options.browser;
    if (!ownedBrowser) ownedBrowser = await chromium.launch();
    return ownedBrowser;
  };

  const enriched: InfringementItem[] = [];

  try {
    for (const item of items) {
      if (item.type !== "meta_ad" || (item.severity !== "high" && item.severity !== "medium")) {
        enriched.push(item);
        continue;
      }

      const resolved = resolveTargetUrl(item, officialDomains, allowPrivateHosts);
      if (!resolved.ok) {
        enriched.push(InfringementItemSchema.parse({ ...item, capture_error: resolved.capture_error }));
        continue;
      }

      const { url: targetUrl, hostname } = resolved;
      const safeName = safeCacheFilename(hostname);
      const siteCachePath = join(rawDir, "_sites", `${safeName}.json`);
      const screenshotPath = join(screenshotsDir, "_sites", `${safeName}.png`);

      let capture = session.sites.get(hostname) ?? readSiteCache(siteCachePath);
      if (!capture) {
        capture = await loadSiteOnce(await getBrowser(), targetUrl, hostname, screenshotPath, {
          logger,
          allowPrivateHosts,
          timeoutMs,
          capturedAt: new Date(nowFn()).toISOString(),
        });
        writeSiteCache(siteCachePath, capture);
      }
      session.sites.set(hostname, capture);

      let domainData: Awaited<ReturnType<typeof lookupDomainData>> = {};
      try {
        domainData = await lookupDomainData(hostname, capture.captured_at, { logger, rawDir, ...rdap });
      } catch (err) {
        logger.warn("Domain lookup failed unexpectedly", {
          hostname,
          error: err instanceof Error ? err.message : String(err),
        });
      }

      const validLandingDomain =
        isIP(hostname) === 0 && DomainSchema.safeParse(hostname).success
          ? hostname
          : item.landing_domain;

      enriched.push(
        InfringementItemSchema.parse({
          ...item,
          ...(validLandingDomain ? { landing_domain: validLandingDomain } : {}),
          ...(capture.final_url ? { final_url: capture.final_url } : {}),
          ...(capture.http_status !== undefined ? { http_status: capture.http_status } : {}),
          ...(capture.platform_hints && capture.platform_hints.length > 0 ? { platform_hints: capture.platform_hints } : {}),
          ...(capture.landing_screenshot_path ? { landing_screenshot_path: capture.landing_screenshot_path } : {}),
          ...(capture.capture_error ? { capture_error: capture.capture_error } : {}),
          ...(domainData.registrar ? { registrar: domainData.registrar } : {}),
          ...(domainData.domain_age_days !== undefined ? { domain_age_days: domainData.domain_age_days } : {}),
          ...(domainData.rdap_status ? { rdap_status: domainData.rdap_status } : {}),
          ...(domainData.nameservers && domainData.nameservers.length > 0 ? { nameservers: domainData.nameservers } : {}),
        }),
      );
    }
  } finally {
    if (ownedBrowser) await ownedBrowser.close().catch(() => {});
  }

  return enriched;
}
