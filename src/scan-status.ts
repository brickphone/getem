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
import { z } from "zod";
import { BrandIdSchema } from "./shared/schema.ts";

const LOCK_ERROR_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);

export const BrandScanStatusEntrySchema = z
  .object({
    status: z.enum(["complete", "incomplete"]),
    reason: z.string().trim().default(""),
    scanned_at: z.iso.datetime(),
  })
  .strict()
  .superRefine((entry, ctx) => {
    if (entry.status === "incomplete" && entry.reason.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["reason"],
        message: "Incomplete brand status requires a non-empty reason",
      });
    }
  });

export const ScanStatusFileSchema = z
  .object({
    unmatched_shop_rows: z.number().int().nonnegative(),
    brands: z.record(BrandIdSchema, BrandScanStatusEntrySchema),
  })
  .strict();

export type BrandScanStatusEntry = z.infer<typeof BrandScanStatusEntrySchema>;
export type ScanStatusFile = z.infer<typeof ScanStatusFileSchema>;

export interface WriteScanStatusOptions {
  renameFn?: (oldPath: string, newPath: string) => void;
}

export function parseScanStatusContent(
  content: string,
  sourceLabel = "scan_status.json",
): ScanStatusFile {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(content);
  } catch (err) {
    throw new Error(
      `Invalid JSON in ${sourceLabel}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const parsed = ScanStatusFileSchema.safeParse(parsedJson);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((iss) => `${iss.path.join(".") || "root"}: ${iss.message}`)
      .join("; ");
    throw new Error(`Invalid scan status in ${sourceLabel}: ${issues}`);
  }

  return parsed.data;
}

export function readScanStatus(filePath: string): ScanStatusFile {
  if (!existsSync(filePath)) {
    throw new Error(`Scan status file not found: ${filePath}`);
  }
  const content = readFileSync(filePath, "utf8");
  return parseScanStatusContent(content, filePath);
}

export function writeScanStatus(
  filePath: string,
  statuses: ScanStatusFile,
  options: WriteScanStatusOptions = {},
): void {
  const validated = ScanStatusFileSchema.parse(statuses);
  const renameFn = options.renameFn ?? renameSync;
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });

  const tmpPath = join(
    dir,
    `.${basename(filePath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );

  try {
    writeFileSync(tmpPath, `${JSON.stringify(validated, null, 2)}\n`, "utf8");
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
        `Cannot write ${filePath}: file is locked by another program [${code}]`,
      );
    }
    throw err;
  }
}
