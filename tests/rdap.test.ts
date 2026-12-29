import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RDAP_MIN_INTERVAL_MS,
  SHARED_HOSTS,
  computeDomainAgeDays,
  isSharedHost,
  lookupDomainData,
  resetRdapRateLimiter,
  type FetchLike,
  type ResolveNsLike,
} from "../src/rdap.ts";
import { createLogger } from "../src/shared/logger.ts";

const tempDirs: string[] = [];

function makeTempRawDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "getem-rdap-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  resetRdapRateLimiter();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createFakeClock(startMs = Date.parse("2026-12-21T15:00:00.000Z")) {
  let currentMs = startMs;
  const sleeps: number[] = [];
  return {
    nowFn: () => currentMs,
    sleepFn: async (ms: number) => {
      sleeps.push(ms);
      currentMs += ms;
    },
    sleeps,
    advance: (ms: number) => {
      currentMs += ms;
    },
  };
}

describe("T5 RDAP & DNS domain data", () => {
  test(".se domain logs rdap_unsupported, makes zero RDAP calls, leaves registrar & age blank, and gets nameservers via DNS", async () => {
    const rawDir = makeTempRawDir();
    const clock = createFakeClock();
    const logged: string[] = [];
    const logger = createLogger({
      silent: true,
      sink: (line) => logged.push(line),
    });

    let rdapCalls = 0;
    const fetchFn: FetchLike = async () => {
      rdapCalls += 1;
      return new Response("", { status: 200 });
    };

    const dnsQueries: string[] = [];
    const resolveNsFn: ResolveNsLike = async (host) => {
      dnsQueries.push(host);
      return ["NS2.LOOP.SE.", "ns1.loop.se"];
    };

    const result = await lookupDomainData(
      "fake-ahlens.se",
      "2026-12-21T15:00:00.000Z",
      {
        logger,
        rawDir,
        fetchFn,
        resolveNsFn,
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
      },
    );

    expect(rdapCalls).toBe(0);
    expect(dnsQueries).toEqual(["fake-ahlens.se"]);
    expect(result).toEqual({
      rdap_status: "rdap_unsupported",
      nameservers: ["ns1.loop.se", "ns2.loop.se"],
    });
    expect(result.registrar).toBeUndefined();
    expect(result.domain_age_days).toBeUndefined();
    expect(logged.some((l) => l.includes("rdap_unsupported"))).toBe(true);
  });

  test("404 from rdap.org itself returns rdap_unsupported without stripping labels", async () => {
    const rawDir = makeTempRawDir();
    const clock = createFakeClock();
    const logger = createLogger({ silent: true });

    const requestedUrls: string[] = [];
    const fetchFn: FetchLike = async (input) => {
      requestedUrls.push(String(input));
      return new Response(
        JSON.stringify({
          errorCode: 404,
          title: "No RDAP service is available for this resource",
        }),
        { status: 404 },
      );
    };

    const resolveNsFn: ResolveNsLike = async () => ["ns1.example.nu"];

    const result = await lookupDomainData(
      "shop.fake.nu",
      "2026-12-21T15:00:00.000Z",
      {
        logger,
        rawDir,
        fetchFn,
        resolveNsFn,
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
      },
    );

    expect(requestedUrls).toEqual(["https://rdap.org/domain/shop.fake.nu"]);
    expect(result).toEqual({
      rdap_status: "rdap_unsupported",
      nameservers: ["ns1.example.nu"],
    });
  });

  test("subdomain strips leftmost label on registry 404, stops at two labels, respects 1 req/s, and computes age from capture date", async () => {
    const rawDir = makeTempRawDir();
    const clock = createFakeClock();
    const logger = createLogger({ silent: true });

    const requestedUrls: string[] = [];
    const callTimes: number[] = [];

    const fetchFn: FetchLike = async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.startsWith("https://rdap.org/domain/")) {
        callTimes.push(clock.nowFn());
        const domain = decodeURIComponent(
          url.replace("https://rdap.org/domain/", ""),
        );
        return new Response("", {
          status: 302,
          headers: {
            location: `https://rdap.verisign.com/com/v1/domain/${domain}`,
          },
        });
      }

      if (url.endsWith("/fakebrand.com")) {
        return new Response(
          JSON.stringify({
            entities: [
              {
                roles: ["registrar"],
                vcardArray: [
                  "vcard",
                  [
                    ["version", {}, "text", "4.0"],
                    ["fn", {}, "text", "NameCheap, Inc."],
                  ],
                ],
              },
            ],
            events: [
              {
                eventAction: "registration",
                eventDate: "2026-12-11T15:00:00Z",
              },
            ],
          }),
          { status: 200 },
        );
      }

      return new Response(JSON.stringify({ errorCode: 404, title: "Not Found" }), {
        status: 404,
      });
    };

    const resolveNsFn: ResolveNsLike = async (host) => {
      if (host !== "fakebrand.com") {
        const err = new Error("ENODATA") as NodeJS.ErrnoException;
        err.code = "ENODATA";
        throw err;
      }
      return ["ns1.cloudflare.com", "ns2.cloudflare.com"];
    };

    const captureDate = "2026-12-21T15:00:00.000Z";
    const first = await lookupDomainData(
      "shop.promo.fakebrand.com",
      captureDate,
      {
        logger,
        rawDir,
        fetchFn,
        resolveNsFn,
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
      },
    );

    expect(requestedUrls).toEqual([
      "https://rdap.org/domain/shop.promo.fakebrand.com",
      "https://rdap.verisign.com/com/v1/domain/shop.promo.fakebrand.com",
      "https://rdap.org/domain/promo.fakebrand.com",
      "https://rdap.verisign.com/com/v1/domain/promo.fakebrand.com",
      "https://rdap.org/domain/fakebrand.com",
      "https://rdap.verisign.com/com/v1/domain/fakebrand.com",
    ]);

    // 1 request/s spacing between RDAP queries
    expect(callTimes).toHaveLength(3);
    expect(callTimes[1]! - callTimes[0]!).toBeGreaterThanOrEqual(
      RDAP_MIN_INTERVAL_MS,
    );
    expect(callTimes[2]! - callTimes[1]!).toBeGreaterThanOrEqual(
      RDAP_MIN_INTERVAL_MS,
    );

    expect(first).toEqual({
      rdap_status: "ok",
      registrar: "NameCheap, Inc.",
      domain_age_days: 10,
      nameservers: ["ns1.cloudflare.com", "ns2.cloudflare.com"],
    });

    // Rerun with same captureDate makes zero network/DNS calls and returns identical age even if wall clock advances
    const callsBeforeRerun = requestedUrls.length;
    clock.advance(5 * 86_400_000);
    const second = await lookupDomainData(
      "shop.promo.fakebrand.com",
      captureDate,
      {
        logger,
        rawDir,
        fetchFn,
        resolveNsFn,
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
      },
    );

    expect(requestedUrls.length).toBe(callsBeforeRerun);
    expect(second).toEqual(first);
    expect(computeDomainAgeDays("2026-12-11T15:00:00Z", captureDate)).toBe(10);
  });

  test("stops at two labels on 2-label registry 404 and does not cache temporary RDAP failure", async () => {
    const rawDir = makeTempRawDir();
    const clock = createFakeClock();
    const logger = createLogger({ silent: true });

    const rdapDomains: string[] = [];
    let attempt = 0;

    const fetchFn: FetchLike = async (input) => {
      const url = String(input);
      if (url.startsWith("https://rdap.org/domain/")) {
        const domain = decodeURIComponent(
          url.replace("https://rdap.org/domain/", ""),
        );
        rdapDomains.push(domain);
        attempt += 1;
        if (attempt <= 2) {
          return new Response("", {
            status: 302,
            headers: {
              location: `https://rdap.verisign.com/com/v1/domain/${domain}`,
            },
          });
        }
        return new Response(
          JSON.stringify({
            entities: [{ roles: ["registrar"], handle: "REG-1" }],
            events: [
              { eventAction: "registration", eventDate: "2026-12-01T00:00:00Z" },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const resolveNsFn: ResolveNsLike = async () => ["ns1.test.com"];

    const failed = await lookupDomainData(
      "sub.ghost.com",
      "2026-12-21T00:00:00.000Z",
      {
        logger,
        rawDir,
        fetchFn,
        resolveNsFn,
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
      },
    );

    // Stopped at 2 labels ("ghost.com"), never queried "com"
    expect(rdapDomains).toEqual(["sub.ghost.com", "ghost.com"]);
    expect(failed.rdap_status).toBe("error");
    expect(failed.nameservers).toEqual(["ns1.test.com"]);

    // Second call retries RDAP because temporary failure was NOT cached
    const recovered = await lookupDomainData(
      "sub.ghost.com",
      "2026-12-21T00:00:00.000Z",
      {
        logger,
        rawDir,
        fetchFn,
        resolveNsFn,
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
      },
    );
    expect(recovered.rdap_status).toBe("ok");
    expect(recovered.registrar).toBe("REG-1");
    expect(recovered.domain_age_days).toBe(20);
  });

  test("shared hosts leave registrar and domain_age_days blank with zero RDAP calls", async () => {
    const rawDir = makeTempRawDir();
    const clock = createFakeClock();
    const logger = createLogger({ silent: true });

    let rdapCalls = 0;
    const fetchFn: FetchLike = async () => {
      rdapCalls += 1;
      return new Response("", { status: 200 });
    };
    const resolveNsFn: ResolveNsLike = async () => ["ns1.shopify.com"];

    for (const shared of SHARED_HOSTS) {
      expect(isSharedHost(`fake-store.${shared}`)).toBe(true);
    }
    expect(isSharedHost("notmyshopify.com")).toBe(false);

    const result = await lookupDomainData(
      "scam-ahlens.myshopify.com",
      "2026-12-21T15:00:00.000Z",
      {
        logger,
        rawDir,
        fetchFn,
        resolveNsFn,
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
      },
    );

    expect(rdapCalls).toBe(0);
    expect(result.registrar).toBeUndefined();
    expect(result.domain_age_days).toBeUndefined();
    expect(result.rdap_status).toBeUndefined();
    expect(result.nameservers).toEqual(["ns1.shopify.com"]);
  });

  test("Fix 3: private-suffix and shared-platform hosts (a.square.site, a.web.app, a.myshoplazza.com) make zero RDAP calls and ignore old cached registrar data, while www.fake.com still gets its registrar", async () => {
    const rawDir = makeTempRawDir();
    const clock = createFakeClock();
    const logger = createLogger({ silent: true });

    // Pre-seed stale cached registrar data for all three shared hosts (must be ignored!)
    const sitesDir = join(rawDir, "_sites");
    mkdirSync(sitesDir, { recursive: true });
    for (const host of ["a.square.site", "a.web.app", "a.myshoplazza.com"]) {
      writeFileSync(
        join(sitesDir, `${host}.rdap.json`),
        JSON.stringify({
          domain: host,
          queried_domain: host.split(".").slice(1).join("."),
          rdap_status: "ok",
          registrar: "Platform Registrar Inc.",
          registration_date: "2018-01-01T00:00:00Z",
        }),
        "utf8",
      );
    }

    // Fake RDAP returning a registry 404 (final URL NOT rdap.org) on 3-label subdomains
    // and 200 with registrar on 2-label parent domains -> reproduces the bug without Fix 3!
    const requestedUrls: string[] = [];
    const fetchFn: FetchLike = async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.startsWith("https://rdap.org/domain/")) {
        const domain = decodeURIComponent(
          url.replace("https://rdap.org/domain/", ""),
        );
        return new Response("", {
          status: 302,
          headers: {
            location: `https://rdap.registry.example/v1/domain/${domain}`,
          },
        });
      }
      const queried = url.split("/").pop() ?? "";
      if (queried.split(".").length === 2) {
        return new Response(
          JSON.stringify({
            entities: [{ roles: ["registrar"], handle: `REG-${queried}` }],
            events: [
              { eventAction: "registration", eventDate: "2026-12-10T00:00:00Z" },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ errorCode: 404, title: "Not Found" }), {
        status: 404,
      });
    };

    const resolveNsFn: ResolveNsLike = async () => ["ns1.platform.example"];

    for (const host of ["a.square.site", "a.web.app", "a.myshoplazza.com"]) {
      expect(isSharedHost(host)).toBe(true);
      const res = await lookupDomainData(host, "2026-12-29T00:00:00.000Z", {
        logger,
        rawDir,
        fetchFn,
        resolveNsFn,
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
      });
      expect(res.registrar).toBeUndefined();
      expect(res.domain_age_days).toBeUndefined();
      expect(res.rdap_status).toBeUndefined();
      expect(res.nameservers).toEqual(["ns1.platform.example"]);
    }
    expect(requestedUrls).toEqual([]);

    // Ordinary domain www.fake.com is NOT a shared host -> strips www. on registry 404 and gets fake.com's registrar
    expect(isSharedHost("www.fake.com")).toBe(false);
    const ordinary = await lookupDomainData(
      "www.fake.com",
      "2026-12-29T00:00:00.000Z",
      {
        logger,
        rawDir,
        fetchFn,
        resolveNsFn,
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
      },
    );
    expect(ordinary.rdap_status).toBe("ok");
    expect(ordinary.registrar).toBe("REG-fake.com");
    expect(ordinary.domain_age_days).toBe(19);
    expect(requestedUrls.some((u) => u.endsWith("/fake.com"))).toBe(true);
  });
});
