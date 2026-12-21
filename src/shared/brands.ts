import { readFileSync } from "node:fs";
import { parseCsvRecords } from "./csv.ts";
import type { Logger } from "./logger.ts";
import { BRANDS_CSV_COLUMNS, BrandSchema, type Brand } from "./schema.ts";

export interface ReadBrandsResult {
  brands: Brand[];
  skipped: number;
  totalRows: number;
}

function validateHeaders(headers: string[], sourceLabel: string): void {
  const expectedSet = new Set<string>(BRANDS_CSV_COLUMNS);
  const seen = new Set<string>();
  const duplicateHeaders: string[] = [];
  const unknownHeaders: string[] = [];

  for (const header of headers) {
    if (seen.has(header)) {
      duplicateHeaders.push(header);
    }
    seen.add(header);
    if (!expectedSet.has(header)) {
      unknownHeaders.push(header);
    }
  }

  const missingHeaders = BRANDS_CSV_COLUMNS.filter((col) => !seen.has(col));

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

export function parseBrandsCsvContent(
  content: string,
  logger: Logger,
  sourceLabel = "brands.csv",
): ReadBrandsResult {
  const records = parseCsvRecords(content);
  if (records.length === 0) {
    throw new Error(
      `Invalid CSV header in ${sourceLabel}: file is empty (missing columns: ${BRANDS_CSV_COLUMNS.join(", ")})`,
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

  const brands: Brand[] = [];
  const seenBrandIds = new Set<string>();
  let skipped = 0;
  let totalRows = 0;

  for (let i = 1; i < records.length; i++) {
    const record = records[i]!;
    totalRows += 1;

    if (!record.ok) {
      skipped += 1;
      logger.warn("Skipping malformed CSV row", {
        source: sourceLabel,
        row: record.rowNumber,
        reason: record.error,
      });
      continue;
    }

    if (record.fields.length !== headers.length) {
      skipped += 1;
      logger.warn("Skipping CSV row with wrong column count", {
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

    const result = BrandSchema.safeParse(rawRecord);
    if (!result.success) {
      skipped += 1;
      logger.warn("Skipping invalid brand row", {
        source: sourceLabel,
        row: record.rowNumber,
        brand_id: rawRecord.brand_id?.trim() || undefined,
        issues: result.error.issues.map(
          (issue) => `${issue.path.join(".") || "row"}: ${issue.message}`,
        ),
      });
      continue;
    }

    const brand = result.data;
    if (seenBrandIds.has(brand.brand_id)) {
      skipped += 1;
      logger.warn("Skipping duplicate brand_id", {
        source: sourceLabel,
        row: record.rowNumber,
        brand_id: brand.brand_id,
      });
      continue;
    }

    seenBrandIds.add(brand.brand_id);

    if (brand.official_fb_page_ids.length === 0) {
      logger.warn("Brand has empty official_fb_page_ids (row kept)", {
        source: sourceLabel,
        row: record.rowNumber,
        brand_id: brand.brand_id,
      });
    }

    if (brand.segment === "app" && !brand.official_developer_id) {
      logger.warn("App brand has no official_developer_id (row kept)", {
        source: sourceLabel,
        row: record.rowNumber,
        brand_id: brand.brand_id,
      });
    }

    brands.push(brand);
  }

  return { brands, skipped, totalRows };
}

export function readBrandsCsv(
  filePath: string,
  logger: Logger,
): ReadBrandsResult {
  const content = readFileSync(filePath, "utf8");
  return parseBrandsCsvContent(content, logger, filePath);
}
