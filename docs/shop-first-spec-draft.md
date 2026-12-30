# Shop-first scanner

This describes the scanner that checks shops it is given. Finding shops is a separate task: see [tasks.md](tasks.md).

| Section | Status |
| --- | --- |
| 1, 2, 3 and 6 | **Approved 2026-12-29** as T10, a correction of existing code |
| 4 (hosting company) and 5 (`.se` registrar) | **Draft. Do not code.** Waits for Mattis's go after the [manual takedown test](takedown-test.md) |

## Goal

Record, check and count fake shops from any source. A shop found through Google must work from start to finish with no Meta data.

## 1. `fake_shop` finding type

Add `fake_shop` in `src/shared/schema.ts` next to `app_store`, and remove `meta_ad`.

| Field | Required | Note |
| --- | --- | --- |
| `finding_id` | yes | `shop_<case domain>`, in ASCII (punycode) |
| Shared fields: `brand_id`, `segment`, `brand_name`, `flag_reason`, `review_url`, `detected_at`, `verdict` | yes | `review_url` is the shop URL |
| `shop_url` | yes | As found |
| `shop_domain` | yes | Case domain, see section 3 |
| `sources` | yes | One or more of `google`, `customer_tip`, `brand_warning`, `lookalike_domain`, `meta_ad`, `other` |
| `final_url`, `http_status`, `landing_screenshot_path`, `capture_error` | no | From capture |
| `platform_hints`, `payment_hints` | no | Two separate lists |
| `registrar`, `domain_age_days`, `rdap_status`, `nameservers` | no | From the existing domain lookup |
| `host_status`, `host_name` | later | See section 4 |
| `registrar_source` | later | See section 5 |

No ad ID, page ID, severity or reach is needed. Only Mattis sets `verdict`.

**Input:** a hand-filled `data/shops.csv` with `brand_id`, `shop_url`, `source` and `note`. The note is optional and goes into `flag_reason`. A `shop_url` without a scheme is accepted by prepending `https://` (`fake-b.com`, `fake-b.com/rea`), while non-`http(s)` schemes (such as `ftp:` or `javascript:`) and non-domain text are rejected. Automated search is not part of this draft.

## 2. Capture any shop URL

- Capture takes a shop URL, not an ad. There is no severity filter.
- All passive rules stay: one normal page load per hostname, and no clicks, carts, forms, logins or retries.
- Official domains, Meta pages, link shorteners and app stores are refused with a logged reason.
- The scanner never claims a shop is down. One failed load can also mean blocking or a temporary error. Mattis checks removals and the 14-day follow-up by hand.

## 3. One case per domain

- The case domain is the registered domain: `www.fake.se`, `shop.fake.se` and `fake.se/rea` are one case.
- On shared hosts (the shared-host list, including `myshopify.com`, `myshoplazza.com`, `mybigcommerce.com`, `myshopline.com`, `onshopbase.com`, `bigcartel.com`, plus `tldts` private suffixes such as `square.site` and `web.app`), each shop subdomain is its own case (`a.myshopify.com` and `b.myshopify.com` are two cases), while bare shared hosts and `www.<shared host>` are rejected.
- Shared hosts use the same rule in domain lookup: make no RDAP request, leave registrar and domain age blank, and ignore any old cached registrar data so a platform's registrar is never attached to a shop.
- Endings such as `.co.uk` must be handled correctly, using the Public Suffix List through the `tldts` package.
- Finding the same shop again adds its source to the existing row. It never creates a new row or changes the verdict.
- A shop that copies two brands gets one row per brand, because verdicts belong to a brand. Totals count it as one shop, and each brand counts as affected.
- A shop that moves to a new domain is a new case.

## 4. Hosting company

