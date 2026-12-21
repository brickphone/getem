import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { parseCsvRecords, serializeCsv } from "./shared/csv.ts";
import {
  InfringementItemSchema,
  type InfringementItem,
} from "./shared/schema.ts";

export const FINDINGS_CSV_COLUMNS = [
  "finding_id",
  "type",
  "brand_id",
  "segment",
  "brand_name",
  "flag_reason",
  "review_url",
  "detected_at",
  "verdict",
  "ad_id",
  "page_id",
  "severity",
  "page_name",
  "ad_text",
  "eu_total_reach",
  "se_reach",
  "landing_url",
  "url_source",
  "landing_url_manual",
  "landing_domain",
  "final_url",
  "http_status",
  "platform_hints",
  "registrar",
  "domain_age_days",
  "rdap_status",
  "nameservers",
  "ad_screenshot_path",
  "landing_screenshot_path",
  "capture_error",
  "storefront",
  "app_id",
  "app_name",
  "developer_id",
  "rank",
  "developer_name",
] as const;

const FORMULA_TRIGGER_REGEX = /^[=+\-@\t\r]/;
const LOCK_ERROR_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);

export interface WriteFindingsCsvOptions {
  renameFn?: (oldPath: string, newPath: string) => void;
}

export function escapeSpreadsheetText(value: string): string {
  return FORMULA_TRIGGER_REGEX.test(value) ? `'${value}` : value;
}

export function unescapeSpreadsheetText(value: string): string {
  if (value.startsWith("'") && FORMULA_TRIGGER_REGEX.test(value.slice(1))) {
    return value.slice(1);
  }
  return value;
}

function stripIdPrefix(raw: string, prefix: string): string {
  const cleaned = unescapeSpreadsheetText(raw).trim();
  return cleaned.startsWith(prefix) ? cleaned.slice(prefix.length) : cleaned;
}

function formatOptionalInt(value: number | undefined): string {
  return value === undefined ? "" : String(value);
}

function parseOptionalInt(
  raw: string,
  column: string,
  rowPrefix: string,
): number | undefined {
  const trimmed = unescapeSpreadsheetText(raw).trim();
  if (trimmed === "") return undefined;
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`${rowPrefix}: invalid integer in "${column}": "${raw}"`);
  }
  return Number(trimmed);
}

function formatSemicolonList(items: readonly string[] | undefined): string {
  if (!items || items.length === 0) return "";
  return escapeSpreadsheetText(items.join(";"));
}

function parseSemicolonList(raw: string): string[] | undefined {
  const unescaped = unescapeSpreadsheetText(raw);
  const parts = unescaped
    .split(";")
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  return parts.length > 0 ? parts : undefined;
}

function optionalText(raw: string): string | undefined {
  const unescaped = unescapeSpreadsheetText(raw);
  return unescaped.trim() === "" ? undefined : unescaped;
}

