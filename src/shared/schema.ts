import { z } from "zod";

const DOMAIN_REGEX =
  /^(?=.{1,253}$)[a-z0-9\p{L}](?:[a-z0-9\p{L}-]{0,61}[a-z0-9\p{L}])?(?:\.[a-z0-9\p{L}](?:[a-z0-9\p{L}-]{0,61}[a-z0-9\p{L}])?)+$/u;
const ASCII_DOMAIN_REGEX =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

const DIGITS_ONLY_REGEX = /^\d+$/;
const BRAND_ID_SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const REPORT_ID_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*-[A-Za-z0-9_-]{16,}$/;
const URL_SAFE_SUFFIX_REGEX = /^[A-Za-z0-9_-]{16,}$/;

function hasForbiddenSecretOrSnapshotUrl(value: string): boolean {
  let decoded = value;
  try {
    decoded = decodeURIComponent(decoded);
    decoded = decodeURIComponent(decoded);
  } catch {
    // Keep partially decoded value if percent-encoding is malformed
  }

  const lowerRaw = value.toLowerCase();
  const lowerDecoded = decoded.toLowerCase();

  return (
    lowerRaw.includes("access_token=") ||
    lowerRaw.includes("access_token%3d") ||
    lowerRaw.includes("/ads/archive/render_ad") ||
    lowerDecoded.includes("access_token=") ||
    lowerDecoded.includes("/ads/archive/render_ad")
  );
}

export const SafeUrlSchema = z
  .url()
  .refine((value) => !hasForbiddenSecretOrSnapshotUrl(value), {
    message:
      "URL must not contain access_token or point to Meta ad_snapshot_url (/ads/archive/render_ad)",
  });

const OptionalTrimmedString = z.preprocess((value) => {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}, z.string().min(1).optional());

const OptionalSafeUrl = z.preprocess((value) => {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}, SafeUrlSchema.optional());

export const DigitsOnlyIdSchema = z
  .string()
  .trim()
  .regex(DIGITS_ONLY_REGEX, "ID must contain digits only");

const OptionalDigitsOnlyId = z.preprocess((value) => {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}, DigitsOnlyIdSchema.optional());

const SemicolonListFromCsv = z.preprocess((value) => {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string") return [];
  return value
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}, z.array(z.string().trim().min(1)));

export const DomainSchema = z
  .string()
  .trim()
  .toLowerCase()
  .refine((value) => DOMAIN_REGEX.test(value), {
    message: "Invalid domain name",
  });

export const AsciiDomainSchema = z
  .string()
  .trim()
  .toLowerCase()
  .refine((value) => ASCII_DOMAIN_REGEX.test(value), {
    message: "Invalid ASCII domain name",
  });

export const SegmentSchema = z.enum(["dtc", "app"]);
export type Segment = z.infer<typeof SegmentSchema>;

const YesNoBooleanSchema = z.preprocess((value) => {
  if (typeof value === "boolean") return value;
  if (value === undefined) return false;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "" || normalized === "no") return false;
    if (normalized === "yes") return true;
  }
  return value;
}, z.boolean({ message: 'Expected "yes", "no", or blank' }));

export const BRANDS_CSV_COLUMNS = [
  "brand_id",
  "segment",
  "brand_name",
  "search_terms",
  "official_domains",
  "official_fb_page_ids",
  "app_store_id",
  "official_developer_id",
  "shop_search_done",
  "known_fake_warning",
] as const;

export const BrandIdSchema = z
  .string()
  .trim()
  .regex(
    BRAND_ID_SLUG_REGEX,
    "brand_id must be a lowercase slug (a-z, 0-9, single hyphens)",
  );