1. Look up the IP address of the shop's hostname with DNS.
2. If it is in Cloudflare's published ranges, set `host_status` to `behind_cloudflare`, show "hidden behind Cloudflare" and leave `host_name` blank. Never name Cloudflare as the host.
3. Otherwise, look up the IP owner through RDAP, set `host_status` to `found` and save the owner as `host_name`.
4. If the lookup fails, set `host_status` to `unknown` and log why.

The IP owner can be a network or another proxy service rather than the company that rents out the server, so it is a lead to check by hand. Do not try to uncover the server behind Cloudflare.

## 5. Registrar for `.se`

- `.se` has no RDAP service. Ask the registry's WHOIS server (`whois.iis.se`) and save the registrar and creation date. Do not save the holder.
- Set `registrar_source` to `rdap` or `se_whois`.
- Cache successes, space out requests and cap attempts. If it fails, leave the registrar blank and log the manual lookup page.
- Check the registry's terms and rate limits before coding.

## 6. Summary and reports

- **Main number:** brands with at least one confirmed `fake_shop`, divided by brands checked. Show DTC and app brands separately.
- Also show the number of confirmed shops, counted by unique domain.
- A brand counts as checked only when `shop_search_done` is `yes` in `data/brands.csv` and no `shops.csv` row for that brand was skipped as invalid. Mattis sets `shop_search_done` by hand. Any skipped row for a known brand marks it incomplete (`shop_rows_skipped`) so it never counts as "no fakes"; rows that cannot be matched to a brand are recorded in `scan_status.json` (`unmatched_shop_rows`) and warned in `bun run report`. A missing Meta or App Store scan never makes a brand incomplete.
- "Not checked" is never shown as "no fake shops".
- Brands with `known_fake_warning` set to `yes` in `data/brands.csv` were chosen because they warn about fakes. They are left out of the share, since they would push it up.
- Reports list shops with screenshot, platform, host, registrar and payment provider. Warn if a confirmed shop has no screenshot.
- App Store clones are optional detail, outside the main number, with unreviewed App Store findings printed directly under the clone line (without marking the main shop number `PROVISIONAL`). Ad numbers are removed until Meta ads become a source.

## Conflicts with the existing code

| Where | Conflict | Status |
| --- | --- | --- |
| `src/shared/schema.ts` | Only ad and app findings existed, and an ad finding needed an ad ID | Fixed in T10 |
| `src/findings-csv.ts` | Shop fields were only read and written for ads | Fixed in T10 |
| `src/capture.ts` | Skipped everything that was not a High or Medium ad | Fixed in T10 |
| `src/site-rules.ts` | URL checks only accepted an ad row | Fixed in T10 |
| `src/site-rules.ts`, platform rules | Mixed shop platforms with payment providers in one list | Fixed in T10 |
| `src/capture.ts` | Cached per hostname without a separate case-domain helper | Fixed in T10 |
| `src/rdap.ts` | Skips the registrar for `.se`; there is no hosting lookup at all | Waits (sections 4 and 5) |
| `src/scan-runner.ts` | Marked every brand incomplete until Meta was scanned | Fixed in T10 |
| `src/scan-runner.ts` | Carried over only known finding types, dropping unreviewed `fake_shop` rows | Fixed in T10 |
| `src/summary.ts` | Main numbers counted brands with confirmed ads that had reach | Fixed in T10 |
| `src/report-builder.ts` | Checked for ad screenshots, never shop screenshots | Fixed in T10 |

## Decisions needed (none block T10)

1. What must Mattis search before marking a brand as checked?
2. Do the 25 global app brands still belong in the test?
3. May registrar data from the `.se` registry be shown in reports to brands?

## Acceptance checks

- A Google-found shop goes from `data/shops.csv` to a report with every ad field missing.
- Ten URLs on one domain give one case with merged sources.
- Two different `myshopify.com` shops give two cases.
- Later: a shop behind Cloudflare shows "hidden behind Cloudflare", not a host name.
- Later: a `.se` shop gets its registrar from a recorded sample answer, and a failed lookup leaves it blank.
- A rerun keeps verdicts and unreviewed shops.
