import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import { istanbulPlugin } from "@isagentready/coverage-instrument";
import * as Arr from "effect/Array";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { vi } from "vite-plus/test";
import { workerCoverageBuild } from "../src/config/workerCoverage.ts";
import {
  apiCoverageConfig,
  apiCoverageSettings,
  type DeliverCoverage,
  FALLOW_PROJECT_ID,
  hasValidCoverageEnv,
  makeApiCoverage,
} from "../src/fallowCloud/apiCoverage.ts";
import { makeIngestClient } from "../src/fallowCloud/ingestClient.ts";
import { makeCoverageRelay } from "../src/fallowCloud/relay.ts";
import { makeRelayStore } from "../src/fallowCloud/relayStore.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";
/** Test values with the prefixes of ingest keys. They are not keys of Fallow Cloud. */
const TEST_PUB_KEY = "fallow_pub_k1_api-test-value";
const TEST_SRV_KEY = "fallow_srv_k1_api-test-value";
const ENDPOINT = "http://fallow.test";

type Sent = { readonly url: string; readonly body: string };

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const bodyBytes = (body: RequestInit["body"]): Buffer =>
  typeof body === "string"
    ? Buffer.from(body)
    : Buffer.from(body instanceof Uint8Array ? body : []);

const recordFetch = (): Array<Sent> => {
  const sent: Array<Sent> = [];
  vi.stubGlobal("fetch", (input: string | URL, init: RequestInit): Promise<Response> => {
    const bytes = bodyBytes(init.body);
    const gzip = new Headers(init.headers).get("content-encoding") === "gzip";
    sent.push({ url: String(input), body: (gzip ? gunzipSync(bytes) : bytes).toString() });
    return Promise.resolve(new Response(null, { status: 202 }));
  });
  return sent;
};

let loads = 0;

const loadModuleAt = (path: string) =>
  Effect.gen(function* () {
    const result = yield* Effect.promise(() =>
      istanbulPlugin("/repo").transform.handler(
        "export const counted = () => 1;\nexport const unused = () => 2;\n",
        `/repo/${path}`,
      ),
    );
    loads += 1;
    const source = `${result?.code ?? ""}\n// load ${loads}`;
    const module: unknown = yield* Effect.promise(
      () => import(`data:text/javascript,${encodeURIComponent(source)}`),
    );
    const counted: unknown =
      typeof module === "object" ? Reflect.get(module ?? {}, "counted") : null;
    return (): void => {
      if (typeof counted === "function") {
        counted();
      }
    };
  });

type Observation = {
  readonly filePath: string;
  readonly functionName: string;
  readonly hitCount: number;
  readonly trackingState: string;
};

const isObservation = (value: unknown): value is Observation =>
  typeof value === "object" &&
  value !== null &&
  typeof Reflect.get(value, "filePath") === "string" &&
  typeof Reflect.get(value, "functionName") === "string" &&
  typeof Reflect.get(value, "hitCount") === "number" &&
  typeof Reflect.get(value, "trackingState") === "string";

const observationsIn = (value: unknown): ReadonlyArray<Observation> =>
  isObservation(value)
    ? [value]
    : typeof value === "object" && value !== null
      ? Arr.flatMap(Reflect.ownKeys(value), (key) => observationsIn(Reflect.get(value, key)))
      : [];

const observed = (sent: ReadonlyArray<Sent>) =>
  Effect.forEach(sent, (request) => decodeJson(request.body)).pipe(
    Effect.map((bodies) =>
      Arr.map(
        Arr.flatMap(bodies, observationsIn),
        (entry) =>
          `${entry.filePath}:${entry.functionName}:${entry.trackingState}:${entry.hitCount}`,
      ),
    ),
  );

beforeEach(() => {
  Reflect.deleteProperty(globalThis, "__coverage__");
});

afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(globalThis, "__coverage__");
});

