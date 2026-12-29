# API Verification Findings (T0)

Verified on **2026-12-21** on Windows (T0 stays open until live authenticated Meta checks pass).

> **Direction changed on 2026-12-29:** the case is now a fake shop, not an ad (see [spec.md](spec.md)). The Meta checks below are paused and only matter if Meta ads become a source. The `.se` and hosting checks are in section 5.

## Summary Status

| Check | Status | Notes |
| --- | --- | --- |
| Meta Ad Library API v27.0 endpoint reachability | **CONFIRMED (unauth)** | `GET /v27.0/ads_archive` responds with `facebook-api-version: v27.0`. |
| Meta nested reach fields & `se_reach` (live) | **BLOCKED** | No `META_ACCESS_TOKEN` in `.env` or environment; unauthenticated call returned HTTP 500 `OAuthException` code `1`. |
| Meta `limit` & cursor paging (live) | **BLOCKED** | Requires `META_ACCESS_TOKEN`. |
| Meta rate limits / error 613 (live) | **BLOCKED** | Requires `META_ACCESS_TOKEN`. |
| Meta token lifetime (live) | **BLOCKED** | Requires `META_ACCESS_TOKEN` + app credentials (`debug_token`). |
| Meta identity-verification requirements (live) | **BLOCKED** | Requires a Meta account + developer app test call. |
| Meta Terms / spec decision on Playwright & `ad_snapshot_url` | **DECIDED (NO PLAYWRIGHT ON META)** | Never load `ad_snapshot_url` or any Meta page with Playwright. Output `https://www.facebook.com/ads/library/?id=<AD_ID>` for manual review. |
| iTunes Search API app fields (`sellerName`, etc.) | **CONFIRMED LIVE** | HTTP 200; `sellerName` is present in live responses alongside `artistName`, `bundleId`, `trackId`, `sellerUrl`, etc. |
| `.se` support in RDAP (`rdap.org` & IANA bootstrap) | **CONFIRMED LIVE (UNSUPPORTED)** | `rdap.org/domain/google.se` returns HTTP 404 (`No RDAP service is available for this resource`); IANA `dns.json` has no `"se"` entry. `.com` works via 302 redirect to Verisign. |

---

## 1. Meta Ad Library API (`v27.0`)

### Documented Baseline & Unverified Claims
- Endpoint: `GET https://graph.facebook.com/v27.0/ads_archive`
- Seen in v27.0 docs: `search_type` (`KEYWORD_UNORDERED` / `KEYWORD_EXACT_PHRASE`), 100-character search limit on `search_terms`, `eu_total_reach`, `age_country_gender_reach_breakdown`, `total_reach_by_location`, and error `613` for rate limits.
- **`se_reach` definition (project spec):**
  - `se_reach` is the sum of `male + female + unknown` across all `age_gender_breakdowns` entries where `country === "SE"` inside `age_country_gender_reach_breakdown`.
  - **Do not divide `se_reach` by anything** (store the raw sum, not a ratio/share).
  - **Missing breakdown = blank (`undefined` / empty CSV cell), NOT `0`.**
  - (`eu_total_reach` is the all-EU total; `total_reach_by_location` is regional totals such as `EU`/`UK`/`BR` — live payload structure still pending verification.)
- **Items marked UNVERIFIED (no primary Meta source URL verified directly yet, and not yet tested live):**
  - **5,000-record deep-pagination cap:** **UNVERIFIED** (seen only in third-party commentary; must be verified against official docs or live paging).
  - **Error subcode `2332002` for missing identity verification:** **UNVERIFIED** (reported in developer community discussions; not verified against primary Meta docs or a live call).
  - **12-month commercial EU/UK ad history retention window:** **UNVERIFIED** (not yet verified directly against primary Meta v27.0 docs or a live query).
  - **Token lifetimes (1–2 hours short-lived, ~60 days long-lived via `fb_exchange_token`):** **UNVERIFIED** (commonly documented in Meta Login token docs at `https://developers.facebook.com/docs/facebook-login/guides/access-tokens/get-long-lived`, but not directly fetched or verified live with `debug_token`).