export const BrandSchema = z
  .object({
    brand_id: BrandIdSchema,
    segment: SegmentSchema,
    brand_name: z.string().trim().min(1, "brand_name is required"),
    search_terms: SemicolonListFromCsv.pipe(
      z.array(z.string().trim().min(1)).min(1, "At least one search_term is required"),
    ),
    official_domains: SemicolonListFromCsv.pipe(
      z.array(DomainSchema).min(1, "At least one official_domain is required"),
    ),
    official_fb_page_ids: SemicolonListFromCsv.pipe(
      z.array(DigitsOnlyIdSchema),
    ),
    app_store_id: OptionalDigitsOnlyId,
    official_developer_id: OptionalDigitsOnlyId,
    shop_search_done: YesNoBooleanSchema,
    known_fake_warning: YesNoBooleanSchema,
  })
  .strict();

export type Brand = z.infer<typeof BrandSchema>;

export const VerdictSchema = z.preprocess((value) => {
  if (value === undefined) return "";
  if (typeof value === "string" && value.trim() === "") return "";
  return value;
}, z.enum(["confirmed", "rejected", ""]));
export type Verdict = z.infer<typeof VerdictSchema>;

export const SeveritySchema = z.enum(["high", "medium", "low"]);
export type Severity = z.infer<typeof SeveritySchema>;

export const UrlSourceSchema = z.enum(["caption", "manual"]);
export type UrlSource = z.infer<typeof UrlSourceSchema>;

export const RdapStatusSchema = z.enum(["ok", "rdap_unsupported", "error"]);
export type RdapStatus = z.infer<typeof RdapStatusSchema>;

export const StorefrontSchema = z.enum(["us", "gb", "se"]);
export type Storefront = z.infer<typeof StorefrontSchema>;

export const ShopSourceSchema = z.enum([
  "google",
  "customer_tip",
  "brand_warning",
  "lookalike_domain",
  "meta_ad",
  "other",
]);
export type ShopSource = z.infer<typeof ShopSourceSchema>;

const InfringementBaseFields = {
  finding_id: z.string().trim().min(1),
  brand_id: BrandIdSchema,
  segment: SegmentSchema,
  brand_name: z.string().trim().min(1),
  flag_reason: z.string().trim().min(1),
  review_url: SafeUrlSchema,
  detected_at: z.iso.datetime(),
  verdict: VerdictSchema,
};

export const MetaAdInfringementItemSchema = z
  .object({
    ...InfringementBaseFields,
    type: z.literal("meta_ad"),
    ad_id: DigitsOnlyIdSchema,
    page_id: DigitsOnlyIdSchema,
    severity: SeveritySchema,

    // Optional meta_ad fields
    page_name: OptionalTrimmedString,
    ad_text: z.string().optional(),
    eu_total_reach: z.number().int().nonnegative().optional(),
    se_reach: z.number().int().nonnegative().optional(),
    landing_url: OptionalSafeUrl,
    url_source: UrlSourceSchema.optional(),
    landing_url_manual: OptionalSafeUrl,
    landing_domain: DomainSchema.optional(),
    final_url: OptionalSafeUrl,
    http_status: z.number().int().min(100).max(599).optional(),
    platform_hints: z.array(z.string().trim().min(1)).optional(),
    registrar: OptionalTrimmedString,
    domain_age_days: z.number().int().nonnegative().optional(),
    rdap_status: RdapStatusSchema.optional(),
    nameservers: z.array(z.string().trim().min(1)).optional(),
    ad_screenshot_path: OptionalTrimmedString,
    landing_screenshot_path: OptionalTrimmedString,
    capture_error: OptionalTrimmedString,
  })
  .strict()
  .superRefine((item, ctx) => {
    const expectedId = `ad_${item.ad_id}`;
    if (item.finding_id !== expectedId) {
      ctx.addIssue({
        code: "custom",
        path: ["finding_id"],
        message: `meta_ad finding_id must be "${expectedId}"`,
      });
    }
  });

