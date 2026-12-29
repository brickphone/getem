import { readFileSync } from "node:fs";
import { isOfficialDomain } from "./domain-match.ts";
import { parseCsvRecords } from "./shared/csv.ts";
import type { Logger } from "./shared/logger.ts";
import {
  FakeShopInfringementItemSchema,
  SafeUrlSchema,
  ShopSourceSchema,
  type Brand,
  type FakeShopInfringementItem,
  type ShopSource,
} from "./shared/schema.ts";
import {
  extractCaseDomain,
  hostFromUrl,
  isManualOnlyHost,
  isMetaHost,
  isPublicHostname,
} from "./site-rules.ts";

export const SHOPS_CSV_COLUMNS = [
  "brand_id",
  "shop_url",
  "source",
  "note",
] as const;

export interface ReadShopsOptions {
  nowFn?: () => number;
  sourceLabel?: string;
}

export interface ReadShopsResult {
  findings: FakeShopInfringementItem[];
  skipped: number;
  totalRows: number;
}

function validateHeaders(headers: string[], sourceLabel: string): void {
  const expectedSet = new Set<string>(SHOPS_CSV_COLUMNS);
  const seen = new Set<string>();
  const duplicateHeaders: string[] = [];
  const unknownHeaders: string[] = [];

  for (const header of headers) {
    if (seen.has(header)) duplicateHeaders.push(header);
    seen.add(header);
    if (!expectedSet.has(header)) unknownHeaders.push(header);
  }

  const missingHeaders = SHOPS_CSV_COLUMNS.filter((col) => !seen.has(col));
  const problems: string[] = [];
  if (missingHeaders.length > 0) {
    problems.push(`missing column(s): ${missingHeaders.join(", ")}`);
  }
  if (unknownHeaders.length > 0) {
    problems.push(`unknown column(s): ${unknownHeaders.join(", ")}`);
  }
  if (duplicateHeaders.length > 0) {
    problems.push(`duplicate column(s): ${duplicateHeaders.join(", ")}`);
  }

  if (problems.length > 0) {
    throw new Error(
      `Invalid CSV header in ${sourceLabel}: ${problems.join("; ")}`,
    );
  }
}

interface GroupedShop {
  brand: Brand;
  caseDomain: string;
  shopUrl: string;
  sources: ShopSource[];
  notes: string[];
}