function itemToRow(item: InfringementItem): string[] {
  const values: Record<(typeof FINDINGS_CSV_COLUMNS)[number], string> = {
    finding_id: escapeSpreadsheetText(item.finding_id),
    type: item.type,
    brand_id: item.brand_id,
    segment: item.segment,
    brand_name: escapeSpreadsheetText(item.brand_name),
    flag_reason: escapeSpreadsheetText(item.flag_reason),
    review_url: escapeSpreadsheetText(item.review_url),
    detected_at: item.detected_at,
    verdict: item.verdict,

    ad_id: item.type === "meta_ad" ? `ad_${item.ad_id}` : "",
    page_id: item.type === "meta_ad" ? `page_${item.page_id}` : "",
    severity: item.type === "meta_ad" ? item.severity : "",
    page_name:
      item.type === "meta_ad" && item.page_name !== undefined
        ? escapeSpreadsheetText(item.page_name)
        : "",
    ad_text:
      item.type === "meta_ad" && item.ad_text !== undefined
        ? escapeSpreadsheetText(item.ad_text)
        : "",
    eu_total_reach:
      item.type === "meta_ad" ? formatOptionalInt(item.eu_total_reach) : "",
    se_reach: item.type === "meta_ad" ? formatOptionalInt(item.se_reach) : "",
    landing_url:
      item.type === "meta_ad" && item.landing_url !== undefined
        ? escapeSpreadsheetText(item.landing_url)
        : "",
    url_source:
      item.type === "meta_ad" && item.url_source !== undefined
        ? item.url_source
        : "",
    landing_url_manual:
      item.type === "meta_ad" && item.landing_url_manual !== undefined
        ? escapeSpreadsheetText(item.landing_url_manual)
        : "",
    landing_domain:
      item.type === "meta_ad" && item.landing_domain !== undefined
        ? escapeSpreadsheetText(item.landing_domain)
        : "",
    final_url:
      item.type === "meta_ad" && item.final_url !== undefined
        ? escapeSpreadsheetText(item.final_url)
        : "",
    http_status:
      item.type === "meta_ad" ? formatOptionalInt(item.http_status) : "",
    platform_hints:
      item.type === "meta_ad" ? formatSemicolonList(item.platform_hints) : "",
    registrar:
      item.type === "meta_ad" && item.registrar !== undefined
        ? escapeSpreadsheetText(item.registrar)
        : "",
    domain_age_days:
      item.type === "meta_ad" ? formatOptionalInt(item.domain_age_days) : "",
    rdap_status:
      item.type === "meta_ad" && item.rdap_status !== undefined
        ? item.rdap_status
        : "",
    nameservers:
      item.type === "meta_ad" ? formatSemicolonList(item.nameservers) : "",
    ad_screenshot_path:
      item.type === "meta_ad" && item.ad_screenshot_path !== undefined
        ? escapeSpreadsheetText(item.ad_screenshot_path)
        : "",
    landing_screenshot_path:
      item.type === "meta_ad" && item.landing_screenshot_path !== undefined
        ? escapeSpreadsheetText(item.landing_screenshot_path)
        : "",
    capture_error:
      item.type === "meta_ad" && item.capture_error !== undefined
        ? escapeSpreadsheetText(item.capture_error)
        : "",

    storefront: item.type === "app_store" ? item.storefront : "",
    app_id: item.type === "app_store" ? `app_${item.app_id}` : "",
    app_name:
      item.type === "app_store" ? escapeSpreadsheetText(item.app_name) : "",
    developer_id: item.type === "app_store" ? `dev_${item.developer_id}` : "",
    rank: item.type === "app_store" ? String(item.rank) : "",
    developer_name:
      item.type === "app_store" && item.developer_name !== undefined
        ? escapeSpreadsheetText(item.developer_name)
        : "",
  };

  return FINDINGS_CSV_COLUMNS.map((col) => values[col]);
}

export function serializeFindingsCsv(items: readonly InfringementItem[]): string {
  return serializeCsv(FINDINGS_CSV_COLUMNS, items.map(itemToRow));
}

function validateFindingsHeaders(headers: string[], sourceLabel: string): void {
  const expected = new Set<string>(FINDINGS_CSV_COLUMNS);
  const seen = new Set<string>();
  const duplicates: string[] = [];
  const unknown: string[] = [];

  for (const h of headers) {
    if (seen.has(h)) duplicates.push(h);
    seen.add(h);
    if (!expected.has(h)) unknown.push(h);
  }

  const missing = FINDINGS_CSV_COLUMNS.filter((c) => !seen.has(c));
  const problems: string[] = [];
  if (missing.length > 0) problems.push(`missing column(s): ${missing.join(", ")}`);
  if (unknown.length > 0) problems.push(`unknown column(s): ${unknown.join(", ")}`);
  if (duplicates.length > 0) problems.push(`duplicate column(s): ${duplicates.join(", ")}`);

  if (problems.length > 0) {
    throw new Error(`Invalid findings CSV header in ${sourceLabel}: ${problems.join("; ")}`);
  }
}