### Live Verification Status
- **Endpoint check (unauthenticated):** `GET https://graph.facebook.com/v27.0/ads_archive?ad_reached_countries=["SE"]&search_terms=Spotify` returned HTTP `500` with response header `facebook-api-version: v27.0`, confirming `v27.0` is live.
- **Authenticated live checks (nested reach fields & `se_reach`, `limit`/paging, rate limits, token lifetime, identity verification):** **BLOCKED** — no `META_ACCESS_TOKEN` is present in `.env` or environment variables.
  - Exact error observed without token:
    `HTTP 500 Internal Server Error` — `OAuthException` code `1`: `"An unknown error has occurred."`

### Redacted Sample Response (Meta Ad Library API — Live Unauthenticated Error)
```json
{
  "error": {
    "message": "An unknown error has occurred.",
    "type": "OAuthException",
    "code": 1,
    "fbtrace_id": "<REDACTED>"
  }
}
```
> **Security rule:** Never log, print, commit, or write `ad_snapshot_url` (which embeds `access_token=...`) to any output file, CSV, report, or log.

---

## 2. Meta Ad Snapshot Rendering & Terms Decision

- **Spec decision:** **Never load `ad_snapshot_url` or any Meta page with Playwright.**
- **Manual review URL:** Output `https://www.facebook.com/ads/library/?id=<AD_ID>` (token-free public link) for human reviewers.
- **Terms note:** Meta's Terms of Service (Section 3.2.3) and Automated Data Collection Terms restrict automated access/collection from Meta products without prior written permission regardless of login state, and loading `ad_snapshot_url` in an automated browser risks exposing the embedded `access_token`.
- *(Live Playwright snapshot check is no longer needed under this spec decision.)*

---

## 3. iTunes Search API (Apple App Store)

### Live Verification
- **Request:** `GET https://itunes.apple.com/search?term=Spotify&country=se&entity=software&limit=1`
- **Result:** **CONFIRMED LIVE** — HTTP `200 OK`, no auth required.
- **Confirmed fields relevant to clone detection:**
  - `sellerName`: **CONFIRMED PRESENT** (`"Spotify"`)
  - `artistName` (`"Spotify"`), `artistId` (`324684583`), `artistViewUrl`
  - `bundleId` (`"com.spotify.client"`)
  - `trackId` (`324684580`), `trackName` (`"Spotify: Musik och poddar"`), `trackCensoredName`, `trackViewUrl`
  - `sellerUrl` (`"https://www.spotify.com/"`)
  - `releaseDate`, `currentVersionReleaseDate`, `version`
  - `averageUserRating`, `userRatingCount`, `averageUserRatingForCurrentVersion`, `userRatingCountForCurrentVersion`
  - `price`, `formattedPrice` (`"Gratis"`), `currency` (`"SEK"`)
  - `primaryGenreName`, `genres`, `artworkUrl60`, `artworkUrl100`, `artworkUrl512`, `screenshotUrls`, `description`
- **Rate limit:** Documented by Apple as approximately **20 calls/minute** per IP (429 throttling if exceeded; not stress-tested in T0).

### Redacted Sample Response (iTunes Search API — Live HTTP 200, Trimmed)
```json
{
  "resultCount": 1,
  "results": [
    {
      "wrapperType": "software",
      "kind": "software",
      "trackId": 324684580,
      "trackName": "Spotify: Musik och poddar",
      "bundleId": "com.spotify.client",
      "sellerName": "Spotify",
      "artistName": "Spotify",
      "artistId": 324684583,
      "sellerUrl": "https://www.spotify.com/",
      "trackViewUrl": "https://apps.apple.com/se/app/spotify-musik-och-poddar/id324684580?uo=4",
      "releaseDate": "2009-09-07T00:00:24Z",
      "currentVersionReleaseDate": "2026-12-17T07:12:30Z",
      "version": "9.2.10",
      "price": 0.0,
      "formattedPrice": "Gratis",
      "currency": "SEK",
      "averageUserRating": 4.68527,
      "userRatingCount": 1532323,
      "primaryGenreName": "Music",
      "genres": ["Musik", "Underhållning"],
      "artworkUrl100": "https://is1-ssl.mzstatic.com/image/thumb/.../100x100bb.jpg",
      "description": "<REDACTED_TRUNCATED>"
    }
  ]
}
```

---

## 4. RDAP (`.se` Support & `rdap.org`)

