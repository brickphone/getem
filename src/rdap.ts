import { resolveNs } from "node:dns/promises";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { dirname, join } from "node:path";
import type { Logger } from "./shared/logger.ts";
import type { RdapStatus } from "./shared/schema.ts";

export const RDAP_BASE_URL = "https://rdap.org/domain/";
export const RDAP_MIN_INTERVAL_MS = 1000;
export const RDAP_TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 5;

export const SHARED_HOSTS = [
  "myshopify.com",
  "myshoplazza.com",
  "mybigcommerce.com",
  "myshopline.com",
  "onshopbase.com",
  "bigcartel.com",
  "wixsite.com",
  "webflow.io",
  "vercel.app",
  "netlify.app",
  "pages.dev",
  "github.io",
  "blogspot.com",
] as const;

export interface RdapRateLimiter {
  lastRequestStartedAt?: number;
}

export function createRdapRateLimiter(): RdapRateLimiter {
  return {};
}

const defaultRdapRateLimiter: RdapRateLimiter = createRdapRateLimiter();

export function resetRdapRateLimiter(): void {
  defaultRdapRateLimiter.lastRequestStartedAt = undefined;
}

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;
export type ResolveNsLike = (hostname: string) => Promise<string[]>;
export type SetTimeoutLike = (callback: () => void, ms: number) => unknown;
export type ClearTimeoutLike = (id: unknown) => void;

export interface DomainLookupOptions {
  logger: Logger;
  rawDir?: string;
  rateLimiter?: RdapRateLimiter;
  fetchFn?: FetchLike;
  resolveNsFn?: ResolveNsLike;
  sleepFn?: (ms: number) => Promise<void>;
  nowFn?: () => number;
  setTimeoutFn?: SetTimeoutLike;
  clearTimeoutFn?: ClearTimeoutLike;
  minIntervalMs?: number;
  timeoutMs?: number;
}

export interface DomainLookupResult {
  registrar?: string;
  domain_age_days?: number;
  rdap_status?: RdapStatus;
  nameservers?: string[];
}

interface CachedRdapEntry {
  domain: string;
  queried_domain: string;
  rdap_status: "ok" | "rdap_unsupported";
  registrar?: string;
  registration_date?: string;
}

interface CachedDnsEntry {
  domain: string;
  nameservers: string[];
}

interface RdapEntity {
  handle?: string;
  roles?: string[];
  vcardArray?: unknown[];
}

interface RdapEvent {
  eventAction?: string;
  eventDate?: string;
}

interface RdapPayload {
  title?: string;
  entities?: RdapEntity[];
  events?: RdapEvent[];
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeHostname(domain: string): string {
  return domain.trim().toLowerCase().replace(/\.$/, "");
}

export function isSharedHost(domain: string): boolean {
  const normalized = normalizeHostname(domain);
  if (!normalized) return false;
  return SHARED_HOSTS.some(
    (shared) => normalized === shared || normalized.endsWith(`.${shared}`),
  );
}

export function computeDomainAgeDays(
  registrationDate: string | undefined,
  captureDate: string,
): number | undefined {
  if (!registrationDate) return undefined;
  const regMs = Date.parse(registrationDate);
  const capMs = Date.parse(captureDate);
  if (Number.isNaN(regMs) || Number.isNaN(capMs)) return undefined;
  return Math.max(0, Math.floor((capMs - regMs) / 86_400_000));
}

function readJsonCache<T>(path: string): T | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function writeJsonCache(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data, null, 2), "utf8");
}

function extractRegistrar(payload: RdapPayload): string | undefined {
  if (!Array.isArray(payload.entities)) return undefined;
  const registrarEntity = payload.entities.find(
    (e) => Array.isArray(e.roles) && e.roles.includes("registrar"),
  );
  if (!registrarEntity) return undefined;

  if (
    Array.isArray(registrarEntity.vcardArray) &&
    Array.isArray(registrarEntity.vcardArray[1])
  ) {
    for (const entry of registrarEntity.vcardArray[1]) {
      if (
        Array.isArray(entry) &&
        entry[0] === "fn" &&
        typeof entry[3] === "string" &&
        entry[3].trim().length > 0
      ) {
        return entry[3].trim();
      }
    }
  }

  return registrarEntity.handle?.trim() || undefined;
}

function extractRegistrationDate(payload: RdapPayload): string | undefined {
  if (!Array.isArray(payload.events)) return undefined;
  const regEvent = payload.events.find(
    (e) => e.eventAction === "registration" && typeof e.eventDate === "string",
  );
  return regEvent?.eventDate?.trim() || undefined;
}

