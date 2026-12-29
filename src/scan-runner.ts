import { existsSync } from "node:fs";
import { join } from "node:path";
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
import type { InfringementItem, Storefront } from "./shared/schema.ts";

export interface RunScanOptions {
  logger: Logger;
  brandsPath?: string;
  findingsPath?: string;
  scanStatusPath?: string;
  rawDir?: string;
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
}

export interface RunScanResult {
  brandsScanned: number;
  incompleteCount: number;
  findingCount: number;
  skippedBrands: number;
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
  incompleteCount: number;
  findingCount: number;
  skippedBrands: number;
}): string {
  const lines = [
    "Scan finished:",
    `  Brands scanned:       ${summary.brandsScanned}`,
    `  Incomplete brands:    ${summary.incompleteCount}`,
    `  Findings:             ${summary.findingCount}`,
    `  Skipped brands rows:  ${summary.skippedBrands}`,
  ];
  if (summary.skippedBrands > 0) {
    lines.push(
      `WARNING: ${summary.skippedBrands} brands.csv row(s) skipped as invalid, not included in scan`,
    );
  }
  return lines.join("\n");
}

export async function runScan(options: RunScanOptions): Promise<RunScanResult> {
  const {
    logger,
    brandsPath = join("data", "brands.csv"),
    findingsPath = join("data", "output", "findings.csv"),
    scanStatusPath = join("data", "output", "scan_status.json"),
    rawDir = join("data", "raw"),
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
  } = options;

  // 1. Validate all existing input/output files BEFORE any API call or write
  if (!existsSync(brandsPath)) {
    throw new Error(`Brands CSV not found: ${brandsPath}`);
  }

  const { brands, skipped: skippedBrands } = readBrandsCsv(brandsPath, logger);
  if (brands.length === 0) {
    throw new Error(
      `No valid brands found in ${brandsPath} (${skippedBrands} row(s) skipped)`,
    );
  }

  const existingFindings: InfringementItem[] = existsSync(findingsPath)
    ? readFindingsCsv(findingsPath)
    : [];
  const existingStatuses: ScanStatusFile = existsSync(scanStatusPath)
    ? readScanStatus(scanStatusPath)
    : {};

  // 2. Run brands one at a time through searchItunesForBrand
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
  const nextStatuses: ScanStatusFile = {};
  const itunesFailedBrands = new Set<string>();

  for (const brand of brands) {
    let itunesFailed = false;
    try {
      const itunesResult = await searchItunesFn(brand, itunesOptions);
      freshFindings.push(...itunesResult.findings);
      if (itunesResult.failures.length > 0) {
        itunesFailed = true;
      }
    } catch (err) {
      itunesFailed = true;
      logger.error("Unexpected error while scanning brand", {
        brand_id: brand.brand_id,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    if (itunesFailed) {
      itunesFailedBrands.add(brand.brand_id);
    }

    const status = "incomplete" as const;
    const reason = itunesFailed
      ? "itunes_failed; meta_not_scanned"
      : "meta_not_scanned";

    const prevStatus = existingStatuses[brand.brand_id];
    const scannedAt =
      prevStatus && prevStatus.status === status && prevStatus.reason === reason
        ? prevStatus.scanned_at
        : new Date(nowFn()).toISOString();

    nextStatuses[brand.brand_id] = {
      status,
      reason,
      scanned_at: scannedAt,
    };
  }

  // 3. Carry over existing rows per source when not found again:
  //    - unknown brand_id (not in current brands.csv): always carry over
  //    - meta_ad: always carry over (Meta is not scanned yet)
  //    - app_store: carry over only if iTunes failed or threw for that brand
  //    Reviewed rows and manual data are always preserved by mergeFindings.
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

    if (prev.type === "meta_ad") {
      incomingFindings.push(prev);
    } else if (prev.type === "app_store" && itunesFailedBrands.has(prev.brand_id)) {
      incomingFindings.push(prev);
    }
  }

  // 4. Write findings.csv first, then scan_status.json
  const mergedFindings = mergeAndWriteFindingsCsv(
    findingsPath,
    incomingFindings,
  );
  writeScanStatus(scanStatusPath, nextStatuses);

  const incompleteCount = Object.values(nextStatuses).filter(
    (entry) => entry.status === "incomplete",
  ).length;

  const outputText = formatScanOutput({
    brandsScanned: brands.length,
    incompleteCount,
    findingCount: mergedFindings.length,
    skippedBrands,
  });

  return {
    brandsScanned: brands.length,
    incompleteCount,
    findingCount: mergedFindings.length,
    skippedBrands,
    findings: mergedFindings,
    scanStatuses: nextStatuses,
    findingsPath,
    scanStatusPath,
    outputText,
  };
}
