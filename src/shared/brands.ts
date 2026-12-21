import { readFileSync } from "node:fs";
import type { Logger } from "./logger.ts";
import { BRANDS_CSV_COLUMNS, BrandSchema, type Brand } from "./schema.ts";

export interface ReadBrandsResult {
  brands: Brand[];
  skipped: number;
  totalRows: number;
}

interface ParsedCsvLine {
  ok: true;
  fields: string[];
}

interface FailedCsvLine {
  ok: false;
  error: string;
}

/**
 * Parse a single RFC-4180 CSV line (preserving UTF-8 characters such as å/ä/ö).
 * Fails cleanly if a quoted field is unclosed or has trailing characters after a closing quote.
 */
function parseCsvLine(line: string): ParsedCsvLine | FailedCsvLine {
  const fields: string[] = [];
  let current = "";
  let inQuotes = false;
  let i = 0;

  while (i < line.length) {
    const ch = line[i];

    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i += 1;
        if (i < line.length && line[i] !== ",") {
          return {
            ok: false,
            error: `Unexpected character "${line[i]}" after closing quote`,
          };
        }
        continue;
      }
      current += ch;
      i += 1;
      continue;
    }

    if (ch === ",") {
      fields.push(current);
      current = "";
      i += 1;
      continue;
    }

    if (ch === '"') {
      if (current.length > 0) {
        return {
          ok: false,
          error: "Unexpected quote inside unquoted field",
        };
      }
      inQuotes = true;
      i += 1;
      continue;
    }

    current += ch;
    i += 1;
  }

  if (inQuotes) {
    return { ok: false, error: "Unclosed quoted field" };
  }

  fields.push(current);
  return { ok: true, fields };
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
  // Strip UTF-8 BOM if present
  const normalized = content.replace(/^\uFEFF/, "");
  const rawLines = normalized.split(/\r?\n/);

  let headerIdx = -1;
  for (let i = 0; i < rawLines.length; i++) {
    if (rawLines[i]!.trim().length > 0) {
      headerIdx = i;
      break;
    }
  }

  if (headerIdx === -1) {
    throw new Error(
      `Invalid CSV header in ${sourceLabel}: file is empty (missing columns: ${BRANDS_CSV_COLUMNS.join(", ")})`,
    );
  }

  const parsedHeader = parseCsvLine(rawLines[headerIdx]!);
  if (!parsedHeader.ok) {
    throw new Error(
      `Malformed CSV header in ${sourceLabel} (row ${headerIdx + 1}): ${parsedHeader.error}`,
    );
  }

  const headers = parsedHeader.fields.map((h) => h.trim());
  validateHeaders(headers, sourceLabel);

  const brands: Brand[] = [];
  const seenBrandIds = new Set<string>();
  let skipped = 0;
  let totalRows = 0;

  for (let i = headerIdx + 1; i < rawLines.length; i++) {
    const line = rawLines[i]!;
    if (line.trim().length === 0) {
      continue;
    }

    totalRows += 1;
    const rowNumber = i + 1;

    const parsedLine = parseCsvLine(line);
    if (!parsedLine.ok) {
      skipped += 1;
      logger.warn("Skipping malformed CSV row", {
        source: sourceLabel,
        row: rowNumber,
        reason: parsedLine.error,
      });
      continue;
    }

    if (parsedLine.fields.length !== headers.length) {
      skipped += 1;
      logger.warn("Skipping CSV row with wrong column count", {
        source: sourceLabel,
        row: rowNumber,
        expectedColumns: headers.length,
        actualColumns: parsedLine.fields.length,
      });
      continue;
    }

    const rawRecord: Record<string, string> = {};
    for (let col = 0; col < headers.length; col++) {
      rawRecord[headers[col]!] = parsedLine.fields[col]!;
    }

    const result = BrandSchema.safeParse(rawRecord);
    if (!result.success) {
      skipped += 1;
      logger.warn("Skipping invalid brand row", {
        source: sourceLabel,
        row: rowNumber,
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
        row: rowNumber,
        brand_id: brand.brand_id,
      });
      continue;
    }

    seenBrandIds.add(brand.brand_id);

    if (brand.official_fb_page_ids.length === 0) {
      logger.warn("Brand has empty official_fb_page_ids (row kept)", {
        source: sourceLabel,
        row: rowNumber,
        brand_id: brand.brand_id,
      });
    }

    if (brand.segment === "app" && !brand.official_developer_id) {
      logger.warn("App brand has no official_developer_id (row kept)", {
        source: sourceLabel,
        row: rowNumber,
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
