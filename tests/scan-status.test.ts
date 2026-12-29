import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readScanStatus,
  writeScanStatus,
  type ScanStatusFile,
} from "../src/scan-status.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "getem-status-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("T8/Fix 1 scan-status.ts", () => {
  test("round-trips valid scan_status.json atomically", () => {
    const dir = makeTempDir();
    const statusPath = join(dir, "scan_status.json");

    const payload: ScanStatusFile = {
      unmatched_shop_rows: 2,
      brands: {
        ahlens: {
          status: "complete",
          reason: "",
          scanned_at: "2026-12-21T16:00:00.000Z",
        },
        kappahl: {
          status: "incomplete",
          reason: "shop_rows_skipped",
          scanned_at: "2026-12-21T16:01:00.000Z",
        },
      },
    };

    writeScanStatus(statusPath, payload);
    expect(readScanStatus(statusPath)).toEqual(payload);
  });

  test("rejects missing file, invalid JSON, missing unmatched_shop_rows, incomplete entry without reason, and invalid brand_id", () => {
    const dir = makeTempDir();
    const missingPath = join(dir, "missing.json");
    expect(() => readScanStatus(missingPath)).toThrow(/not found/i);

    const badJsonPath = join(dir, "bad.json");
    writeFileSync(badJsonPath, "{not json", "utf8");
    expect(() => readScanStatus(badJsonPath)).toThrow(/Invalid JSON/i);

    // Missing unmatched_shop_rows must throw (never assume 0)
    const missingUnmatchedPath = join(dir, "missing-unmatched.json");
    writeFileSync(
      missingUnmatchedPath,
      JSON.stringify({
        brands: {
          ahlens: {
            status: "complete",
            reason: "",
            scanned_at: "2026-12-21T16:00:00.000Z",
          },
        },
      }),
      "utf8",
    );
    expect(() => readScanStatus(missingUnmatchedPath)).toThrow(/Invalid scan status/i);

    const noReasonPath = join(dir, "no-reason.json");
    writeFileSync(
      noReasonPath,
      JSON.stringify({
        unmatched_shop_rows: 0,
        brands: {
          ahlens: {
            status: "incomplete",
            reason: "",
            scanned_at: "2026-12-21T16:00:00.000Z",
          },
        },
      }),
      "utf8",
    );
    expect(() => readScanStatus(noReasonPath)).toThrow(/requires a non-empty reason/i);

    const badBrandIdPath = join(dir, "bad-id.json");
    writeFileSync(
      badBrandIdPath,
      JSON.stringify({
        unmatched_shop_rows: 0,
        brands: {
          Bad_Slug: {
            status: "complete",
            scanned_at: "2026-12-21T16:00:00.000Z",
          },
        },
      }),
      "utf8",
    );
    expect(() => readScanStatus(badBrandIdPath)).toThrow(/Invalid scan status/i);
  });

  test("cleans up temp file and reports clear error when target file is locked", () => {
    const dir = makeTempDir();
    const statusPath = join(dir, "scan_status.json");

    const lockedRename = () => {
      const err = new Error("EBUSY") as NodeJS.ErrnoException;
      err.code = "EBUSY";
      throw err;
    };

    expect(() =>
      writeScanStatus(
        statusPath,
        {
          unmatched_shop_rows: 0,
          brands: {
            ahlens: {
              status: "complete",
              reason: "",
              scanned_at: "2026-12-21T16:00:00.000Z",
            },
          },
        },
        { renameFn: lockedRename },
      ),
    ).toThrow(/file is locked/i);

    expect(existsSync(statusPath)).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  });
});
