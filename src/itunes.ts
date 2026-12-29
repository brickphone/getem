import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Logger } from "./shared/logger.ts";
import {
  InfringementItemSchema,
  type Brand,
  type InfringementItem,
  type Storefront,
} from "./shared/schema.ts";

export const DEFAULT_STOREFRONTS: readonly Storefront[] = ["us", "gb", "se"];
export const MIN_REQUEST_INTERVAL_MS = 3500;
export const REQUEST_TIMEOUT_MS = 20_000;
export const MAX_ATTEMPTS = 4;
const ITUNES_SEARCH_URL = "https://itunes.apple.com/search";

export interface ItunesAppResult {
  trackId?: number;
  trackName?: string;
  trackViewUrl?: string;
  artistId?: number;
  artistName?: string;
  sellerName?: string;
  bundleId?: string;
}

export interface ItunesSearchApiResponse {
  resultCount: number;
  results: ItunesAppResult[];
}

export interface CachedItunesResponse {
  fetched_at: string;
  term: string;
  storefront: Storefront;
  response: ItunesSearchApiResponse;
}

export interface ItunesSearchFailure {
  brand_id: string;
  storefront: Storefront;
  term: string;
  attempts: number;
  error: string;
  http_status?: number;
}

export interface ItunesSearchResult {
  findings: InfringementItem[];
  failures: ItunesSearchFailure[];
}

export interface ItunesRateLimiter {
  lastRequestStartedAt?: number;
}

export function createItunesRateLimiter(): ItunesRateLimiter {
  return {};
}

const defaultItunesRateLimiter: ItunesRateLimiter = createItunesRateLimiter();

export function resetItunesRateLimiter(): void {
  defaultItunesRateLimiter.lastRequestStartedAt = undefined;
}

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export type SetTimeoutLike = (callback: () => void, ms: number) => unknown;
export type ClearTimeoutLike = (id: unknown) => void;

