import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  captureLandingSites,
  createSiteCaptureSession,
  type CaptureOptions,
} from "./capture.ts";
import {
  mergeAndWriteFindingsCsv,
  readFindingsCsv,
} from "./findings-csv.ts";
import {
  createItunesRateLimiter,
  searchItunesForBrand,
  type ClearTimeoutLike,
  type FetchLike,
  type ItunesRateLimiter,
  type ItunesSearchOptions,
  type SetTimeoutLike,
} from "./itunes.ts";
import {
  readScanStatus,
  writeScanStatus,
  type ScanStatusFile,
} from "./scan-status.ts";
import { readBrandsCsv } from "./shared/brands.ts";
import type { Logger } from "./shared/logger.ts";
import {
  InfringementItemSchema,
  type FakeShopInfringementItem,
  type InfringementItem,
  type Storefront,
} from "./shared/schema.ts";
import { readShopsCsv } from "./shops.ts";

export interface RunScanOptions {
  logger: Logger;
  brandsPath?: string;
  shopsPath?: string;
  findingsPath?: string;
  scanStatusPath?: string;
  rawDir?: string;
  screenshotsDir?: string;
  storefronts?: readonly Storefront[];
  rateLimiter?: ItunesRateLimiter;
  fetchFn?: FetchLike;
  sleepFn?: (ms: number) => Promise<void>;
  nowFn?: () => number;
  setTimeoutFn?: SetTimeoutLike;
  clearTimeoutFn?: ClearTimeoutLike;
  minIntervalMs?: number;
  baseBackoffMs?: number;
  timeoutMs?: number;
  maxAttempts?: number;
  searchItunesFn?: typeof searchItunesForBrand;
  captureLandingSitesFn?: typeof captureLandingSites;
  captureOptions?: Omit<
    CaptureOptions,
    "logger" | "rawDir" | "screenshotsDir" | "nowFn" | "session"
  >;
}

export interface RunScanResult {
  brandsScanned: number;
  completeCount: number;
  incompleteCount: number;
  findingCount: number;
  skippedBrands: number;
  skippedShops: number;
  unmatchedShopRows: number;
  findings: InfringementItem[];
  scanStatuses: ScanStatusFile;
  findingsPath: string;
  scanStatusPath: string;
  outputText: string;
}

function findingKey(item: InfringementItem): string {
  return `${item.brand_id}\0${item.finding_id}`;
}

export function formatScanOutput(summary: {
  brandsScanned: number;
  completeCount: number;
  incompleteCount: number;
  findingCount: number;
  skippedBrands: number;
  skippedShops: number;
  unmatchedShopRows: number;
}): string {
  const lines = [
    "Scan finished:",
    `  Brands scanned:       ${summary.brandsScanned} (${summary.completeCount} complete, ${summary.incompleteCount} incomplete)`,
    `  Findings:             ${summary.findingCount}`,
    `  Skipped brands rows:  ${summary.skippedBrands}`,
    `  Skipped shops rows:   ${summary.skippedShops}`,
  ];
  if (summary.skippedBrands > 0) {
    lines.push(
      `WARNING: ${summary.skippedBrands} brands.csv row(s) skipped as invalid, not included in scan`,
    );
  }
  if (summary.unmatchedShopRows > 0) {
    lines.push(
      `WARNING: ${summary.unmatchedShopRows} shops.csv row(s) could not be matched to a brand`,
    );
  } else if (summary.skippedShops > 0) {
    lines.push(
      `WARNING: ${summary.skippedShops} shops.csv row(s) skipped as invalid, affected brand(s) marked incomplete`,
    );
  }
  return lines.join("\n");
}

