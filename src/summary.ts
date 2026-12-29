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
  high: number;
  medium: number;
  low: number;
  app_flags: number;
  unreviewed: number;
  confirmed_ads: number;
  confirmed_ads_with_reach: number;
  confirmed_ads_reach_unknown: number;
  confirmed_apps: number;
  se_reach_sum: number | undefined;
  eu_total_reach_sum: number | undefined;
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
    dtc_confirmed_ad_with_reach: ShareMetric;
    dtc_confirmed_ad_reach_unknown_only: number;
    app_confirmed_ad_with_reach: ShareMetric;
    app_confirmed_ad_reach_unknown_only: number;
    app_confirmed_clone: ShareMetric;
  };
  reach_note: string;
}

export const SUMMARY_CSV_COLUMNS = [
  "brand_id",
  "segment",
  "brand_name",
  "status",
  "incomplete_reason",
  "high",
  "medium",
  "low",
  "app_flags",
  "unreviewed",
  "confirmed_ads",
  "confirmed_ads_with_reach",
  "confirmed_ads_reach_unknown",
  "confirmed_apps",
  "se_reach_sum",
  "eu_total_reach_sum",
] as const;

// Reach sums accumulate per-ad reach totals across confirmed ads and may count the same account more than once.
export const REACH_SUM_NOTE =
  "Reach sums are totals across confirmed ads and may count the same account more than once.";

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

function resolveBrandScanStatus(
  brandId: string,
  scanStatuses: BrandScanStatusMap,
): { status: BrandStatus; incomplete_reason: string } {
  const entry =
    scanStatuses instanceof Map
      ? scanStatuses.get(brandId)
      : (scanStatuses as Readonly<Record<string, BrandScanStatusInput>>)[brandId];

  if (!entry) {
    return { status: "incomplete", incomplete_reason: "not_scanned" };
  }

  if (entry.status === "incomplete") {
    return {
      status: "incomplete",
      incomplete_reason: entry.reason?.trim() || "incomplete",
    };
  }

  return { status: "complete", incomplete_reason: "" };
}

function isProvisionalUnreviewed(item: InfringementItem): boolean {
  if (item.verdict !== "") return false;
  if (item.type === "fake_shop" || item.type === "app_store") return true;
  return item.severity === "high" || item.severity === "medium";
}

export function summarizeScan(
  brands: readonly Brand[],
  findings: readonly InfringementItem[],
  scanStatuses: BrandScanStatusMap,
): ScanSummary {
  const findingsByBrand = new Map<string, InfringementItem[]>();
  let provisionalUnreviewedCount = 0;

  for (const item of findings) {
    if (isProvisionalUnreviewed(item)) {
      provisionalUnreviewedCount += 1;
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

  for (const brand of brands) {
    const { status, incomplete_reason: reason } = resolveBrandScanStatus(
      brand.brand_id,
      scanStatuses,
    );
    const items = findingsByBrand.get(brand.brand_id) ?? [];

    let high = 0;
    let medium = 0;
    let low = 0;
    let appFlags = 0;
    let unreviewed = 0;
    let confirmedAds = 0;
    let confirmedAdsWithReach = 0;
    let confirmedAdsReachUnknown = 0;
    let confirmedApps = 0;

    let seReachSum: number | undefined;
    let euTotalReachSum: number | undefined;

    for (const item of items) {
      if (item.verdict === "") unreviewed += 1;

      if (item.type === "app_store") {
        appFlags += 1;
        if (item.verdict === "confirmed") confirmedApps += 1;
        continue;
      }

      if (item.type !== "meta_ad") {
        continue;
      }

      if (item.severity === "high") high += 1;
      else if (item.severity === "medium") medium += 1;
      else low += 1;

      if (item.verdict === "confirmed") {
        confirmedAds += 1;

        const segmentReach =
          brand.segment === "dtc" ? item.se_reach : item.eu_total_reach;
        if (segmentReach === undefined) {
          confirmedAdsReachUnknown += 1;
        } else if (segmentReach > 0) {
          confirmedAdsWithReach += 1;
        }

        if (item.se_reach !== undefined) {
          seReachSum = (seReachSum ?? 0) + item.se_reach;
        }
        if (item.eu_total_reach !== undefined) {
          euTotalReachSum = (euTotalReachSum ?? 0) + item.eu_total_reach;
        }
      }
    }

    const row: BrandSummaryRow = {
      brand_id: brand.brand_id,
      segment: brand.segment,
      brand_name: brand.brand_name,
      status,
      incomplete_reason: reason,
      high,
      medium,
      low,
      app_flags: appFlags,
      unreviewed,
      confirmed_ads: confirmedAds,
      confirmed_ads_with_reach: confirmedAdsWithReach,
      confirmed_ads_reach_unknown: confirmedAdsReachUnknown,
      confirmed_apps: confirmedApps,
      se_reach_sum: seReachSum,
      eu_total_reach_sum: euTotalReachSum,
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

  const completeDtc = brandRows.filter(
    (b) => b.status === "complete" && b.segment === "dtc",
  );
  const completeApp = brandRows.filter(
    (b) => b.status === "complete" && b.segment === "app",
  );

  const dtcWithReach = completeDtc.filter(
    (b) => b.confirmed_ads_with_reach > 0,
  ).length;
  const dtcUnknownReachOnly = completeDtc.filter(
    (b) => b.confirmed_ads_with_reach === 0 && b.confirmed_ads_reach_unknown > 0,
  ).length;
  const appWithReach = completeApp.filter(
    (b) => b.confirmed_ads_with_reach > 0,
  ).length;
  const appUnknownReachOnly = completeApp.filter(
    (b) => b.confirmed_ads_with_reach === 0 && b.confirmed_ads_reach_unknown > 0,
  ).length;
  const appWithClone = completeApp.filter((b) => b.confirmed_apps > 0).length;

  return {
    brands: brandRows,
    incomplete_brands: incompleteBrands,
    provisional: provisionalUnreviewedCount > 0,
    provisional_unreviewed_count: provisionalUnreviewedCount,
    deciding: {
      dtc_confirmed_ad_with_reach: buildShareMetric(
        dtcWithReach,
        completeDtc.length,
      ),
      dtc_confirmed_ad_reach_unknown_only: dtcUnknownReachOnly,
      app_confirmed_ad_with_reach: buildShareMetric(
        appWithReach,
        completeApp.length,
      ),
      app_confirmed_ad_reach_unknown_only: appUnknownReachOnly,
      app_confirmed_clone: buildShareMetric(appWithClone, completeApp.length),
    },
    reach_note: REACH_SUM_NOTE,
  };
}

export function serializeSummaryCsv(rows: readonly BrandSummaryRow[]): string {
  const csvRows = rows.map((r) => [
    r.brand_id,
    r.segment,
    r.brand_name,
    r.status,
    r.incomplete_reason,
    String(r.high),
    String(r.medium),
    String(r.low),
    String(r.app_flags),
    String(r.unreviewed),
    String(r.confirmed_ads),
    String(r.confirmed_ads_with_reach),
    String(r.confirmed_ads_reach_unknown),
    String(r.confirmed_apps),
    r.se_reach_sum === undefined ? "" : String(r.se_reach_sum),
    r.eu_total_reach_sum === undefined ? "" : String(r.eu_total_reach_sum),
  ]);
  return serializeCsv(SUMMARY_CSV_COLUMNS, csvRows);
}