export function parseShopsCsvContent(
  content: string,
  brands: readonly Brand[],
  logger: Logger,
  options: ReadShopsOptions = {},
): ReadShopsResult {
  const { nowFn = () => Date.now(), sourceLabel = "shops.csv" } = options;
  const records = parseCsvRecords(content);
  if (records.length === 0) {
    throw new Error(
      `Invalid CSV header in ${sourceLabel}: file is empty (missing columns: ${SHOPS_CSV_COLUMNS.join(", ")})`,
    );
  }

  const headerRecord = records[0]!;
  if (!headerRecord.ok) {
    throw new Error(
      `Malformed CSV header in ${sourceLabel} (row ${headerRecord.rowNumber}): ${headerRecord.error}`,
    );
  }

  const headers = headerRecord.fields.map((h) => h.trim());
  validateHeaders(headers, sourceLabel);

  const brandsById = new Map<string, Brand>();
  for (const brand of brands) {
    brandsById.set(brand.brand_id, brand);
  }

  const grouped = new Map<string, GroupedShop>();
  let skipped = 0;
  let totalRows = 0;

  for (let i = 1; i < records.length; i++) {
    const record = records[i]!;
    totalRows += 1;

    if (!record.ok) {
      skipped += 1;
      logger.warn("Skipping malformed shop CSV row", {
        source: sourceLabel,
        row: record.rowNumber,
        reason: record.error,
      });
      continue;
    }

    if (record.fields.length !== headers.length) {
      skipped += 1;
      logger.warn("Skipping shop CSV row with wrong column count", {
        source: sourceLabel,
        row: record.rowNumber,
        expectedColumns: headers.length,
        actualColumns: record.fields.length,
      });
      continue;
    }

    const rawRecord: Record<string, string> = {};
    for (let col = 0; col < headers.length; col++) {
      rawRecord[headers[col]!] = record.fields[col]!;
    }

    const brandId = (rawRecord.brand_id ?? "").trim();
    const brand = brandsById.get(brandId);
    if (!brand) {
      skipped += 1;
      logger.warn("Skipping shop row with unknown brand_id", {
        source: sourceLabel,
        row: record.rowNumber,
        brand_id: brandId || undefined,
      });
      continue;
    }

    const rawSource = (rawRecord.source ?? "").trim();
    const sourceParsed = ShopSourceSchema.safeParse(rawSource);
    if (!sourceParsed.success) {
      skipped += 1;
      logger.warn("Skipping shop row with invalid source", {
        source: sourceLabel,
        row: record.rowNumber,
        brand_id: brandId,
        shop_source: rawSource || undefined,
      });
      continue;
    }

    const rawUrl = (rawRecord.shop_url ?? "").trim();
    const urlParsed = SafeUrlSchema.safeParse(rawUrl);
    if (!urlParsed.success) {
      skipped += 1;
      logger.warn("Skipping shop row with invalid URL", {
        source: sourceLabel,
        row: record.rowNumber,
        brand_id: brandId,
        shop_url: rawUrl || undefined,
      });
      continue;
    }

    const shopUrl = urlParsed.data;
    const hostname = hostFromUrl(shopUrl);
    const caseDomain = extractCaseDomain(shopUrl);

    if (!caseDomain || !isPublicHostname(hostname)) {
      skipped += 1;
      logger.warn("Skipping shop row with invalid or non-public domain", {
        source: sourceLabel,
        row: record.rowNumber,
        brand_id: brandId,
        shop_url: shopUrl,
      });
      continue;
    }

    if (isMetaHost(hostname) || isMetaHost(caseDomain)) {
      skipped += 1;
      logger.warn("Skipping shop row pointing to Meta page", {
        source: sourceLabel,
        row: record.rowNumber,
        brand_id: brandId,
        shop_url: shopUrl,
      });
      continue;
    }

    if (isManualOnlyHost(hostname) || isManualOnlyHost(caseDomain)) {
      skipped += 1;
      logger.warn("Skipping shop row pointing to link shortener or app store", {
        source: sourceLabel,
        row: record.rowNumber,
        brand_id: brandId,
        shop_url: shopUrl,
      });
      continue;
    }

    if (
      isOfficialDomain(hostname, brand.official_domains) ||
      isOfficialDomain(caseDomain, brand.official_domains)
    ) {
      skipped += 1;
      logger.warn("Skipping shop row pointing to official brand domain", {
        source: sourceLabel,
        row: record.rowNumber,
        brand_id: brandId,
        shop_url: shopUrl,
      });
      continue;
    }

    const note = (rawRecord.note ?? "").trim();
    const groupKey = `${brand.brand_id}\0${caseDomain}`;
    const existing = grouped.get(groupKey);
    if (existing) {
      if (!existing.sources.includes(sourceParsed.data)) {
        existing.sources.push(sourceParsed.data);
      }
      if (note && !existing.notes.includes(note)) {
        existing.notes.push(note);
      }
    } else {
      grouped.set(groupKey, {
        brand,
        caseDomain,
        shopUrl,
        sources: [sourceParsed.data],
        notes: note ? [note] : [],
      });
    }
  }

  const detectedAt = new Date(nowFn()).toISOString();
  const findings: FakeShopInfringementItem[] = [];

  for (const entry of grouped.values()) {
    const flagReason =
      entry.notes.length > 0
        ? entry.notes.join("; ")
        : `source:${entry.sources.join(",")}`;

    findings.push(
      FakeShopInfringementItemSchema.parse({
        finding_id: `shop_${entry.caseDomain}`,
        type: "fake_shop",
        brand_id: entry.brand.brand_id,
        segment: entry.brand.segment,
        brand_name: entry.brand.brand_name,
        flag_reason: flagReason,
        review_url: entry.shopUrl,
        detected_at: detectedAt,
        verdict: "",
        shop_url: entry.shopUrl,
        shop_domain: entry.caseDomain,
        sources: entry.sources,
      }),
    );
  }

  return { findings, skipped, totalRows };
}

export function readShopsCsv(
  filePath: string,
  brands: readonly Brand[],
  logger: Logger,
  options: Omit<ReadShopsOptions, "sourceLabel"> = {},
): ReadShopsResult {
  const content = readFileSync(filePath, "utf8");
  return parseShopsCsvContent(content, brands, logger, {
    ...options,
    sourceLabel: filePath,
  });
}