### Live Verification
- **`.se` lookup via `rdap.org`:** `GET https://rdap.org/domain/google.se`
  - **CONFIRMED LIVE: NOT SUPPORTED.** Returned **HTTP `404 Not Found`** (`Content-Type: application/rdap+json`).
- **IANA RDAP DNS Bootstrap:** `GET https://data.iana.org/rdap/dns.json`
  - **CONFIRMED LIVE:** No `"se"` TLD entry exists in IANA's bootstrap file.
- **Control check (`.com`) via `rdap.org`:** `GET https://rdap.org/domain/example.com`
  - **CONFIRMED LIVE:** Returned **HTTP `302 Found`** -> `Location: https://rdap.verisign.com/com/v1/domain/example.com`, which returned **HTTP `200 OK`** RDAP JSON with registration/expiration dates, registrar entity, status codes, and nameservers.
- **Rate limit:** `rdap.org` allows **10 requests per 10 seconds** per IP (HTTP `429` if exceeded; not stress-tested in T0).
- **Spec decision for `.se` domains:**
  - Leave `registrar` and domain age blank (`undefined` / empty CSV cell) and log `rdap_unsupported`.
  - **No WHOIS.**
  - Get nameservers via DNS lookup (`NS` records).

### Redacted Sample Responses (RDAP — Live)

#### `.se` Response (`GET https://rdap.org/domain/google.se` — HTTP 404)
```json
{
  "rdapConformance": ["rdap_level_0"],
  "lang": "en",
  "errorCode": 404,
  "title": "No RDAP service is available for this resource"
}
```

#### `.com` Control Response (`GET https://rdap.org/domain/example.com` -> Verisign — HTTP 200, Redacted/Trimmed)
```json
{
  "objectClassName": "domain",
  "handle": "<REDACTED_HANDLE>",
  "ldhName": "EXAMPLE.COM",
  "status": [
    "client delete prohibited",
    "client transfer prohibited",
    "client update prohibited"
  ],
  "entities": [
    {
      "objectClassName": "entity",
      "handle": "376",
      "roles": ["registrar"],
      "publicIds": [{ "type": "IANA Registrar ID", "identifier": "376" }],
      "vcardArray": [
        "vcard",
        [
          ["version", {}, "text", "4.0"],
          ["fn", {}, "text", "RESERVED-Internet Assigned Numbers Authority"]
        ]
      ]
    }
  ],
  "events": [
    { "eventAction": "registration", "eventDate": "1995-08-14T04:00:00Z" },
    { "eventAction": "expiration", "eventDate": "2027-08-13T04:00:00Z" },
    { "eventAction": "last changed", "eventDate": "2026-08-14T08:01:43Z" },
    { "eventAction": "last update of RDAP database", "eventDate": "2026-12-21T13:53:38Z" }
  ],
  "nameservers": [
    { "objectClassName": "nameserver", "ldhName": "ELLIOTT.NS.CLOUDFLARE.COM" },
    { "objectClassName": "nameserver", "ldhName": "HERA.NS.CLOUDFLARE.COM" }
  ],
  "rdapConformance": [
    "rdap_level_0",
    "icann_rdap_technical_implementation_guide_1",
    "icann_rdap_response_profile_1"
  ]
}
```

---

## 5. Shop lookups: `.se` registrar and hosting (checked 2026-12-29)

One live request each. No rate limits were tested.

| Check | Result |
| --- | --- |
| `.se` in the IANA RDAP list (`https://data.iana.org/rdap/dns.json`) | Still not listed |
| `.se` registry WHOIS (`whois.iis.se`, port 43, `google.se`) | **Works.** Returned `registrar`, `created`, `expires` and `nserver` |
| IP owner through `https://rdap.org/ip/23.227.38.65` | **Works.** Returned `SHOPIFY-NET` |
| Cloudflare address ranges (`https://www.cloudflare.com/ips-v4`) | **Works.** Plain list of ranges, usable to detect Cloudflare |

- The WHOIS answer says that information passed to a third party must be passed on in its entirety, and that it must not be used to target advertising. Whether we may show the registrar in a brand report is **undecided**.
- The "No WHOIS" decision in section 4 still applies to the current code. The draft shop-first spec proposes changing it for `.se`.