export function parseFindingsCsvContent(
  content: string,
  sourceLabel = "findings.csv",
): InfringementItem[] {
  const records = parseCsvRecords(content);
  if (records.length === 0) {
    throw new Error(`Invalid findings CSV in ${sourceLabel}: file is empty`);
  }

  const headerRec = records[0]!;
  if (!headerRec.ok) {
    throw new Error(
      `Row ${headerRec.rowNumber} in ${sourceLabel}: malformed header (${headerRec.error})`,
    );
  }

  const headers = headerRec.fields.map((h) => h.trim());
  validateFindingsHeaders(headers, sourceLabel);

  const items: InfringementItem[] = [];
  const seenKeys = new Set<string>();

  for (let i = 1; i < records.length; i++) {
    const rec = records[i]!;
    // Spreadsheet row: header = row 1, each CSV record = 1 row regardless of embedded line breaks
    const sheetRow = i + 1;

    if (!rec.ok) {
      throw new Error(`Row ${sheetRow} in ${sourceLabel}: ${rec.error}`);
    }
    if (rec.fields.length !== headers.length) {
      throw new Error(
        `Row ${sheetRow} in ${sourceLabel}: expected ${headers.length} columns, got ${rec.fields.length}`,
      );
    }

    const raw: Record<string, string> = {};
    for (let col = 0; col < headers.length; col++) {
      raw[headers[col]!] = rec.fields[col]!;
    }

    const findingId = unescapeSpreadsheetText(raw.finding_id ?? "").trim();
    const rowPrefix = findingId
      ? `Row ${sheetRow} (finding_id=${findingId}) in ${sourceLabel}`
      : `Row ${sheetRow} in ${sourceLabel}`;

    const type = unescapeSpreadsheetText(raw.type ?? "").trim();
    const base = {
      finding_id: findingId,
      type,
      brand_id: unescapeSpreadsheetText(raw.brand_id ?? "").trim(),
      segment: unescapeSpreadsheetText(raw.segment ?? "").trim(),
      brand_name: unescapeSpreadsheetText(raw.brand_name ?? ""),
      flag_reason: unescapeSpreadsheetText(raw.flag_reason ?? ""),
      review_url: unescapeSpreadsheetText(raw.review_url ?? "").trim(),
      detected_at: unescapeSpreadsheetText(raw.detected_at ?? "").trim(),
      verdict: unescapeSpreadsheetText(raw.verdict ?? "").trim(),
    };

    let candidate: Record<string, unknown>;
    if (type === "meta_ad") {
      const adTextRaw = unescapeSpreadsheetText(raw.ad_text ?? "");
      const euReach = parseOptionalInt(raw.eu_total_reach ?? "", "eu_total_reach", rowPrefix);
      const seReach = parseOptionalInt(raw.se_reach ?? "", "se_reach", rowPrefix);
      const httpStatus = parseOptionalInt(raw.http_status ?? "", "http_status", rowPrefix);
      const domainAgeDays = parseOptionalInt(raw.domain_age_days ?? "", "domain_age_days", rowPrefix);
      const pageName = optionalText(raw.page_name ?? "");
      const landingUrl = optionalText(raw.landing_url ?? "");
      const urlSource = optionalText(raw.url_source ?? "")?.trim();
      const landingUrlManual = optionalText(raw.landing_url_manual ?? "");
      const landingDomain = optionalText(raw.landing_domain ?? "");
      const finalUrl = optionalText(raw.final_url ?? "");
      const platformHints = parseSemicolonList(raw.platform_hints ?? "");
      const registrar = optionalText(raw.registrar ?? "");
      const rdapStatus = optionalText(raw.rdap_status ?? "")?.trim();
      const nameservers = parseSemicolonList(raw.nameservers ?? "");
      const adShot = optionalText(raw.ad_screenshot_path ?? "");
      const landingShot = optionalText(raw.landing_screenshot_path ?? "");
      const captureError = optionalText(raw.capture_error ?? "");

      candidate = {
        ...base,
        ad_id: stripIdPrefix(raw.ad_id ?? "", "ad_"),
        page_id: stripIdPrefix(raw.page_id ?? "", "page_"),
        severity: unescapeSpreadsheetText(raw.severity ?? "").trim(),
        ...(pageName !== undefined ? { page_name: pageName } : {}),
        ...(adTextRaw !== "" ? { ad_text: adTextRaw } : {}),
        ...(euReach !== undefined ? { eu_total_reach: euReach } : {}),
        ...(seReach !== undefined ? { se_reach: seReach } : {}),
        ...(landingUrl !== undefined ? { landing_url: landingUrl } : {}),
        ...(urlSource !== undefined ? { url_source: urlSource } : {}),
        ...(landingUrlManual !== undefined ? { landing_url_manual: landingUrlManual } : {}),
        ...(landingDomain !== undefined ? { landing_domain: landingDomain } : {}),
        ...(finalUrl !== undefined ? { final_url: finalUrl } : {}),
        ...(httpStatus !== undefined ? { http_status: httpStatus } : {}),
        ...(platformHints !== undefined ? { platform_hints: platformHints } : {}),
        ...(registrar !== undefined ? { registrar } : {}),
        ...(domainAgeDays !== undefined ? { domain_age_days: domainAgeDays } : {}),
        ...(rdapStatus !== undefined ? { rdap_status: rdapStatus } : {}),
        ...(nameservers !== undefined ? { nameservers } : {}),
        ...(adShot !== undefined ? { ad_screenshot_path: adShot } : {}),
        ...(landingShot !== undefined ? { landing_screenshot_path: landingShot } : {}),
        ...(captureError !== undefined ? { capture_error: captureError } : {}),
      };
    } else if (type === "app_store") {
      const devName = optionalText(raw.developer_name ?? "");
      candidate = {
        ...base,
        storefront: unescapeSpreadsheetText(raw.storefront ?? "").trim(),
        app_id: stripIdPrefix(raw.app_id ?? "", "app_"),
        app_name: unescapeSpreadsheetText(raw.app_name ?? ""),
        developer_id: stripIdPrefix(raw.developer_id ?? "", "dev_"),
        rank: parseOptionalInt(raw.rank ?? "", "rank", rowPrefix),
        ...(devName !== undefined ? { developer_name: devName } : {}),
      };
    } else {
      throw new Error(`${rowPrefix}: invalid type "${type}"`);
    }

    const parsed = InfringementItemSchema.safeParse(candidate);
    if (!parsed.success) {
      const issues = parsed.error.issues
        .map((iss) => `${iss.path.join(".") || "row"}: ${iss.message}`)
        .join("; ");
      throw new Error(`${rowPrefix}: ${issues}`);
    }

    const key = `${parsed.data.brand_id}\0${parsed.data.finding_id}`;
    if (seenKeys.has(key)) {
      throw new Error(
        `${rowPrefix}: duplicate brand_id + finding_id (${parsed.data.brand_id}, ${parsed.data.finding_id})`,
      );
    }
    seenKeys.add(key);
    items.push(parsed.data);
  }

  return items;
}