async function fetchTextWithTimeout(
  url: string,
  fetchFn: FetchLike,
  timeoutMs: number,
  setTimeoutFn: SetTimeoutLike,
  clearTimeoutFn: ClearTimeoutLike,
): Promise<{ status: number; ok: boolean; finalUrl: string; bodyText: string }> {
  const controller = new AbortController();
  let timerId: unknown;

  const abortPromise = new Promise<never>((_, reject) => {
    const onAbort = () => {
      const reason = controller.signal.reason;
      reject(
        reason instanceof Error
          ? reason
          : new Error(`RDAP request timed out after ${timeoutMs}ms`),
      );
    };
    if (controller.signal.aborted) {
      onAbort();
      return;
    }
    controller.signal.addEventListener("abort", onAbort, { once: true });
  });

  timerId = setTimeoutFn(() => {
    controller.abort(new Error(`RDAP request timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  const workPromise = (async () => {
    let currentUrl = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const res = await fetchFn(currentUrl, {
        method: "GET",
        redirect: "follow",
        signal: controller.signal,
      });

      // Handle manual 3xx responses returned by fake fetch in tests
      if (
        res.status >= 300 &&
        res.status < 400 &&
        hop < MAX_REDIRECTS
      ) {
        const location = res.headers.get("location");
        if (location) {
          currentUrl = new URL(location, currentUrl).toString();
          continue;
        }
      }

      const bodyText = await res.text();
      return {
        status: res.status,
        ok: res.ok,
        finalUrl: res.url || currentUrl,
        bodyText,
      };
    }

    throw new Error("RDAP exceeded maximum redirects");
  })();

  workPromise.catch(() => {});

  try {
    return await Promise.race([workPromise, abortPromise]);
  } finally {
    clearTimeoutFn(timerId);
  }
}

function isRdapOrgNotSupported404(finalUrl: string, bodyText: string): boolean {
  try {
    const host = new URL(finalUrl).hostname.toLowerCase();
    if (host === "rdap.org") {
      return true;
    }
  } catch {
    // Ignore URL parse error and fall back to body check
  }

  return bodyText.toLowerCase().includes("no rdap service is available");
}

async function lookupNameservers(
  domain: string,
  cachePath: string,
  resolveNsFn: ResolveNsLike,
  logger: Logger,
): Promise<string[] | undefined> {
  const cached = readJsonCache<CachedDnsEntry>(cachePath);
  if (cached && Array.isArray(cached.nameservers) && cached.nameservers.length > 0) {
    return cached.nameservers;
  }

  const labels = domain.split(".");
  for (let start = 0; start <= Math.max(0, labels.length - 2); start++) {
    const candidate = labels.slice(start).join(".");
    if (candidate.split(".").length < 2) break;

    try {
      const rawNs = await resolveNsFn(candidate);
      const cleaned = Array.from(
        new Set(
          rawNs
            .map((ns) => ns.trim().toLowerCase().replace(/\.$/, ""))
            .filter((ns) => ns.length > 0),
        ),
      ).sort();

      if (cleaned.length > 0) {
        writeJsonCache(cachePath, { domain, nameservers: cleaned });
        return cleaned;
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (
        (code === "ENODATA" || code === "ENOTFOUND") &&
        candidate.split(".").length > 2
      ) {
        continue;
      }
      logger.warn("DNS NS lookup failed", {
        domain: candidate,
        error: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
  }

  return undefined;
}

export async function lookupDomainData(
  rawDomain: string,
  captureDate: string,
  options: DomainLookupOptions,
): Promise<DomainLookupResult> {
  const domain = normalizeHostname(rawDomain);
  if (!domain || isIP(domain) !== 0 || !domain.includes(".")) {
    return {};
  }

  const {
    logger,
    rawDir = join("data", "raw"),
    rateLimiter = defaultRdapRateLimiter,
    fetchFn = fetch,
    resolveNsFn = resolveNs,
    sleepFn = defaultSleep,
    nowFn = () => Date.now(),
    setTimeoutFn = (cb, ms) => setTimeout(cb, ms),
    clearTimeoutFn = (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
    minIntervalMs = RDAP_MIN_INTERVAL_MS,
    timeoutMs = RDAP_TIMEOUT_MS,
  } = options;

  const sitesDir = join(rawDir, "_sites");
  const rdapCachePath = join(sitesDir, `${domain}.rdap.json`);
  const dnsCachePath = join(sitesDir, `${domain}.dns.json`);

  const nameservers = await lookupNameservers(
    domain,
    dnsCachePath,
    resolveNsFn,
    logger,
  );

  // Shared hosts: leave registrar and age blank (no RDAP lookup)
  if (isSharedHost(domain)) {
    return {
      ...(nameservers ? { nameservers } : {}),
    };
  }

  // Check cached RDAP success / permanent unsupported status
  const cachedRdap = readJsonCache<CachedRdapEntry>(rdapCachePath);
  if (cachedRdap) {
    const ageDays = computeDomainAgeDays(
      cachedRdap.registration_date,
      captureDate,
    );
    return {
      rdap_status: cachedRdap.rdap_status,
      ...(cachedRdap.registrar ? { registrar: cachedRdap.registrar } : {}),
      ...(ageDays !== undefined ? { domain_age_days: ageDays } : {}),
      ...(nameservers ? { nameservers } : {}),
    };
  }

  // .se has no RDAP service — no WHOIS, log rdap_unsupported
  if (domain === "se" || domain.endsWith(".se")) {
    logger.info("rdap_unsupported", { domain, reason: "se_tld" });
    writeJsonCache(rdapCachePath, {
      domain,
      queried_domain: domain,
      rdap_status: "rdap_unsupported",
    } satisfies CachedRdapEntry);

    return {
      rdap_status: "rdap_unsupported",
      ...(nameservers ? { nameservers } : {}),
    };
  }

  async function waitForRdapSlot(): Promise<void> {
    if (rateLimiter.lastRequestStartedAt !== undefined) {
      const waitMs = Math.max(
        0,
        minIntervalMs - (nowFn() - rateLimiter.lastRequestStartedAt),
      );
      if (waitMs > 0) {
        await sleepFn(waitMs);
      }
    }
    rateLimiter.lastRequestStartedAt = nowFn();
  }

  const labels = domain.split(".");
  for (let start = 0; start <= Math.max(0, labels.length - 2); start++) {
    const candidate = labels.slice(start).join(".");
    const candidateLabels = candidate.split(".");
    if (candidateLabels.length < 2) break;

    await waitForRdapSlot();
    const url = `${RDAP_BASE_URL}${encodeURIComponent(candidate)}`;

    try {
      const res = await fetchTextWithTimeout(
        url,
        fetchFn,
        timeoutMs,
        setTimeoutFn,
        clearTimeoutFn,
      );

      if (res.ok) {
        const payload = JSON.parse(res.bodyText) as RdapPayload;
        const registrar = extractRegistrar(payload);
        const registrationDate = extractRegistrationDate(payload);

        writeJsonCache(rdapCachePath, {
          domain,
          queried_domain: candidate,
          rdap_status: "ok",
          ...(registrar ? { registrar } : {}),
          ...(registrationDate ? { registration_date: registrationDate } : {}),
        } satisfies CachedRdapEntry);

        const ageDays = computeDomainAgeDays(registrationDate, captureDate);
        return {
          rdap_status: "ok",
          ...(registrar ? { registrar } : {}),
          ...(ageDays !== undefined ? { domain_age_days: ageDays } : {}),
          ...(nameservers ? { nameservers } : {}),
        };
      }

      if (res.status === 404) {
        if (isRdapOrgNotSupported404(res.finalUrl, res.bodyText)) {
          logger.info("rdap_unsupported", {
            domain,
            queried_domain: candidate,
          });
          writeJsonCache(rdapCachePath, {
            domain,
            queried_domain: candidate,
            rdap_status: "rdap_unsupported",
          } satisfies CachedRdapEntry);

          return {
            rdap_status: "rdap_unsupported",
            ...(nameservers ? { nameservers } : {}),
          };
        }

        // Registry 404 on a subdomain -> strip leftmost label and retry, stopping at 2 labels
        if (candidateLabels.length > 2) {
          continue;
        }
      }

      // Temporary failure or 2-label registry 404: never cache temporary failures
      logger.warn("RDAP lookup failed", {
        domain: candidate,
        status: res.status,
      });
      return {
        rdap_status: "error",
        ...(nameservers ? { nameservers } : {}),
      };
    } catch (err) {
      logger.warn("RDAP lookup error", {
        domain: candidate,
        error: err instanceof Error ? err.message : String(err),
      });
      return {
        rdap_status: "error",
        ...(nameservers ? { nameservers } : {}),
      };
    }
  }

  return {
    rdap_status: "error",
    ...(nameservers ? { nameservers } : {}),
  };
}
