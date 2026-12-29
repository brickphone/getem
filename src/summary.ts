import { serializeCsv } from "./shared/csv.ts";
import type { Brand, InfringementItem, Segment } from "./shared/schema.ts";

export type BrandStatus = "complete" | "incomplete";

export interface BrandScanStatusInput {
  status: BrandStatus;
  reason?: string;
}

export type BrandScanStatusMap =
  | ReadonlyMap<string, BrandScanStatusInput>
  | Readonly<Record<string, BrandScanStatusInput>>;

export interface BrandSummaryRow {
  brand_id: string;
  segment: Segment;
  brand_name: string;
  status: BrandStatus;
  incomplete_reason: string;
  known_fake_warning: boolean;
  shops: number;
  unreviewed_shops: number;
  confirmed_shops: number;
  rejected_shops: number;
  app_flags: number;
  unreviewed_apps: number;
  confirmed_apps: number;
}

export interface IncompleteBrandEntry {
  brand_id: string;
  segment: Segment;
  brand_name: string;
  incomplete_reason: string;
}

export interface ShareMetric {
  numerator: number;
  denominator: number;
  share: number | null;
  display: string;
}

export interface ScanSummary {
  brands: BrandSummaryRow[];
  incomplete_brands: IncompleteBrandEntry[];
  provisional: boolean;
  provisional_unreviewed_count: number;
  deciding: {
    dtc_confirmed_shop: ShareMetric;
    app_confirmed_shop: ShareMetric;
  };
  unique_confirmed_shop_domains: number;
  excluded_known_fake_warning_brands: number;
  uncounted_incomplete_with_confirmed_shop: number;
  app_store: {
    confirmed_clone: ShareMetric;
    unreviewed_findings: number;
    failed_searches: number;
  };
}

export const SUMMARY_CSV_COLUMNS = [
  "brand_id",
  "segment",
  "brand_name",
  "status",
  "incomplete_reason",
  "known_fake_warning",
  "shops",
  "unreviewed_shops",
  "confirmed_shops",
  "rejected_shops",
  "app_flags",
  "unreviewed_apps",
  "confirmed_apps",
] as const;

function buildShareMetric(numerator: number, denominator: number): ShareMetric {
  if (denominator === 0) {
    return {
      numerator: 0,
      denominator: 0,
      share: null,
      display: "no data",
    };
  }
  const share = numerator / denominator;
  return {
    numerator,
    denominator,
    share,
    display: `${numerator}/${denominator} (${(share * 100).toFixed(1)}%)`,
  };
}

function getStatusEntry(
  brandId: string,
  scanStatuses: BrandScanStatusMap,
): BrandScanStatusInput | undefined {
  return scanStatuses instanceof Map
    ? scanStatuses.get(brandId)
    : (scanStatuses as Readonly<Record<string, BrandScanStatusInput>>)[brandId];
}

function resolveBrandScanStatus(
  entry: BrandScanStatusInput | undefined,
): { status: BrandStatus; incomplete_reason: string; itunes_failed: boolean } {
  if (!entry) {
    return {
      status: "incomplete",
      incomplete_reason: "not_scanned",
      itunes_failed: false,
    };
  }

  const rawReason = entry.reason?.trim() ?? "";
  const reasonParts = rawReason
    .split(";")
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  const itunesFailed = reasonParts.includes("itunes_failed");

  if (entry.status === "incomplete") {
    return {
      status: "incomplete",
      incomplete_reason: rawReason || "incomplete",
      itunes_failed: itunesFailed,
    };
  }

  return {
    status: "complete",
    incomplete_reason: rawReason,
    itunes_failed: itunesFailed,
  };
}

