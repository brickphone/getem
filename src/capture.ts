import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import {
  canonicalSiteKey,
  classifyCaptureError,
  detectPaymentHints,
  detectPlatformHints,
  extractCaseDomain,
  hostFromUrl,
  isMetaHost,
  isPublicHostname,
  normalizeHost,
  normalizeUrlForCompare,
  pickCaptureError,
  resolveTargetUrl,
  type CaptureErrorCode,
} from "./site-rules.ts";

export {
  canonicalSiteKey,
  classifyCaptureError,
  detectPaymentHints,
  detectPlatformHints,
  extractCaseDomain,
  isManualOnlyHost,
  isMetaHost,
  isPublicHostname,
  normalizeUrlForCompare,
  pickCaptureError,
  resolveTargetUrl,
  type CaptureErrorCode,
  type FakeShopItem,
  type MetaAdItem,
  type TargetUrlResolution,
} from "./site-rules.ts";

export const SITE_CAPTURE_TIMEOUT_MS = 30_000;
export const SCREENSHOT_TIMEOUT_MS = 15_000;
const POST_LOAD_SETTLE_MS = 50;

export interface CachedSiteCapture {
  hostname: string;
  requested_url: string;
  captured_at: string;
  final_url?: string;
  http_status?: number;
  platform_hints?: string[];
  payment_hints?: string[];
  landing_screenshot_path?: string;
  capture_error?: CaptureErrorCode;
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
  screenshotTimeoutMs?: number;
  nowFn?: () => number;
  browser?: Browser;
  session?: SiteCaptureSession;
  rdap?: Omit<DomainLookupOptions, "logger" | "rawDir">;
}

function safeCacheFilename(siteKey: string): string {
  return siteKey.replace(/[^a-z0-9.-]/gi, "_");
}