export function readFindingsCsv(filePath: string): InfringementItem[] {
  const content = readFileSync(filePath, "utf8");
  return parseFindingsCsvContent(content, filePath);
}

function findingKey(item: InfringementItem): string {
  return `${item.brand_id}\0${item.finding_id}`;
}

function hasManualReviewData(item: InfringementItem): boolean {
  if (item.verdict !== "") return true;
  if (item.type === "meta_ad" && (item.landing_url_manual || item.ad_screenshot_path)) {
    return true;
  }
  return false;
}

export function mergeFindings(
  existing: readonly InfringementItem[],
  incoming: readonly InfringementItem[],
): InfringementItem[] {
  const existingByKey = new Map<string, InfringementItem>();
  for (const item of existing) {
    existingByKey.set(findingKey(item), item);
  }

  const matchedKeys = new Set<string>();
  const merged: InfringementItem[] = [];

  for (const fresh of incoming) {
    const key = findingKey(fresh);
    const prev = existingByKey.get(key);
    if (!prev) {
      merged.push(fresh);
      continue;
    }

    matchedKeys.add(key);

    if (fresh.type === "meta_ad" && prev.type === "meta_ad") {
      merged.push(
        InfringementItemSchema.parse({
          ...fresh,
          verdict: prev.verdict,
          ...(prev.landing_url_manual
            ? { landing_url_manual: prev.landing_url_manual }
            : {}),
          ...(prev.ad_screenshot_path
            ? { ad_screenshot_path: prev.ad_screenshot_path }
            : {}),
        }),
      );
    } else {
      merged.push(
        InfringementItemSchema.parse({
          ...fresh,
          verdict: prev.verdict,
        }),
      );
    }
  }

  // Never drop an existing row that has a verdict or a manual landing URL
  for (const prev of existing) {
    const key = findingKey(prev);
    if (!matchedKeys.has(key) && hasManualReviewData(prev)) {
      merged.push(prev);
    }
  }

  return merged;
}

export function writeFindingsCsv(
  filePath: string,
  items: readonly InfringementItem[],
  options: WriteFindingsCsvOptions = {},
): void {
  const renameFn = options.renameFn ?? renameSync;
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });

  const tmpName = `.${basename(filePath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const tmpPath = join(dir, tmpName);
  const content = serializeFindingsCsv(items);

  try {
    writeFileSync(tmpPath, content, "utf8");
    renameFn(tmpPath, filePath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort temp cleanup
    }

    const code = (err as NodeJS.ErrnoException)?.code;
    if (code && LOCK_ERROR_CODES.has(code)) {
      throw new Error(
        `Cannot write ${filePath}: file is locked by another program (close it in Excel or another editor and retry) [${code}]`,
      );
    }
    throw err;
  }
}

export function mergeAndWriteFindingsCsv(
  filePath: string,
  incoming: readonly InfringementItem[],
  options: WriteFindingsCsvOptions = {},
): InfringementItem[] {
  // Never overwrite an existing file that cannot be read or fails validation
  const existing = existsSync(filePath) ? readFindingsCsv(filePath) : [];
  const merged = mergeFindings(existing, incoming);
  writeFindingsCsv(filePath, merged, options);
  return merged;
}