describe("workerCoverageBuild", () => {
  it("keeps oxc-coverage-instrument external and adds no plugin without valid keys", () => {
    const off = workerCoverageBuild({});
    expect(off.build.input.external).toContain("oxc-coverage-instrument");
    expect(off.build.input.external).toContain("lightningcss");
    expect(off.build.input.external).toContain("fsevents");
    expect(off.build.input.plugins).toBeUndefined();

    expect(
      workerCoverageBuild({ FALLOW_INGEST_KEY: "fallow_live_k1_full", FALLOW_COMMIT_SHA: SHA })
        .build.input.plugins,
    ).toBeUndefined();
    expect(
      workerCoverageBuild({ FALLOW_INGEST_KEY: "fallow_read_k1_read", FALLOW_COMMIT_SHA: SHA })
        .build.input.plugins,
    ).toBeUndefined();
  });

  it("adds istanbulPlugin for publishable and server-ingest keys with a full commit SHA", () => {
    for (const key of [TEST_PUB_KEY, TEST_SRV_KEY]) {
      const props = workerCoverageBuild({ FALLOW_INGEST_KEY: key, FALLOW_COMMIT_SHA: SHA });
      expect(Arr.map(props.build.input.plugins ?? [], (plugin) => plugin.name)).toEqual([
        "isagentready:istanbul",
      ]);
      expect(props.build.input.external).toContain("oxc-coverage-instrument");
    }
  });
});

describe("apiCoverageConfig", () => {
  const resolveConfig = (env: Record<string, string>) =>
    Effect.runSync(
      Effect.provideService(
        apiCoverageConfig,
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown(env),
      ),
    );

  it("is off without a key, with a full or read key, or without a 40-hex commit SHA", () => {
    expect(resolveConfig({})).toBeNull();
    expect(resolveConfig({ FALLOW_COMMIT_SHA: SHA })).toBeNull();
    expect(
      resolveConfig({ FALLOW_INGEST_KEY: "fallow_live_k1_full", FALLOW_COMMIT_SHA: SHA }),
    ).toBeNull();
    expect(
      resolveConfig({ FALLOW_INGEST_KEY: "fallow_read_k1_read", FALLOW_COMMIT_SHA: SHA }),
    ).toBeNull();
    expect(
      resolveConfig({ FALLOW_INGEST_KEY: TEST_PUB_KEY, FALLOW_COMMIT_SHA: "abc123" }),
    ).toBeNull();
  });

  it("rejects invalid, full, or incomplete credentials in hasValidCoverageEnv before Config binds them", () => {
    expect(hasValidCoverageEnv({})).toBe(false);
    expect(hasValidCoverageEnv({ FALLOW_INGEST_KEY: "fallow_live_k1_full" })).toBe(false);
    expect(
      hasValidCoverageEnv({ FALLOW_INGEST_KEY: "fallow_live_k1_full", FALLOW_COMMIT_SHA: SHA }),
    ).toBe(false);
    expect(
      hasValidCoverageEnv({ FALLOW_INGEST_KEY: "fallow_read_k1_read", FALLOW_COMMIT_SHA: SHA }),
    ).toBe(false);
    expect(hasValidCoverageEnv({ FALLOW_INGEST_KEY: TEST_PUB_KEY })).toBe(false);
    expect(
      hasValidCoverageEnv({ FALLOW_INGEST_KEY: TEST_PUB_KEY, FALLOW_COMMIT_SHA: "abc123" }),
    ).toBe(false);
    expect(hasValidCoverageEnv({ FALLOW_INGEST_KEY: TEST_PUB_KEY, FALLOW_COMMIT_SHA: SHA })).toBe(
      true,
    );
    expect(hasValidCoverageEnv({ FALLOW_INGEST_KEY: TEST_SRV_KEY, FALLOW_COMMIT_SHA: SHA })).toBe(
      true,
    );
  });

  it("reads publishable and server-ingest keys with default or custom endpoint and project", () => {
    expect(resolveConfig({ FALLOW_INGEST_KEY: TEST_PUB_KEY, FALLOW_COMMIT_SHA: SHA })).toEqual({
      ingestKey: TEST_PUB_KEY,
      commitSha: SHA,
      endpoint: "https://api.fallow.cloud",
      projectId: FALLOW_PROJECT_ID,
    });
    expect(
      resolveConfig({
        FALLOW_INGEST_KEY: TEST_SRV_KEY,
        FALLOW_COMMIT_SHA: SHA,
        FALLOW_API_URL: ENDPOINT,
        FALLOW_PROJECT_ID: "fork/repo",
      }),
    ).toEqual({
      ingestKey: TEST_SRV_KEY,
      commitSha: SHA,
      endpoint: ENDPOINT,
      projectId: "fork/repo",
    });
  });
});