export interface ItunesSearchOptions {
  logger: Logger;
  rawDir?: string;
  storefronts?: readonly Storefront[];
  rateLimiter?: ItunesRateLimiter;
  fetchFn?: FetchLike;
  sleepFn?: (ms: number) => Promise<void>;
  nowFn?: () => number;
  setTimeoutFn?: SetTimeoutLike;
  clearTimeoutFn?: ClearTimeoutLike;
  minIntervalMs?: number;
  baseBackoffMs?: number;
  timeoutMs?: number;
  maxAttempts?: number;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripAccents(value: string): string {
  return value
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase();
}

export function trackNameMatchesTerm(trackName: string, term: string): boolean {
  const normalizedTrack = stripAccents(trackName).replace(/\s+/g, " ").trim();
  const normalizedTerm = stripAccents(term).replace(/\s+/g, " ").trim();
  if (!normalizedTrack || !normalizedTerm) return false;

  if (normalizedTerm.length < 4) {
    const escaped = escapeRegExp(normalizedTerm).replace(/\s+/g, "\\s+");
    const pattern = new RegExp(
      `(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`,
      "u",
    );
    return pattern.test(normalizedTrack);
  }

  return normalizedTrack.includes(normalizedTerm);
}

export function hashSearchTerm(term: string): string {
  return createHash("sha256")
    .update(term.normalize("NFC"))
    .digest("hex")
    .slice(0, 16);
}

function getCachePath(
  rawDir: string,
  brandId: string,
  storefront: Storefront,
  term: string,
): string {
  const hash = hashSearchTerm(term);
  return join(rawDir, brandId, "itunes", `${storefront}_${hash}.json`);
}

function readCache(cachePath: string): CachedItunesResponse | undefined {
  if (!existsSync(cachePath)) return undefined;
  try {
    const raw = readFileSync(cachePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<CachedItunesResponse>;
    if (
      typeof parsed.fetched_at === "string" &&
      typeof parsed.term === "string" &&
      typeof parsed.storefront === "string" &&
      parsed.response &&
      Array.isArray(parsed.response.results)
    ) {
      return parsed as CachedItunesResponse;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function writeCache(cachePath: string, payload: CachedItunesResponse): void {
  mkdirSync(dirname(cachePath), { recursive: true });
  writeFileSync(cachePath, JSON.stringify(payload, null, 2), "utf8");
}

function isRetryableStatus(status: number): boolean {
  return status === 403 || status === 429 || (status >= 500 && status <= 599);
}

function buildSearchUrl(term: string, storefront: Storefront): string {
  const url = new URL(ITUNES_SEARCH_URL);
  url.searchParams.set("term", term);
  url.searchParams.set("country", storefront);
  url.searchParams.set("entity", "software");
  url.searchParams.set("limit", "10");
  return url.toString();
}

interface TimedResponse {
  status: number;
  ok: boolean;
  bodyText?: string;
}

async function fetchWithBodyTimeout(
  url: string,
  fetchFn: FetchLike,
  timeoutMs: number,
  setTimeoutFn: SetTimeoutLike,
  clearTimeoutFn: ClearTimeoutLike,
): Promise<TimedResponse> {
  const controller = new AbortController();
  let timerId: unknown;

  const abortPromise = new Promise<never>((_, reject) => {
    const onAbort = () => {
      const reason = controller.signal.reason;
      reject(
        reason instanceof Error
          ? reason
          : new Error(`Request timed out after ${timeoutMs}ms`),
      );
    };

    if (controller.signal.aborted) {
      onAbort();
      return;
    }

    controller.signal.addEventListener("abort", onAbort, { once: true });
  });

  timerId = setTimeoutFn(() => {
    controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  const workPromise = (async (): Promise<TimedResponse> => {
    const res = await fetchFn(url, { method: "GET", signal: controller.signal });
    if (!res.ok) {
      return { status: res.status, ok: false };
    }
    const bodyText = await res.text();
    return { status: res.status, ok: true, bodyText };
  })();

  // Prevent unhandled rejection if abortPromise wins before workPromise settles
  workPromise.catch(() => {});

  try {
    return await Promise.race([workPromise, abortPromise]);
  } finally {
    clearTimeoutFn(timerId);
  }
}

export async function searchItunesForBrand(
  brand: Brand,
  options: ItunesSearchOptions,
): Promise<ItunesSearchResult> {
  if (brand.segment !== "app") {
    return { findings: [], failures: [] };
  }

  const {
    logger,
    rawDir = join("data", "raw"),
    storefronts = DEFAULT_STOREFRONTS,
    rateLimiter = defaultItunesRateLimiter,
    fetchFn = fetch,
    sleepFn = defaultSleep,
    nowFn = () => Date.now(),
    setTimeoutFn = (cb, ms) => setTimeout(cb, ms),
    clearTimeoutFn = (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
    minIntervalMs = MIN_REQUEST_INTERVAL_MS,
    baseBackoffMs = MIN_REQUEST_INTERVAL_MS,
    timeoutMs = REQUEST_TIMEOUT_MS,
    maxAttempts = MAX_ATTEMPTS,
  } = options;

  async function waitForSpacing(extraDelayMs = 0): Promise<void> {
    const requiredSinceLast =
      rateLimiter.lastRequestStartedAt === undefined
        ? 0
        : Math.max(0, minIntervalMs - (nowFn() - rateLimiter.lastRequestStartedAt));
    const waitMs = Math.max(requiredSinceLast, extraDelayMs);
    if (waitMs > 0) {
      await sleepFn(waitMs);
    }
  }

  async function fetchTermStorefront(
    term: string,
    storefront: Storefront,
  ): Promise<
    | { ok: true; data: CachedItunesResponse }
    | { ok: false; failure: ItunesSearchFailure }
  > {
    const cachePath = getCachePath(rawDir, brand.brand_id, storefront, term);
    const cached = readCache(cachePath);
    if (cached) {
      return { ok: true, data: cached };
    }

    const url = buildSearchUrl(term, storefront);
    let lastError = "Unknown error";
    let lastStatus: number | undefined;
    let attemptsMade = 0;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      attemptsMade = attempt;
      const backoffMs =
        attempt === 1 ? 0 : baseBackoffMs * 2 ** (attempt - 2);
      await waitForSpacing(backoffMs);

      rateLimiter.lastRequestStartedAt = nowFn();

      try {
        const res = await fetchWithBodyTimeout(
          url,
          fetchFn,
          timeoutMs,
          setTimeoutFn,
          clearTimeoutFn,
        );
        lastStatus = res.status;

        if (res.ok) {
          let json: Partial<ItunesSearchApiResponse>;
          try {
            json = JSON.parse(res.bodyText ?? "") as Partial<ItunesSearchApiResponse>;
          } catch (parseErr) {
            lastError = `Invalid JSON in iTunes response: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`;
            break;
          }

          if (!json || !Array.isArray(json.results)) {
            lastError = "Invalid iTunes API response: missing results array";
            break;
          }

          const payload: CachedItunesResponse = {
            fetched_at: new Date(nowFn()).toISOString(),
            term,
            storefront,
            response: {
              resultCount:
                typeof json.resultCount === "number"
                  ? json.resultCount
                  : json.results.length,
              results: json.results,
            },
          };

          writeCache(cachePath, payload);
          return { ok: true, data: payload };
        }

        lastError = `HTTP ${res.status}`;
        if (!isRetryableStatus(res.status)) {
          break;
        }
      } catch (err) {
        lastStatus = undefined;
        lastError = err instanceof Error ? err.message : String(err);
      }
    }

    const failure: ItunesSearchFailure = {
      brand_id: brand.brand_id,
      storefront,
      term,
      attempts: attemptsMade,
      error: lastError,
      ...(lastStatus !== undefined ? { http_status: lastStatus } : {}),
    };

    logger.error("iTunes search failed", failure);
    return { ok: false, failure };
  }

  // Keyed by finding_id (`app_${storefront}_${app_id}`) to deduplicate across terms per storefront
  const bestByFindingId = new Map<string, InfringementItem>();
  const failures: ItunesSearchFailure[] = [];

  for (const storefront of storefronts) {
    for (const term of brand.search_terms) {
      const result = await fetchTermStorefront(term, storefront);
      if (!result.ok) {
        failures.push(result.failure);
        continue;
      }

      const { fetched_at, response } = result.data;

      for (let idx = 0; idx < response.results.length; idx++) {
        const rank = idx + 1; // 1-based position before any filtering
        const app = response.results[idx];
        if (!app || typeof app !== "object") {
          logger.warn("Skipping malformed iTunes result entry", {
            brand_id: brand.brand_id,
            storefront,
            term,
            rank,
          });
          continue;
        }

        const missingFields: string[] = [];
        if (app.trackId === undefined || app.trackId === null) {
          missingFields.push("trackId");
        }
        if (app.artistId === undefined || app.artistId === null) {
          missingFields.push("artistId");
        }
        if (!app.trackName || !app.trackName.trim()) {
          missingFields.push("trackName");
        }
        if (!app.trackViewUrl || !app.trackViewUrl.trim()) {
          missingFields.push("trackViewUrl");
        }

        if (missingFields.length > 0) {
          logger.warn("Skipping iTunes result with missing required fields", {
            brand_id: brand.brand_id,
            storefront,
            term,
            rank,
            missingFields,
          });
          continue;
        }

        const appId = String(app.trackId);
        const developerId = String(app.artistId);
        const trackName = app.trackName!;
        const trackViewUrl = app.trackViewUrl!;

        // Never flag official developer or official app ID
        if (
          brand.official_developer_id &&
          developerId === brand.official_developer_id
        ) {
          continue;
        }
        if (brand.app_store_id && appId === brand.app_store_id) {
          continue;
        }

        const matchedTerm = trackNameMatchesTerm(trackName, term)
          ? term
          : brand.search_terms.find((candidateTerm) =>
              trackNameMatchesTerm(trackName, candidateTerm),
            );
        if (!matchedTerm) {
          continue;
        }

        const flagReason = brand.official_developer_id
          ? `app_name_match:${matchedTerm}`
          : `app_name_match:${matchedTerm}; official_developer_unknown`;

        const developerName =
          app.sellerName?.trim() || app.artistName?.trim() || undefined;

        const findingId = `app_${storefront}_${appId}`;
        const parsed = InfringementItemSchema.safeParse({
          finding_id: findingId,
          type: "app_store",
          brand_id: brand.brand_id,
          segment: brand.segment,
          brand_name: brand.brand_name,
          flag_reason: flagReason,
          review_url: trackViewUrl,
          detected_at: fetched_at,
          verdict: "",
          storefront,
          app_id: appId,
          app_name: trackName,
          developer_id: developerId,
          ...(developerName ? { developer_name: developerName } : {}),
          rank,
        });

        if (!parsed.success) {
          logger.warn("Skipping iTunes result with invalid fields", {
            brand_id: brand.brand_id,
            storefront,
            term,
            rank,
            app_id: appId,
            issues: parsed.error.issues.map(
              (issue) => `${issue.path.join(".") || "item"}: ${issue.message}`,
            ),
          });
          continue;
        }

        const candidate = parsed.data;
        const existing = bestByFindingId.get(findingId);
        if (
          !existing ||
          (existing.type === "app_store" &&
            candidate.type === "app_store" &&
            candidate.rank < existing.rank)
        ) {
          bestByFindingId.set(findingId, candidate);
        }
      }
    }
  }

  return {
    findings: Array.from(bestByFindingId.values()),
    failures,
  };
}