function readSiteCache(path: string): CachedSiteCapture | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<CachedSiteCapture>;
    if (
      typeof parsed.hostname === "string" &&
      typeof parsed.requested_url === "string" &&
      typeof parsed.captured_at === "string"
    ) {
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

function removeFileQuietly(path: string): void {
  try {
    if (existsSync(path)) rmSync(path, { force: true });
  } catch {
    // Best-effort cleanup
  }
}

async function loadSiteOnce(
  browser: Browser,
  targetUrl: string,
  siteKey: string,
  screenshotPath: string,
  options: {
    logger: Logger;
    allowPrivateHosts: boolean;
    timeoutMs: number;
    screenshotTimeoutMs: number;
    capturedAt: string;
  },
): Promise<CachedSiteCapture> {
  const { logger, allowPrivateHosts, timeoutMs, screenshotTimeoutMs, capturedAt } = options;
  let context: Awaited<ReturnType<Browser["newContext"]>> | undefined;
  let redirectedToMeta = false;
  let downloadBlocked = false;
  let mainPageResponded = false;
  let mainHttpStatus: number | undefined;
  const mainHeaders: Record<string, string> = {};
  const observedUrls: string[] = [];

  const metaError = (): CachedSiteCapture => {
    removeFileQuietly(screenshotPath);
    logger.warn("Stopped site capture: redirect to Meta host", { hostname: siteKey });
    return {
      hostname: siteKey,
      requested_url: targetUrl,
      captured_at: capturedAt,
      capture_error: "redirect_to_meta",
    };
  };

  try {
    context = await browser.newContext({ acceptDownloads: false });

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
      if (!res.request().isNavigationRequest()) return;
      const status = res.status();
      if (status >= 300 && status < 400) {
        const loc = res.headers()["location"];
        if (loc) {
          try {
            if (isMetaHost(normalizeHost(new URL(loc, res.url()).hostname))) {
              redirectedToMeta = true;
              page.close().catch(() => {});
            }
          } catch {
            // Ignore malformed Location header
          }
        }
        return;
      }
      if (res.frame() === page.mainFrame()) {
        mainPageResponded = true;
        mainHttpStatus = status;
        for (const [k, v] of Object.entries(res.headers())) {
          mainHeaders[k.toLowerCase()] = v;
        }
      }
    });
    page.on("request", (req) => {
      if (req.isNavigationRequest() && isMetaHost(hostFromUrl(req.url()))) {
        redirectedToMeta = true;
        page.close().catch(() => {});
      }
    });

    const errorCodes: CaptureErrorCode[] = [];
    try {
      const response = await page.goto(targetUrl, { waitUntil: "load", timeout: timeoutMs });
      if (response) {
        mainPageResponded = true;
        mainHttpStatus = response.status();
        for (const [k, v] of Object.entries(response.headers())) {
          mainHeaders[k.toLowerCase()] = v;
        }
      }
    } catch (err) {
      if (redirectedToMeta) return metaError();
      const code = classifyCaptureError(err);
      const detail = err instanceof Error ? err.message : String(err);
      if (downloadBlocked || code === "download_blocked") {
        logger.warn("Stopped site capture: download refused", { hostname: siteKey, detail });
        return {
          hostname: siteKey,
          requested_url: targetUrl,
          captured_at: capturedAt,
          capture_error: "download_blocked",
        };
      }
      if (code === "load_timeout" && mainPageResponded) {
        logger.warn("Site load timed out after main response; capturing partial load", {
          hostname: siteKey,
          detail,
        });
        errorCodes.push("load_timeout");
      } else {
        logger.warn("Site capture failed", { hostname: siteKey, code, detail });
        return {
          hostname: siteKey,
          requested_url: targetUrl,
          captured_at: capturedAt,
          capture_error: code,
        };
      }
    }

    if (!redirectedToMeta && !page.isClosed()) {
      await page.waitForTimeout(POST_LOAD_SETTLE_MS).catch(() => {});
    }

    const finalUrl = page.isClosed() ? "" : page.url();
    if (redirectedToMeta || isMetaHost(hostFromUrl(finalUrl))) return metaError();
    if (downloadBlocked) {
      logger.warn("Stopped site capture: download refused", { hostname: siteKey });
      return {
        hostname: siteKey,
        requested_url: targetUrl,
        captured_at: capturedAt,
        capture_error: "download_blocked",
      };
    }

    let html = "";
    try {
      html = await page.content();
    } catch (err) {
      if (redirectedToMeta) return metaError();
      logger.warn("Failed reading page content", {
        hostname: siteKey,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
    if (redirectedToMeta || isMetaHost(hostFromUrl(page.isClosed() ? "" : page.url()))) {
      return metaError();
    }

    const hintSignals = {
      html,
      headers: mainHeaders,
      urls: observedUrls,
      finalUrl,
    };
    const platformHints = detectPlatformHints(hintSignals);
    const paymentHints = detectPaymentHints(hintSignals);

    let screenshotSaved = false;
    mkdirSync(dirname(screenshotPath), { recursive: true });
    try {
      await page.screenshot({ path: screenshotPath, fullPage: true, timeout: screenshotTimeoutMs });
      screenshotSaved = true;
    } catch (fullErr) {
      if (redirectedToMeta) return metaError();
      logger.warn("Full-page screenshot failed; retrying viewport screenshot", {
        hostname: siteKey,
        detail: fullErr instanceof Error ? fullErr.message : String(fullErr),
      });
      try {
        await page.screenshot({ path: screenshotPath, fullPage: false, timeout: screenshotTimeoutMs });
        screenshotSaved = true;
        errorCodes.push("screenshot_partial");
      } catch (vpErr) {
        if (redirectedToMeta) return metaError();
        removeFileQuietly(screenshotPath);
        logger.warn("Viewport screenshot fallback failed", {
          hostname: siteKey,
          detail: vpErr instanceof Error ? vpErr.message : String(vpErr),
        });
        errorCodes.push("capture_failed");
      }
    }

    const postShotUrl = page.isClosed() ? finalUrl : page.url();
    if (redirectedToMeta || isMetaHost(hostFromUrl(postShotUrl))) return metaError();

    const safeFinalUrl = postShotUrl && postShotUrl !== "about:blank" ? postShotUrl : finalUrl;
    const captureError = pickCaptureError(errorCodes);
    return {
      hostname: siteKey,
      requested_url: targetUrl,
      captured_at: capturedAt,
      ...(safeFinalUrl && safeFinalUrl !== "about:blank" ? { final_url: safeFinalUrl } : {}),
      ...(mainHttpStatus !== undefined ? { http_status: mainHttpStatus } : {}),
      ...(platformHints.length > 0 ? { platform_hints: platformHints } : {}),
      ...(paymentHints.length > 0 ? { payment_hints: paymentHints } : {}),
      ...(screenshotSaved ? { landing_screenshot_path: screenshotPath } : {}),
      ...(captureError ? { capture_error: captureError } : {}),
    };
  } catch (err) {
    if (redirectedToMeta) return metaError();
    removeFileQuietly(screenshotPath);
    const code = downloadBlocked ? "download_blocked" : classifyCaptureError(err);
    logger.warn("Unexpected error in loadSiteOnce", {
      hostname: siteKey,
      code,
      detail: err instanceof Error ? err.message : String(err),
    });
    return {
      hostname: siteKey,
      requested_url: targetUrl,
      captured_at: capturedAt,
      capture_error: code,
    };
  } finally {
    await context?.close().catch(() => {});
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
    screenshotTimeoutMs = SCREENSHOT_TIMEOUT_MS,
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
      if (
        item.type !== "fake_shop" &&
        (item.type !== "meta_ad" || (item.severity !== "high" && item.severity !== "medium"))
      ) {
        enriched.push(item);
        continue;
      }

      const resolved = resolveTargetUrl(item, officialDomains, allowPrivateHosts);
      if (!resolved.ok) {
        enriched.push(InfringementItemSchema.parse({ ...item, capture_error: resolved.capture_error }));
        continue;
      }

      const { url: targetUrl, siteKey } = resolved;
      const safeName = safeCacheFilename(siteKey);
      const siteCachePath = join(rawDir, "_sites", `${safeName}.json`);
      const screenshotPath = join(screenshotsDir, "_sites", `${safeName}.png`);

      let capture = session.sites.get(siteKey) ?? readSiteCache(siteCachePath);
      if (!capture) {
        capture = await loadSiteOnce(await getBrowser(), targetUrl, siteKey, screenshotPath, {
          logger,
          allowPrivateHosts,
          timeoutMs,
          screenshotTimeoutMs,
          capturedAt: new Date(nowFn()).toISOString(),
        });
        writeSiteCache(siteCachePath, capture);
      }
      session.sites.set(siteKey, capture);

      let domainData: Awaited<ReturnType<typeof lookupDomainData>> = {};
      try {
        domainData = await lookupDomainData(siteKey, capture.captured_at, { logger, rawDir, ...rdap });
      } catch (err) {
        logger.warn("Domain lookup failed unexpectedly", {
          hostname: siteKey,
          detail: err instanceof Error ? err.message : String(err),
        });
      }

      const rowErrorCodes: CaptureErrorCode[] = [];
      if (capture.final_url) {
        const finalHost = hostFromUrl(capture.final_url);
        if (isOfficialDomain(finalHost, officialDomains)) {
          rowErrorCodes.push("redirect_to_official");
        }
        if (item.type === "fake_shop") {
          const origCase = extractCaseDomain(targetUrl);
          const finalCase = extractCaseDomain(capture.final_url);
          const redirectedDomain =
            origCase && finalCase
              ? finalCase !== origCase
              : finalHost !== "" && canonicalSiteKey(finalHost) !== siteKey;
          if (redirectedDomain) {
            logger.warn("Shop redirected to another domain; keeping original case", {
              finding_id: item.finding_id,
              shop_domain: item.shop_domain,
              requested_url: targetUrl,
              final_url: capture.final_url,
            });
          }
        }
      }
      if (
        capture.landing_screenshot_path &&
        normalizeUrlForCompare(targetUrl) !== normalizeUrlForCompare(capture.requested_url)
      ) {
        rowErrorCodes.push("captured_other_url");
      }
      if (capture.capture_error) rowErrorCodes.push(capture.capture_error);
      const effectiveError = pickCaptureError(rowErrorCodes);

      const sharedFields = {
        ...(capture.final_url ? { final_url: capture.final_url } : {}),
        ...(capture.http_status !== undefined ? { http_status: capture.http_status } : {}),
        ...(capture.platform_hints && capture.platform_hints.length > 0 ? { platform_hints: capture.platform_hints } : {}),
        ...(capture.landing_screenshot_path ? { landing_screenshot_path: capture.landing_screenshot_path } : {}),
        ...(effectiveError ? { capture_error: effectiveError } : {}),
        ...(domainData.registrar ? { registrar: domainData.registrar } : {}),
        ...(domainData.domain_age_days !== undefined ? { domain_age_days: domainData.domain_age_days } : {}),
        ...(domainData.rdap_status ? { rdap_status: domainData.rdap_status } : {}),
        ...(domainData.nameservers && domainData.nameservers.length > 0 ? { nameservers: domainData.nameservers } : {}),
      };

      if (item.type === "fake_shop") {
        enriched.push(
          InfringementItemSchema.parse({
            ...item,
            ...sharedFields,
            ...(capture.payment_hints && capture.payment_hints.length > 0 ? { payment_hints: capture.payment_hints } : {}),
          }),
        );
        continue;
      }

      const validLandingDomain =
        isIP(siteKey) === 0 && DomainSchema.safeParse(siteKey).success
          ? siteKey
          : item.landing_domain;

      enriched.push(
        InfringementItemSchema.parse({
          ...item,
          ...sharedFields,
          ...(validLandingDomain ? { landing_domain: validLandingDomain } : {}),
        }),
      );
    }
  } finally {
    if (ownedBrowser) await ownedBrowser.close().catch(() => {});
  }

  return enriched;
}