const onSettings = apiCoverageSettings({
  ingestKey: TEST_SRV_KEY,
  commitSha: SHA,
  endpoint: ENDPOINT,
  projectId: FALLOW_PROJECT_ID,
});

/** The payload ids of one ingest request. */
const payloadIds = (request: Sent | undefined): ReadonlyArray<string> =>
  Arr.map(
    [...Str.matchAll(request?.body ?? "", /"payloadId":"([^"]+)"/g)],
    (match) => match[1] ?? "",
  );

/** Sends each delta straight to the ingest endpoint, as the relay does with its merged deltas. */
const directDelivery = (): DeliverCoverage => {
  const client = onSettings === null ? null : makeIngestClient(onSettings);
  return (delta) => (client === null ? Effect.die("coverage is off") : client.send([delta]));
};

const awaitAll = (pending: ReadonlyArray<Promise<unknown>>) =>
  Effect.forEach(pending, (promise) => Effect.promise(() => promise), {
    concurrency: "unbounded",
  });

describe("makeApiCoverage", () => {
  it.live("is a no-op without settings even when global coverage counters exist", () =>
    Effect.gen(function* () {
      const sent = recordFetch();
      const counted = yield* loadModuleAt("apps/api/src/http/sample.ts");
      counted();
      const coverage = makeApiCoverage(null);
      const deliver = directDelivery();
      const pending: Array<Promise<unknown>> = [];
      coverage.recordRequest((promise) => {
        pending.push(promise);
      }, deliver);
      coverage.flush((promise) => {
        pending.push(promise);
      }, deliver);
      yield* awaitAll(pending);
      expect(pending).toEqual([]);
      expect(sent).toEqual([]);
    }),
  );

  it.live(
    "flushes through waitUntil, marks fetch-only unhit as never_called and non-fetch unhit as untracked",
    () =>
      Effect.gen(function* () {
        const sent = recordFetch();
        const hitHttp = yield* loadModuleAt("apps/api/src/http/sampleRoute.ts");
        const hitCapped = yield* loadModuleAt("apps/api/src/http/frame/capped.ts");
        const hitTestSeed = yield* loadModuleAt("apps/api/src/scanPage/testSeed.ts");
        const hitTestHooks = yield* loadModuleAt("apps/api/src/monitoringWeb/testHooks.ts");
        const hitRenderRoutes = yield* loadModuleAt("apps/api/src/RenderRoutes.ts");
        const hitShared = yield* loadModuleAt("packages/db/src/sampleRepo.ts");
        const hitWorkflow = yield* loadModuleAt("apps/api/src/scans/sampleWorkflow.ts");
        hitHttp();
        hitRenderRoutes();
        hitShared();
        hitWorkflow();
        // Keep shared Queue/DO helpers and test-only routes at 0 hits to verify they stay untracked.
        expect(typeof hitCapped).toBe("function");
        expect(typeof hitTestSeed).toBe("function");
        expect(typeof hitTestHooks).toBe("function");

        const coverage = makeApiCoverage(onSettings, { minFlushIntervalMs: 60_000 });

        const deliver = directDelivery();
        const pending: Array<Promise<unknown>> = [];
        coverage.recordRequest((promise) => {
          pending.push(promise);
        }, deliver);
        expect(pending.length).toBe(1);
        yield* awaitAll(pending);

        // Second request within minFlushIntervalMs does not schedule another flush.
        const secondPending: Array<Promise<unknown>> = [];
        coverage.recordRequest((promise) => {
          secondPending.push(promise);
        }, deliver);
        expect(secondPending).toEqual([]);

        expect(Arr.map(sent, (request) => request.url)).toEqual([`${ENDPOINT}/v1/ingest`]);
        expect(yield* observed(sent)).toEqual([
          "apps/api/src/http/sampleRoute.ts:counted:called:1",
          "apps/api/src/http/sampleRoute.ts:unused:never_called:0",
          "apps/api/src/http/frame/capped.ts:counted:untracked:0",
          "apps/api/src/http/frame/capped.ts:unused:untracked:0",
          "apps/api/src/scanPage/testSeed.ts:counted:untracked:0",
          "apps/api/src/scanPage/testSeed.ts:unused:untracked:0",
          "apps/api/src/monitoringWeb/testHooks.ts:counted:untracked:0",
          "apps/api/src/monitoringWeb/testHooks.ts:unused:untracked:0",
          "apps/api/src/RenderRoutes.ts:counted:called:1",
          "apps/api/src/RenderRoutes.ts:unused:untracked:0",
          "packages/db/src/sampleRepo.ts:counted:called:1",
          "packages/db/src/sampleRepo.ts:unused:untracked:0",
          "apps/api/src/scans/sampleWorkflow.ts:counted:called:1",
          "apps/api/src/scans/sampleWorkflow.ts:unused:untracked:0",
        ]);

        const body = sent[0]?.body ?? "";
        expect(body).toContain(SHA);
        expect(body).toContain(FALLOW_PROJECT_ID);
        expect(body).toContain('"runtimeSurface":"api-worker"');
        expect(body).toContain('"coverageOrigin":"production"');
        expect(body).not.toContain(TEST_SRV_KEY);
        expect(body).not.toContain("/repo/");
        expect(body).not.toMatch(/https?:\/\//);

        // Explicit flush (used by cron handlers) bypasses minFlushIntervalMs and sends deltas.
        hitHttp();
        const cronPending: Array<Promise<unknown>> = [];
        coverage.flush((promise) => {
          cronPending.push(promise);
        }, deliver);
        expect(cronPending.length).toBe(1);
        yield* awaitAll(cronPending);
        expect(sent.length).toBe(2);
        expect(yield* observed([sent[1]!])).toEqual([
          "apps/api/src/http/sampleRoute.ts:counted:called:1",
        ]);
        coverage.stop();
      }),
  );

  it.live(
    "memoizes path classification across repeated flushes while keeping classifications identical",
    () =>
      Effect.gen(function* () {
        const sent = recordFetch();
        const fetchOnlyPath = "apps/api/src/mcp/memoizedTool.ts";
        const excludedPath = "apps/api/src/favicon/faviconCache.ts";
        const nonFetchPath = "apps/api/src/scans/memoizedWorkflow.ts";
        const trackedPaths = new Set([fetchOnlyPath, excludedPath, nonFetchPath]);

        const hitFetchOnly = yield* loadModuleAt(fetchOnlyPath);
        const hitExcluded = yield* loadModuleAt(excludedPath);
        const hitNonFetch = yield* loadModuleAt(nonFetchPath);
        expect(typeof hitFetchOnly).toBe("function");
        expect(typeof hitExcluded).toBe("function");
        expect(typeof hitNonFetch).toBe("function");

        const flushOnce = () =>
          Effect.gen(function* () {
            const coverage = makeApiCoverage(onSettings, { minFlushIntervalMs: 60_000 });
            const deliver = directDelivery();
            const pending: Array<Promise<unknown>> = [];
            coverage.flush((promise) => {
              pending.push(promise);
            }, deliver);
            yield* awaitAll(pending);
            coverage.stop();
          });

        const flushCountingPrefixChecks = () =>
          Effect.gen(function* () {
            const startsWithSpy = vi.spyOn(String.prototype, "startsWith");
            return yield* Effect.ensuring(
              flushOnce().pipe(
                Effect.map(() =>
                  Arr.filter(startsWithSpy.mock.contexts, (context) =>
                    trackedPaths.has(String(context)),
                  ),
                ),
              ),
              Effect.sync(() => {
                startsWithSpy.mockRestore();
              }),
            );
          });

        const firstChecks = yield* flushCountingPrefixChecks();
        expect(sent.length).toBe(1);
        expect(firstChecks.length).toBeGreaterThan(0);
        const firstFlush = yield* observed([sent[0]!]);
        expect(firstFlush).toEqual([
          `${fetchOnlyPath}:counted:never_called:0`,
          `${fetchOnlyPath}:unused:never_called:0`,
          `${excludedPath}:counted:untracked:0`,
          `${excludedPath}:unused:untracked:0`,
          `${nonFetchPath}:counted:untracked:0`,
          `${nonFetchPath}:unused:untracked:0`,
        ]);

        const secondChecks = yield* flushCountingPrefixChecks();
        expect(sent.length).toBe(2);
        const secondFlush = yield* observed([sent[1]!]);
        expect(secondFlush).toEqual(firstFlush);
        expect(secondChecks).toEqual([]);
      }),
  );

  it.live(
    "sends at most once per 30-second default interval and merges counters between sends",
    () =>
      Effect.ensuring(
        Effect.gen(function* () {
          vi.useFakeTimers();
          vi.setSystemTime(Date.parse("2026-12-12T08:00:00.000Z"));
          const sent = recordFetch();
          const hitHttp = yield* loadModuleAt("apps/api/src/http/intervalRoute.ts");
          const coverage = makeApiCoverage(onSettings);
          const deliver = directDelivery();

          hitHttp();
          const firstPending: Array<Promise<unknown>> = [];
          coverage.recordRequest((promise) => {
            firstPending.push(promise);
          }, deliver);
          expect(firstPending.length).toBe(1);
          yield* awaitAll(firstPending);
          expect(sent.length).toBe(1);

          // Requests within the 30-second window accumulate without sending.
          vi.advanceTimersByTime(15_000);
          hitHttp();
          const midPending: Array<Promise<unknown>> = [];
          coverage.recordRequest((promise) => {
            midPending.push(promise);
          }, deliver);
          expect(midPending).toEqual([]);

          vi.advanceTimersByTime(14_999);
          hitHttp();
          const justBeforePending: Array<Promise<unknown>> = [];
          coverage.recordRequest((promise) => {
            justBeforePending.push(promise);
          }, deliver);
          expect(justBeforePending).toEqual([]);
          expect(sent.length).toBe(1);

          // At 30 seconds, one send carries the merged counters from all three requests.
          vi.advanceTimersByTime(1);
          hitHttp();
          const nextPending: Array<Promise<unknown>> = [];
          coverage.recordRequest((promise) => {
            nextPending.push(promise);
          }, deliver);
          expect(nextPending.length).toBe(1);
          yield* awaitAll(nextPending);
          expect(sent.length).toBe(2);
          expect(yield* observed([sent[1]!])).toEqual([
            "apps/api/src/http/intervalRoute.ts:counted:called:3",
          ]);
          coverage.stop();
        }),
        Effect.sync(() => {
          vi.useRealTimers();
        }),
      ),
  );

  it.live(
    "keeps the delta on HTTP 429, honors Retry-After, and sends it again with the same payload id",
    () =>
      Effect.ensuring(
        Effect.gen(function* () {
          vi.useFakeTimers();
          vi.setSystemTime(Date.parse("2026-12-12T08:00:00.000Z"));
          const sent: Array<Sent> = [];
          let attempt = 0;
          vi.stubGlobal("fetch", (input: string | URL, init: RequestInit): Promise<Response> => {
            attempt += 1;
            const bytes = bodyBytes(init.body);
            const gzip = new Headers(init.headers).get("content-encoding") === "gzip";
            sent.push({ url: String(input), body: (gzip ? gunzipSync(bytes) : bytes).toString() });
            return Promise.resolve(
              attempt === 1
                ? new Response(null, { status: 429, headers: { "Retry-After": "45" } })
                : new Response(null, { status: 202 }),
            );
          });

          const hitHttp = yield* loadModuleAt("apps/api/src/http/rateLimitedRoute.ts");
          const coverage = makeApiCoverage(onSettings, { minFlushIntervalMs: 30_000 });
          const deliver = directDelivery();

          // First request triggers send #1, which receives HTTP 429 with Retry-After: 45.
          hitHttp();
          const firstPending: Array<Promise<unknown>> = [];
          coverage.recordRequest((promise) => {
            firstPending.push(promise);
          }, deliver);
          expect(firstPending.length).toBe(1);
          yield* awaitAll(firstPending);
          expect(sent.length).toBe(1);

          // At +30s (past minFlushIntervalMs, still inside Retry-After), no send happens.
          vi.advanceTimersByTime(30_000);
          hitHttp();
          hitHttp();
          const duringBackoffPending: Array<Promise<unknown>> = [];
          coverage.recordRequest((promise) => {
            duringBackoffPending.push(promise);
          }, deliver);
          expect(duringBackoffPending).toEqual([]);
          expect(sent.length).toBe(1);

          // Explicit flush also honors Retry-After while paused.
          const cronDuringBackoff: Array<Promise<unknown>> = [];
          coverage.flush((promise) => {
            cronDuringBackoff.push(promise);
          }, deliver);
          expect(cronDuringBackoff).toEqual([]);
          expect(sent.length).toBe(1);

          // At +45s (Retry-After elapsed), even without a new hit, the next send carries the same
          // delta with the same payload id, so a receiver that took it already drops the copy.
          vi.advanceTimersByTime(15_000);
          const retryPending: Array<Promise<unknown>> = [];
          coverage.recordRequest((promise) => {
            retryPending.push(promise);
          }, deliver);
          expect(retryPending.length).toBe(1);
          yield* awaitAll(retryPending);
          expect(sent.length).toBe(2);
          expect(yield* observed([sent[1]!])).toEqual([
            "apps/api/src/http/rateLimitedRoute.ts:counted:called:1",
            "apps/api/src/http/rateLimitedRoute.ts:unused:never_called:0",
          ]);
          expect(payloadIds(sent[1])).toEqual(payloadIds(sent[0]));

          // The hits during the wait go in the next delta, with a new payload id.
          const nextPending: Array<Promise<unknown>> = [];
          coverage.flush((promise) => {
            nextPending.push(promise);
          }, deliver);
          yield* awaitAll(nextPending);
          expect(yield* observed([sent[2]!])).toEqual([
            "apps/api/src/http/rateLimitedRoute.ts:counted:called:2",
          ]);
          expect(payloadIds(sent[2])).not.toEqual(payloadIds(sent[0]));
          coverage.stop();
        }),
        Effect.sync(() => {
          vi.useRealTimers();
        }),
      ),
  );

  it.live(
    "honors HTTP-date Retry-After and backs off without losing counters when Retry-After is absent",
    () =>
      Effect.ensuring(
        Effect.gen(function* () {
          vi.useFakeTimers();
          vi.setSystemTime(Date.parse("2026-12-12T08:00:00.000Z"));
          const sent: Array<Sent> = [];
          let attempt = 0;
          vi.stubGlobal("fetch", (input: string | URL, init: RequestInit): Promise<Response> => {
            attempt += 1;
            const bytes = bodyBytes(init.body);
            const gzip = new Headers(init.headers).get("content-encoding") === "gzip";
            sent.push({ url: String(input), body: (gzip ? gunzipSync(bytes) : bytes).toString() });
            if (attempt === 1) {
              return Promise.resolve(
                new Response(null, {
                  status: 429,
                  headers: { "Retry-After": "Sat, 12 Dec 2026 08:01:00 GMT" },
                }),
              );
            }
            if (attempt === 2) {
              return Promise.resolve(new Response(null, { status: 429 }));
            }
            return Promise.resolve(new Response(null, { status: 202 }));
          });

          const hitHttp = yield* loadModuleAt("apps/api/src/http/dateRetryRoute.ts");
          const coverage = makeApiCoverage(onSettings, { minFlushIntervalMs: 1_000 });
          const deliver = directDelivery();

          // Attempt 1 gets 429 with HTTP-date 60s in the future.
          hitHttp();
          const pending1: Array<Promise<unknown>> = [];
          coverage.recordRequest((promise) => {
            pending1.push(promise);
          }, deliver);
          yield* awaitAll(pending1);
          expect(sent.length).toBe(1);

          vi.advanceTimersByTime(59_000);
          hitHttp();
          const beforeDate: Array<Promise<unknown>> = [];
          coverage.recordRequest((promise) => {
            beforeDate.push(promise);
          }, deliver);
          expect(beforeDate).toEqual([]);

          // Attempt 2 at +60s gets 429 without Retry-After -> exponential backoff (3s).
          vi.advanceTimersByTime(1_000);
          const pending2: Array<Promise<unknown>> = [];
          coverage.recordRequest((promise) => {
            pending2.push(promise);
          }, deliver);
          expect(pending2.length).toBe(1);
          yield* awaitAll(pending2);
          expect(sent.length).toBe(2);

          vi.advanceTimersByTime(2_999);
          hitHttp();
          const beforeBackoff: Array<Promise<unknown>> = [];
          coverage.recordRequest((promise) => {
            beforeBackoff.push(promise);
          }, deliver);
          expect(beforeBackoff).toEqual([]);

          // Attempt 3 at +3s (plus up to 50% jitter, so +4.5s) succeeds with the first delta.
          vi.advanceTimersByTime(1_501);
          const pending3: Array<Promise<unknown>> = [];
          coverage.recordRequest((promise) => {
            pending3.push(promise);
          }, deliver);
          expect(pending3.length).toBe(1);
          yield* awaitAll(pending3);
          expect(sent.length).toBe(3);
          expect(yield* observed([sent[2]!])).toEqual([
            "apps/api/src/http/dateRetryRoute.ts:counted:called:1",
            "apps/api/src/http/dateRetryRoute.ts:unused:never_called:0",
          ]);
          expect(payloadIds(sent[2])).toEqual(payloadIds(sent[0]));

          // The two hits during the waits go in the next delta.
          const pending4: Array<Promise<unknown>> = [];
          coverage.flush((promise) => {
            pending4.push(promise);
          }, deliver);
          yield* awaitAll(pending4);
          expect(yield* observed([sent[3]!])).toEqual([
            "apps/api/src/http/dateRetryRoute.ts:counted:called:2",
          ]);
          coverage.stop();
        }),
        Effect.sync(() => {
          vi.useRealTimers();
        }),
      ),
  );

  it.live("drops an oversized HTTP 413 delta so later hits are not stalled forever", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        vi.useFakeTimers();
        vi.setSystemTime(Date.parse("2026-12-12T08:00:00.000Z"));
        const sent: Array<Sent> = [];
        let attempt = 0;
        vi.stubGlobal("fetch", (input: string | URL, init: RequestInit): Promise<Response> => {
          attempt += 1;
          const bytes = bodyBytes(init.body);
          const gzip = new Headers(init.headers).get("content-encoding") === "gzip";
          sent.push({ url: String(input), body: (gzip ? gunzipSync(bytes) : bytes).toString() });
          return Promise.resolve(new Response(null, { status: attempt === 1 ? 413 : 202 }));
        });

        const hitHttp = yield* loadModuleAt("apps/api/src/http/oversizedRoute.ts");
        const coverage = makeApiCoverage(onSettings, { minFlushIntervalMs: 30_000 });
        const deliver = directDelivery();

        hitHttp();
        const pending1: Array<Promise<unknown>> = [];
        coverage.recordRequest((promise) => {
          pending1.push(promise);
        }, deliver);
        yield* awaitAll(pending1);
        expect(sent.length).toBe(1);

        // Next interval carries only the new hit; the rejected 413 delta was dropped.
        vi.advanceTimersByTime(30_000);
        hitHttp();
        const pending2: Array<Promise<unknown>> = [];
        coverage.recordRequest((promise) => {
          pending2.push(promise);
        }, deliver);
        expect(pending2.length).toBe(1);
        yield* awaitAll(pending2);
        expect(sent.length).toBe(2);
        expect(yield* observed([sent[1]!])).toEqual([
          "apps/api/src/http/oversizedRoute.ts:counted:called:1",
        ]);
        coverage.stop();
      }),
      Effect.sync(() => {
        vi.useRealTimers();
      }),
    ),
  );

  it.live("chains a follow-up flush when flush is called while a send is in flight", () =>
    Effect.gen(function* () {
      const sent: Array<Sent> = [];
      const services = yield* Effect.context<never>();
      const firstResponse = yield* Deferred.make<Response>();
      let attempt = 0;
      vi.stubGlobal("fetch", (input: string | URL, init: RequestInit): Promise<Response> => {
        attempt += 1;
        const bytes = bodyBytes(init.body);
        const gzip = new Headers(init.headers).get("content-encoding") === "gzip";
        sent.push({ url: String(input), body: (gzip ? gunzipSync(bytes) : bytes).toString() });
        if (attempt === 1) {
          return Effect.runPromiseWith(services)(Deferred.await(firstResponse));
        }
        return Promise.resolve(new Response(null, { status: 202 }));
      });

      const hitHttp = yield* loadModuleAt("apps/api/src/http/inFlightRoute.ts");
      const coverage = makeApiCoverage(onSettings, { minFlushIntervalMs: 60_000 });
      const deliver = directDelivery();

      hitHttp();
      const firstPending: Array<Promise<unknown>> = [];
      coverage.recordRequest((promise) => {
        firstPending.push(promise);
      }, deliver);
      expect(firstPending.length).toBe(1);

      // While send #1 is in flight, a second hit occurs and a cron calls flush().
      hitHttp();
      const flushPending: Array<Promise<unknown>> = [];
      coverage.flush((promise) => {
        flushPending.push(promise);
      }, deliver);
      expect(flushPending.length).toBe(1);

      yield* Deferred.succeed(firstResponse, new Response(null, { status: 202 }));
      yield* awaitAll([...firstPending, ...flushPending]);

      expect(sent.length).toBe(2);
      expect(yield* observed([sent[1]!])).toEqual([
        "apps/api/src/http/inFlightRoute.ts:counted:called:1",
      ]);
      coverage.stop();
    }),
  );

  it.live("treats negative Retry-After as invalid and falls back to backoff", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        vi.useFakeTimers();
        vi.setSystemTime(Date.parse("2026-12-12T08:00:00.000Z"));
        const sent: Array<Sent> = [];
        let attempt = 0;
        vi.stubGlobal("fetch", (input: string | URL, init: RequestInit): Promise<Response> => {
          attempt += 1;
          const bytes = bodyBytes(init.body);
          const gzip = new Headers(init.headers).get("content-encoding") === "gzip";
          sent.push({ url: String(input), body: (gzip ? gunzipSync(bytes) : bytes).toString() });
          return Promise.resolve(
            attempt === 1
              ? new Response(null, { status: 429, headers: { "Retry-After": "-5" } })
              : new Response(null, { status: 202 }),
          );
        });

        const hitHttp = yield* loadModuleAt("apps/api/src/http/negativeRetryRoute.ts");
        const coverage = makeApiCoverage(onSettings, { minFlushIntervalMs: 0 });
        const deliver = directDelivery();

        hitHttp();
        const pending1: Array<Promise<unknown>> = [];
        coverage.recordRequest((promise) => {
          pending1.push(promise);
        }, deliver);
        yield* awaitAll(pending1);
        expect(sent.length).toBe(1);

        // Must not retry immediately; minimum backoff is 3s.
        vi.advanceTimersByTime(2_999);
        const beforeBackoff: Array<Promise<unknown>> = [];
        coverage.flush((promise) => {
          beforeBackoff.push(promise);
        }, deliver);
        expect(beforeBackoff).toEqual([]);

        // After 3s + max 50% jitter (4.5s), retry succeeds with the preserved delta.
        vi.advanceTimersByTime(1_501);
        const pending2: Array<Promise<unknown>> = [];
        coverage.flush((promise) => {
          pending2.push(promise);
        }, deliver);
        expect(pending2.length).toBe(1);
        yield* awaitAll(pending2);
        expect(sent.length).toBe(2);
        coverage.stop();
      }),
      Effect.sync(() => {
        vi.useRealTimers();
      }),
    ),
  );
});