export function summarizeScan(
  brands: readonly Brand[],
  findings: readonly InfringementItem[],
  scanStatuses: BrandScanStatusMap,
): ScanSummary {
  const findingsByBrand = new Map<string, InfringementItem[]>();
  const confirmedShopDomains = new Set<string>();
  let unreviewedShopCount = 0;
  let unreviewedAppCount = 0;

  for (const item of findings) {
    if (item.type === "fake_shop") {
      if (item.verdict === "") {
        unreviewedShopCount += 1;
      } else if (item.verdict === "confirmed") {
        confirmedShopDomains.add(item.shop_domain);
      }
    } else if (item.type === "app_store" && item.verdict === "") {
      unreviewedAppCount += 1;
    }
    const list = findingsByBrand.get(item.brand_id);
    if (list) {
      list.push(item);
    } else {
      findingsByBrand.set(item.brand_id, [item]);
    }
  }

  const brandRows: BrandSummaryRow[] = [];
  const incompleteBrands: IncompleteBrandEntry[] = [];
  let appStoreFailures = 0;
  let appScannedWithSuccess = 0;
  let appWithConfirmedClone = 0;

  for (const brand of brands) {
    const entry = getStatusEntry(brand.brand_id, scanStatuses);
    const {
      status,
      incomplete_reason: reason,
      itunes_failed: itunesFailed,
    } = resolveBrandScanStatus(entry);
    const items = findingsByBrand.get(brand.brand_id) ?? [];

    let shops = 0;
    let unreviewedShops = 0;
    let confirmedShops = 0;
    let rejectedShops = 0;
    let appFlags = 0;
    let unreviewedApps = 0;
    let confirmedApps = 0;

    for (const item of items) {
      if (item.type === "fake_shop") {
        shops += 1;
        if (item.verdict === "") unreviewedShops += 1;
        else if (item.verdict === "confirmed") confirmedShops += 1;
        else if (item.verdict === "rejected") rejectedShops += 1;
      } else if (item.type === "app_store") {
        appFlags += 1;
        if (item.verdict === "") unreviewedApps += 1;
        else if (item.verdict === "confirmed") confirmedApps += 1;
      }
    }

    if (itunesFailed) {
      appStoreFailures += 1;
    } else if (brand.segment === "app" && entry !== undefined) {
      appScannedWithSuccess += 1;
      if (confirmedApps > 0) {
        appWithConfirmedClone += 1;
      }
    }

    const row: BrandSummaryRow = {
      brand_id: brand.brand_id,
      segment: brand.segment,
      brand_name: brand.brand_name,
      status,
      incomplete_reason: reason,
      known_fake_warning: brand.known_fake_warning,
      shops,
      unreviewed_shops: unreviewedShops,
      confirmed_shops: confirmedShops,
      rejected_shops: rejectedShops,
      app_flags: appFlags,
      unreviewed_apps: unreviewedApps,
      confirmed_apps: confirmedApps,
    };

    brandRows.push(row);

    if (status === "incomplete") {
      incompleteBrands.push({
        brand_id: brand.brand_id,
        segment: brand.segment,
        brand_name: brand.brand_name,
        incomplete_reason: reason,
      });
    }
  }

  const eligibleDtc = brandRows.filter(
    (b) =>
      b.status === "complete" &&
      b.segment === "dtc" &&
      !b.known_fake_warning,
  );
  const eligibleApp = brandRows.filter(
    (b) =>
      b.status === "complete" &&
      b.segment === "app" &&
      !b.known_fake_warning,
  );

  const dtcWithConfirmedShop = eligibleDtc.filter(
    (b) => b.confirmed_shops > 0,
  ).length;
  const appWithConfirmedShop = eligibleApp.filter(
    (b) => b.confirmed_shops > 0,
  ).length;

  const excludedKnownFakeWarning = brandRows.filter(
    (b) => b.known_fake_warning,
  ).length;
  const uncountedIncompleteWithShop = brandRows.filter(
    (b) =>
      b.status === "incomplete" &&
      !b.known_fake_warning &&
      b.confirmed_shops > 0,
  ).length;

  return {
    brands: brandRows,
    incomplete_brands: incompleteBrands,
    provisional: unreviewedShopCount > 0,
    provisional_unreviewed_count: unreviewedShopCount,
    deciding: {
      dtc_confirmed_shop: buildShareMetric(
        dtcWithConfirmedShop,
        eligibleDtc.length,
      ),
      app_confirmed_shop: buildShareMetric(
        appWithConfirmedShop,
        eligibleApp.length,
      ),
    },
    unique_confirmed_shop_domains: confirmedShopDomains.size,
    excluded_known_fake_warning_brands: excludedKnownFakeWarning,
    uncounted_incomplete_with_confirmed_shop: uncountedIncompleteWithShop,
    app_store: {
      confirmed_clone: buildShareMetric(
        appWithConfirmedClone,
        appScannedWithSuccess,
      ),
      unreviewed_findings: unreviewedAppCount,
      failed_searches: appStoreFailures,
    },
  };
}

export function serializeSummaryCsv(rows: readonly BrandSummaryRow[]): string {
  const csvRows = rows.map((r) => [
    r.brand_id,
    r.segment,
    r.brand_name,
    r.status,
    r.incomplete_reason,
    r.known_fake_warning ? "yes" : "no",
    String(r.shops),
    String(r.unreviewed_shops),
    String(r.confirmed_shops),
    String(r.rejected_shops),
    String(r.app_flags),
    String(r.unreviewed_apps),
    String(r.confirmed_apps),
  ]);
  return serializeCsv(SUMMARY_CSV_COLUMNS, csvRows);
}
