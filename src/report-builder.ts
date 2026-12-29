import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { readFindingsCsv } from "./findings-csv.ts";
import { readScanStatus } from "./scan-status.ts";
import { readBrandsCsv } from "./shared/brands.ts";
import type { Logger } from "./shared/logger.ts";
import {
  BrandReportSchema,
  type BrandReport,
  type InfringementItem,
} from "./shared/schema.ts";
import {
  serializeSummaryCsv,
  summarizeScan,
  type ScanSummary,
} from "./summary.ts";

const LOCK_ERROR_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);

export interface BuildReportsOptions {
  logger: Logger;
  brandsPath?: string;
  findingsPath?: string;
  scanStatusPath?: string;
  reportsDir?: string;
  summaryCsvPath?: string;
  baseDir?: string;
  nowFn?: () => number;
  randomBytesFn?: (size: number) => Buffer;
}

export interface BuildReportsResult {
  reports: BrandReport[];
  writtenPaths: string[];
  deletedPaths: string[];
  summaryCsvPath: string;
  summary: ScanSummary;
  skippedBrands: number;
  outputText: string;
}

interface ExistingBrandReport {
  path: string;
  rawText: string;
  report: BrandReport;
}

function writeFileAtomically(filePath: string, content: string): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(
    dir,
    `.${basename(filePath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );

  try {
    writeFileSync(tmpPath, content, "utf8");
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort cleanup
    }
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code && LOCK_ERROR_CODES.has(code)) {
      throw new Error(
        `Cannot write ${filePath}: file is locked by another program (close it and retry) [${code}]`,
      );
    }
    throw err;
  }
}

function scanExistingReports(
  reportsDir: string,
  logger: Logger,
): Map<string, ExistingBrandReport[]> {
  const byBrand = new Map<string, ExistingBrandReport[]>();
  if (!existsSync(reportsDir)) return byBrand;

  const entries = readdirSync(reportsDir).sort();
  for (const entry of entries) {
    const fullPath = join(reportsDir, entry);
    let isFile = false;
    try {
      isFile = statSync(fullPath).isFile();
    } catch {
      isFile = false;
    }

    if (!isFile || !entry.toLowerCase().endsWith(".json")) {
      logger.warn("Leaving unrelated file untouched in reports directory", {
        file: entry,
      });
      continue;
    }

    let rawText: string;
    let parsedJson: unknown;
    try {
      rawText = readFileSync(fullPath, "utf8");
      parsedJson = JSON.parse(rawText);
    } catch (err) {
      logger.warn("Leaving unreadable or non-JSON file untouched in reports directory", {
        file: entry,
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    const validated = BrandReportSchema.safeParse(parsedJson);
    if (!validated.success) {
      logger.warn("Leaving non-BrandReport JSON file untouched in reports directory", {
        file: entry,
      });
      continue;
    }

    const record: ExistingBrandReport = {
      path: fullPath,
      rawText,
      report: validated.data,
    };
    const list = byBrand.get(validated.data.brand_id);
    if (list) {
      list.push(record);
    } else {
      byBrand.set(validated.data.brand_id, [record]);
    }
  }

  return byBrand;
}

function warnMissingAdScreenshots(
  findings: readonly InfringementItem[],
  baseDir: string,
  logger: Logger,
): void {
  for (const item of findings) {
    if (item.type !== "meta_ad") continue;
    if (!item.ad_screenshot_path) {
      logger.warn("Confirmed ad has no ad_screenshot_path", {
        brand_id: item.brand_id,
        finding_id: item.finding_id,
      });
      continue;
    }
    const resolvedPath = isAbsolute(item.ad_screenshot_path)
      ? item.ad_screenshot_path
      : resolve(baseDir, item.ad_screenshot_path);
    if (!existsSync(resolvedPath)) {
      logger.warn("Confirmed ad screenshot file does not exist", {
        brand_id: item.brand_id,
        finding_id: item.finding_id,
        ad_screenshot_path: item.ad_screenshot_path,
      });
    }
  }
}

export function formatReportOutput(
  summary: ScanSummary,
  skippedBrandRows = 0,
): string {
  const lines: string[] = [];

  if (skippedBrandRows > 0) {
    lines.push(
      `WARNING: ${skippedBrandRows} brands.csv row(s) skipped as invalid, not included in any number`,
    );
  }

  if (summary.provisional) {
    lines.push(
      `PROVISIONAL (${summary.provisional_unreviewed_count} High/Medium/app finding(s) still unreviewed)`,
    );
  }

  lines.push("Deciding numbers (complete brands only):");
  lines.push(
    `  DTC brands with confirmed ad with SE reach: ${summary.deciding.dtc_confirmed_ad_with_reach.display}`,
  );
  if (summary.deciding.dtc_confirmed_ad_reach_unknown_only > 0) {
    lines.push(
      `    + ${summary.deciding.dtc_confirmed_ad_reach_unknown_only} brand(s) with confirmed ads but unknown SE reach (not counted above)`,
    );
  }
  lines.push(
    `  App brands with confirmed ad with EU reach: ${summary.deciding.app_confirmed_ad_with_reach.display}`,
  );
  if (summary.deciding.app_confirmed_ad_reach_unknown_only > 0) {
    lines.push(
      `    + ${summary.deciding.app_confirmed_ad_reach_unknown_only} brand(s) with confirmed ads but unknown EU reach (not counted above)`,
    );
  }
  lines.push(
    `  App brands with confirmed App Store clone:  ${summary.deciding.app_confirmed_clone.display}`,
  );
  lines.push(`Note: ${summary.reach_note}`);

  if (summary.incomplete_brands.length === 0) {
    lines.push("Incomplete brands: none");
  } else {
    lines.push(`Incomplete brands (${summary.incomplete_brands.length}):`);
    for (const b of summary.incomplete_brands) {
      lines.push(`  - ${b.brand_id} (${b.segment}): ${b.incomplete_reason}`);
    }
  }

  return lines.join("\n");
}

export function buildReports(options: BuildReportsOptions): BuildReportsResult {
  const {
    logger,
    brandsPath = join("data", "brands.csv"),
    findingsPath = join("data", "output", "findings.csv"),
    scanStatusPath = join("data", "output", "scan_status.json"),
    reportsDir = join("data", "reports"),
    summaryCsvPath = join("data", "output", "brand_summary.csv"),
    baseDir = process.cwd(),
    nowFn = () => Date.now(),
    randomBytesFn = randomBytes,
  } = options;

  // 1. Validate all input files BEFORE writing or deleting anything
  if (!existsSync(brandsPath)) {
    throw new Error(`Brands CSV not found: ${brandsPath}`);
  }
  if (!existsSync(findingsPath)) {
    throw new Error(`Findings CSV not found: ${findingsPath}`);
  }
  if (!existsSync(scanStatusPath)) {
    throw new Error(`Scan status file not found: ${scanStatusPath}`);
  }

  const { brands, skipped: skippedBrands } = readBrandsCsv(brandsPath, logger);
  if (brands.length === 0) {
    throw new Error(
      `No valid brands found in ${brandsPath} (${skippedBrands} row(s) skipped)`,
    );
  }
  const findings = readFindingsCsv(findingsPath);
  const scanStatuses = readScanStatus(scanStatusPath);

  // 2. Inspect existing files in reportsDir (leave unrelated files alone and log them)
  const existingByBrand = scanExistingReports(reportsDir, logger);

  // 3. Build & validate ALL reports and summary in memory before touching disk
  const nowIso = new Date(nowFn()).toISOString();
  const brandIds = new Set(brands.map((b) => b.brand_id));
  for (const item of findings) {
    if (item.verdict === "confirmed" && !brandIds.has(item.brand_id)) {
      logger.warn("Confirmed finding references brand_id not in brands.csv", {
        brand_id: item.brand_id,
        finding_id: item.finding_id,
      });
    }
  }

  const plannedWrites: Array<{ path: string; content: string; report: BrandReport }> = [];
  const plannedDeletes: string[] = [];
  const finalReports: BrandReport[] = [];

  for (const brand of brands) {
    const confirmed = findings.filter(
      (f) => f.brand_id === brand.brand_id && f.verdict === "confirmed",
    );
    const existingList = existingByBrand.get(brand.brand_id) ?? [];

    if (confirmed.length === 0) {
      // Delete only valid BrandReport files for this brand
      for (const old of existingList) {
        plannedDeletes.push(old.path);
      }
      continue;
    }

    const primaryExisting = existingList[0];
    const reportId =
      primaryExisting?.report.report_id ??
      `${brand.brand_id}-${randomBytesFn(16).toString("base64url")}`;

    const unchanged =
      primaryExisting !== undefined &&
      primaryExisting.report.brand_name === brand.brand_name &&
      primaryExisting.report.segment === brand.segment &&
      JSON.stringify(primaryExisting.report.findings) === JSON.stringify(confirmed);

    const generatedAt = unchanged ? primaryExisting.report.generated_at : nowIso;

    const report = BrandReportSchema.parse({
      report_id: reportId,
      brand_id: brand.brand_id,
      brand_name: brand.brand_name,
      segment: brand.segment,
      generated_at: generatedAt,
      findings: confirmed,
    });

    const targetPath = join(reportsDir, `${report.report_id}.json`);
    const serialized = `${JSON.stringify(report, null, 2)}\n`;

    finalReports.push(report);
    if (!primaryExisting || primaryExisting.path !== targetPath || primaryExisting.rawText !== serialized) {
      plannedWrites.push({ path: targetPath, content: serialized, report });
    }

    // Remove any duplicate/renamed valid BrandReport files for this brand
    for (const old of existingList) {
      if (old.path !== targetPath) {
        plannedDeletes.push(old.path);
      }
    }
  }

  const summary = summarizeScan(brands, findings, scanStatuses);
  const summaryCsvContent = serializeSummaryCsv(summary.brands);
  const outputText = formatReportOutput(summary, skippedBrands);

  // 4. Everything is validated — write brand_summary.csv first so a locked/unwritable summary leaves reports untouched
  writeFileAtomically(summaryCsvPath, summaryCsvContent);

  for (const report of finalReports) {
    warnMissingAdScreenshots(report.findings, baseDir, logger);
  }

  const writtenPaths: string[] = [];
  for (const w of plannedWrites) {
    writeFileAtomically(w.path, w.content);
    writtenPaths.push(w.path);
  }

  const deletedPaths: string[] = [];
  for (const delPath of plannedDeletes) {
    rmSync(delPath, { force: true });
    deletedPaths.push(delPath);
  }

  return {
    reports: finalReports,
    writtenPaths,
    deletedPaths,
    summaryCsvPath,
    summary,
    skippedBrands,
    outputText,
  };
}