describe("makeApiCoverage with the relay", () => {
  it.live("sends one request in total when many isolates deliver in one interval", () =>
    Effect.gen(function* () {
      const sent = recordFetch();
      const hit = yield* loadModuleAt("apps/api/src/http/relayedRoute.ts");
      hit();
      const database = new DatabaseSync(":memory:");
      const store = yield* makeRelayStore({
        exec: (query, ...bindings) => database.prepare(query).all(...bindings),
        transaction: (body) => body(),
      });
      let alarmAt: number | null = null;
      const relay = yield* makeCoverageRelay(
        store,
        onSettings === null ? null : makeIngestClient(onSettings),
        {
          get: () => Effect.sync(() => alarmAt),
          set: (atMs) =>
            Effect.sync(() => {
              alarmAt = atMs;
            }),
        },
      );
      const deliver: DeliverCoverage = (delta) =>
        Effect.as(relay.push(delta), { _tag: "Committed", minIntervalMs: null, delivered: true });

      // Under load, Cloudflare runs many isolates, and each one has its own coverage state.
      const pending: Array<Promise<unknown>> = [];
      for (let isolate = 0; isolate < 40; isolate += 1) {
        makeApiCoverage(onSettings).recordRequest((promise) => {
          pending.push(promise);
        }, deliver);
      }
      yield* awaitAll(pending);
      expect(sent).toEqual([]);
      expect(alarmAt).not.toBeNull();
      yield* relay.alarm();

      expect(sent.length).toBe(1);
      expect(yield* observed(sent)).toEqual([
        "apps/api/src/http/relayedRoute.ts:counted:called:40",
        "apps/api/src/http/relayedRoute.ts:unused:never_called:0",
      ]);
    }),
  );
});