export async function runScan(options: RunScanOptions): Promise<RunScanResult> {
  const {
    logger,
    brandsPath = join("data", "brands.csv"),
    shopsPath = join("data", "shops.csv"),
    findingsPath = join("data", "output", "findings.csv"),
    scanStatusPath = join("data", "output", "scan_status.json"),
    rawDir = join("data", "raw"),
    screenshotsDir = "screenshots",
    storefronts,
    rateLimiter = createItunesRateLimiter(),
    fetchFn,
    sleepFn,
    nowFn = () => Date.now(),
    setTimeoutFn,
    clearTimeoutFn,
    minIntervalMs,
    baseBackoffMs,
    timeoutMs,
    maxAttempts,
    searchItunesFn = searchItunesForBrand,
    captureLandingSitesFn = captureLandingSites,
    captureOptions,
  } = options;

  // 1. Validate all input/existing files BEFORE any network call, capture, or write
  if (!existsSync(brandsPath)) {
    throw new Error(`Brands CSV not found: ${brandsPath}`);
  }

  const { brands, skipped: skippedBrands } = readBrandsCsv(brandsPath, logger);
  if (brands.length === 0) {
    throw new Error(
      `No valid brands found in ${brandsPath} (${skippedBrands} row(s) skipped)`,
    );
  }

  if (!existsSync(shopsPath)) {
    throw new Error(`Shops CSV not found: ${shopsPath}`);
  }

  const {
    findings: shopInputs,
    skipped: skippedShops,
    skippedByBrand,
    unmatchedSkipped: unmatchedShopRows,
  } = readShopsCsv(shopsPath, brands, logger, { nowFn });

  const existingFindings: InfringementItem[] = existsSync(findingsPath)
    ? readFindingsCsv(findingsPath)
    : [];
  const existingStatusFile: ScanStatusFile = existsSync(scanStatusPath)
    ? readScanStatus(scanStatusPath)
    : { unmatched_shop_rows: 0, brands: {} };

  // 2. Capture shops and run App Store search one brand at a time
  const shopsByBrand = new Map<string, FakeShopInfringementItem[]>();
  for (const shop of shopInputs) {
    const list = shopsByBrand.get(shop.brand_id);
    if (list) list.push(shop);
    else shopsByBrand.set(shop.brand_id, [shop]);
  }

  const captureSession = createSiteCaptureSession();
  const itunesOptions: ItunesSearchOptions = {
    logger,
    rawDir,
    rateLimiter,
    nowFn,
    ...(storefronts !== undefined ? { storefronts } : {}),
    ...(fetchFn !== undefined ? { fetchFn } : {}),
    ...(sleepFn !== undefined ? { sleepFn } : {}),
    ...(setTimeoutFn !== undefined ? { setTimeoutFn } : {}),
    ...(clearTimeoutFn !== undefined ? { clearTimeoutFn } : {}),
    ...(minIntervalMs !== undefined ? { minIntervalMs } : {}),
    ...(baseBackoffMs !== undefined ? { baseBackoffMs } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(maxAttempts !== undefined ? { maxAttempts } : {}),
  };

  const freshFindings: InfringementItem[] = [];
  const nextBrandStatuses: ScanStatusFile["brands"] = {};
  const itunesFailedBrands = new Set<string>();

  for (const brand of brands) {
    const brandShops = shopsByBrand.get(brand.brand_id) ?? [];
    for (const shop of brandShops) {
      try {
        const captured = await captureLandingSitesFn(
          [shop],
          brand.official_domains,
          {
            logger,
            rawDir,
            screenshotsDir,
            nowFn,
            session: captureSession,
            ...captureOptions,
          },
        );
        if (captured.length > 0) {
          freshFindings.push(...captured);
        } else {
          freshFindings.push(shop);
        }
      } catch (err) {
        logger.error("Unexpected error while capturing shop", {
          brand_id: brand.brand_id,
          finding_id: shop.finding_id,
          shop_url: shop.shop_url,
          error: err instanceof Error ? err.message : String(err),
        });
        freshFindings.push(
          InfringementItemSchema.parse({
            ...shop,
            capture_error: "capture_failed",
          }),
        );
      }
    }

    let itunesFailed = false;
    try {
      const itunesResult = await searchItunesFn(brand, itunesOptions);
      freshFindings.push(...itunesResult.findings);
      if (itunesResult.failures.length > 0) {
        itunesFailed = true;
      }
    } catch (err) {
      itunesFailed = true;
      logger.error("Unexpected error while scanning App Store for brand", {
        brand_id: brand.brand_id,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    if (itunesFailed) {
      itunesFailedBrands.add(brand.brand_id);
    }

    const hasSkippedShopRows = (skippedByBrand[brand.brand_id] ?? 0) > 0;
    const status =
      brand.shop_search_done && !hasSkippedShopRows ? "complete" : "incomplete";
    const reasonParts: string[] = [];
    if (itunesFailed) reasonParts.push("itunes_failed");
    if (!brand.shop_search_done) reasonParts.push("shop_search_not_done");
    if (hasSkippedShopRows) reasonParts.push("shop_rows_skipped");
    const reason = reasonParts.join("; ");

    const prevStatus = existingStatusFile.brands[brand.brand_id];
    const scannedAt =
      prevStatus && prevStatus.status === status && prevStatus.reason === reason
        ? prevStatus.scanned_at
        : new Date(nowFn()).toISOString();

    nextBrandStatuses[brand.brand_id] = {
      status,
      reason,
      scanned_at: scannedAt,
    };
  }

  // 3. Carry over existing rows not found again:
  //    - unknown brand_id (not in current brands.csv): always carry over
  //    - app_store: carry over only if iTunes failed or threw for that brand
  //    - fake_shop: unreviewed rows removed from shops.csv are dropped; reviewed rows survive via mergeFindings
  const currentBrandIds = new Set(brands.map((b) => b.brand_id));
  const freshKeys = new Set(freshFindings.map(findingKey));
  const incomingFindings: InfringementItem[] = [...freshFindings];

  for (const prev of existingFindings) {
    const key = findingKey(prev);
    if (freshKeys.has(key)) continue;

    if (!currentBrandIds.has(prev.brand_id)) {
      incomingFindings.push(prev);
      continue;
    }

    if (prev.type === "app_store" && itunesFailedBrands.has(prev.brand_id)) {
      incomingFindings.push(prev);
    }
  }

  // 4. Write findings.csv first, then scan_status.json
  const nextStatusFile: ScanStatusFile = {
    unmatched_shop_rows: unmatchedShopRows,
    brands: nextBrandStatuses,
  };
  const mergedFindings = mergeAndWriteFindingsCsv(
    findingsPath,
    incomingFindings,
  );
  writeScanStatus(scanStatusPath, nextStatusFile);

  const completeCount = Object.values(nextBrandStatuses).filter(
    (entry) => entry.status === "complete",
  ).length;
  const incompleteCount = brands.length - completeCount;

  const outputText = formatScanOutput({
    brandsScanned: brands.length,
    completeCount,
    incompleteCount,
    findingCount: mergedFindings.length,
    skippedBrands,
    skippedShops,
    unmatchedShopRows,
  });

  return {
    brandsScanned: brands.length,
    completeCount,
    incompleteCount,
    findingCount: mergedFindings.length,
    skippedBrands,
    skippedShops,
    unmatchedShopRows,
    findings: mergedFindings,
    scanStatuses: nextStatusFile,
    findingsPath,
    scanStatusPath,
    outputText,
  };
}