export const AppStoreInfringementItemSchema = z
  .object({
    ...InfringementBaseFields,
    type: z.literal("app_store"),
    storefront: StorefrontSchema,
    app_id: DigitsOnlyIdSchema,
    app_name: z.string().trim().min(1),
    developer_id: DigitsOnlyIdSchema,
    rank: z.number().int().positive(),

    // Optional app_store fields
    developer_name: OptionalTrimmedString,
  })
  .strict()
  .superRefine((item, ctx) => {
    const expectedId = `app_${item.storefront}_${item.app_id}`;
    if (item.finding_id !== expectedId) {
      ctx.addIssue({
        code: "custom",
        path: ["finding_id"],
        message: `app_store finding_id must be "${expectedId}"`,
      });
    }
  });

export const FakeShopInfringementItemSchema = z
  .object({
    ...InfringementBaseFields,
    type: z.literal("fake_shop"),
    shop_url: SafeUrlSchema,
    shop_domain: AsciiDomainSchema,
    sources: z
      .array(ShopSourceSchema)
      .min(1, "At least one shop source is required")
      .refine((list) => new Set(list).size === list.length, {
        message: "Shop sources must not contain duplicates",
      }),

    // Optional capture, hint & domain lookup fields
    final_url: OptionalSafeUrl,
    http_status: z.number().int().min(100).max(599).optional(),
    landing_screenshot_path: OptionalTrimmedString,
    capture_error: OptionalTrimmedString,
    platform_hints: z.array(z.string().trim().min(1)).optional(),
    payment_hints: z.array(z.string().trim().min(1)).optional(),
    registrar: OptionalTrimmedString,
    domain_age_days: z.number().int().nonnegative().optional(),
    rdap_status: RdapStatusSchema.optional(),
    nameservers: z.array(z.string().trim().min(1)).optional(),
  })
  .strict()
  .superRefine((item, ctx) => {
    const expectedId = `shop_${item.shop_domain}`;
    if (item.finding_id !== expectedId) {
      ctx.addIssue({
        code: "custom",
        path: ["finding_id"],
        message: `fake_shop finding_id must be "${expectedId}"`,
      });
    }
  });

export type FakeShopInfringementItem = z.infer<
  typeof FakeShopInfringementItemSchema
>;

export const InfringementItemSchema = z.discriminatedUnion("type", [
  FakeShopInfringementItemSchema,
  MetaAdInfringementItemSchema,
  AppStoreInfringementItemSchema,
]);

export type InfringementItem = z.infer<typeof InfringementItemSchema>;

export const BrandReportSchema = z
  .object({
    report_id: z
      .string()
      .trim()
      .regex(
        REPORT_ID_REGEX,
        "report_id must be a slug, a hyphen, then at least 16 URL-safe characters",
      ),
    brand_id: BrandIdSchema,
    brand_name: z.string().trim().min(1),
    segment: SegmentSchema,
    generated_at: z.iso.datetime(),
    findings: z
      .array(InfringementItemSchema)
      .min(1, "BrandReport findings must contain at least one item"),
  })
  .strict()
  .superRefine((report, ctx) => {
    const brandPrefix = `${report.brand_id}-`;
    if (report.report_id.startsWith(brandPrefix)) {
      const suffix = report.report_id.slice(brandPrefix.length);
      if (!URL_SAFE_SUFFIX_REGEX.test(suffix)) {
        ctx.addIssue({
          code: "custom",
          path: ["report_id"],
          message:
            "report_id suffix after slug hyphen must be at least 16 URL-safe characters",
        });
      }
    }

    report.findings.forEach((finding, index) => {
      if (finding.verdict !== "confirmed") {
        ctx.addIssue({
          code: "custom",
          path: ["findings", index, "verdict"],
          message: `BrandReport finding verdict must be "confirmed", got "${finding.verdict}"`,
        });
      }

      if (finding.brand_id !== report.brand_id) {
        ctx.addIssue({
          code: "custom",
          path: ["findings", index, "brand_id"],
          message: `Finding brand_id "${finding.brand_id}" does not match report brand_id "${report.brand_id}"`,
        });
      }
    });
  });

export type BrandReport = z.infer<typeof BrandReportSchema>;
