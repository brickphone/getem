# Shop-first scanner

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

**Input:** a hand-filled `data/shops.csv` with `brand_id`, `shop_url`, `source` and `note`. The note is optional and goes into `flag_reason`. Automated search is not part of this draft.

## 2. Capture any shop URL

- Capture takes a shop URL, not an ad. There is no severity filter.
- All passive rules stay: one normal page load per hostname, and no clicks, carts, forms, logins or retries.
- Official domains, Meta pages, link shorteners and app stores are refused with a logged reason.
- The scanner never claims a shop is down. One failed load can also mean blocking or a temporary error. Mattis checks removals and the 14-day follow-up by hand.

## 3. One case per domain

- The case domain is the registered domain: `www.fake.se`, `shop.fake.se` and `fake.se/rea` are one case.
- On shared hosts, the full hostname is the case: `a.myshopify.com` and `b.myshopify.com` are two cases.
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
- A brand counts as checked only when `shop_search_done` is `yes` in `data/brands.csv`. Mattis sets this by hand. A missing Meta or App Store scan never makes a brand incomplete.
- "Not checked" is never shown as "no fake shops".
- Brands with `known_fake_warning` set to `yes` in `data/brands.csv` were chosen because they warn about fakes. They are left out of the share, since they would push it up.
- Reports list shops with screenshot, platform, host, registrar and payment provider. Warn if a confirmed shop has no screenshot.
- App Store clones are optional detail, outside the main number. Ad numbers are removed until Meta ads become a source.

## Conflicts with the existing code

| Where (on `main` unless noted) | Conflict |
| --- | --- |
| `src/shared/schema.ts:156`, `:217` | Only ad and app findings exist, and an ad finding needs an ad ID |
| `src/findings-csv.ts` | Shop fields are only read and written for ads |
| `src/capture.ts:383` | Skips everything that is not a High or Medium ad |
| `src/site-rules.ts:206` | URL checks only accept an ad row |
| `src/site-rules.ts`, platform rules | Mixes shop platforms with payment providers in one list |
| `src/capture.ts:396` | Caches per hostname, which is right for page loads but is not the case domain |
| `src/rdap.ts:364` | Skips the registrar for `.se`; there is no hosting lookup at all |
| `src/scan-runner.ts` | Marks every brand incomplete until Meta is scanned, so no brand could ever count |
| `src/scan-runner.ts:199` (PR #2) | Carries over only known finding types, so an unreviewed `fake_shop` row would be dropped on the next scan |
| `src/summary.ts:241` | Main numbers count brands with confirmed ads that have reach |
| `src/report-builder.ts:152` | Checks for ad screenshots, never shop screenshots |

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
