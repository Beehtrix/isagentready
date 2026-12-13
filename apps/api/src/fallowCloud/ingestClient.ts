/**
 * The HTTP client of the Fallow Cloud ingest endpoint for API Worker coverage.
 *
 * - Sends one request with one payload for each coverage delta, gzip-compressed when the
 *   body is large enough and the endpoint takes gzip.
 * - Maps each response to a `SendOutcome`: HTTP 429 honors `Retry-After` (delta seconds or
 *   HTTP-date), HTTP 402 waits for the budget reset, HTTP 401 and 403 stop the sender.
 * - Functions outside the HTTP-only directories of `apps/api/src/` that did not run go out
 *   as `untracked` instead of `never_called`: Durable Objects, Workflows, Queue consumers and
 *   runners run that code in other isolates.
 */
import type { CoveragePayload, FunctionCoverage } from "@fallow-cli/beacon";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import type { SendOutcome } from "./pacer.ts";

/** The ingest settings of one API Worker deploy. */
export type IngestSettings = {
  readonly ingestKey: string;
  readonly endpoint: string;
  readonly projectId: string;
};

/**
 * The coverage counters of one commit that the API Worker did not send yet. A sender gives a
 * delta the same `deltaId` each time it sends it again, so the receiver can drop a copy. The
 * ingest request uses the id as `payloadId`.
 */
export type CoverageDelta = {
  readonly deltaId: string;
  /** When the sender made the delta. The relay drops a delta that is too old to deduplicate. */
  readonly createdAtMs: number;
  readonly commitSha: string;
  readonly functions: ReadonlyArray<FunctionCoverage>;
};

const BEACON_VERSION = "0.12.0";
const PAYLOAD_SCHEMA_VERSION = 1;
const DEFAULT_FLUSH_TIMEOUT_MS = 5_000;
const GZIP_MIN_BODY_LENGTH = 1_024;
const MAX_RETRY_AFTER_MS = 30 * 60 * 1_000;
const BUDGET_RESUME_SKEW_MS = 60_000;
const INACTIVE_ENTITLEMENT_RECHECK_MS = 5 * 60 * 1_000;
const MAX_BUDGET_PAUSE_MS = 35 * 24 * 60 * 60 * 1_000;
const RETRY_AFTER_SECONDS = /^\d+(?:\.\d+)?$/;
const NEGATIVE_NUMBER = /^-\d/;

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const sendLayer = FetchHttpClient.layer;

/**
 * Modules under `apps/api/src/` that execute only inside the main Worker `fetch` isolate.
 * Every other file in the bundle can execute in a Durable Object, Workflow, Queue consumer,
 * runner container, or Website Worker, so unhit functions there report `untracked`.
 */
const FETCH_ONLY_PREFIXES: ReadonlyArray<string> = [
  "apps/api/src/http/",
  "apps/api/src/a2a/",
  "apps/api/src/badge/",
  "apps/api/src/discovery/",
  "apps/api/src/favicon/",
  "apps/api/src/mcp/",
  "apps/api/src/monitoringWeb/",
  "apps/api/src/pages/",
  "apps/api/src/scanPage/",
];

/**
 * Files inside `FETCH_ONLY_PREFIXES` that either run in other isolates (Queues, Durable Objects,
 * Workflows) or hold test-lane-only routes that production cannot register. Unhit functions in
 * these files report `untracked` instead of `never_called`.
 */
const NON_FETCH_ONLY_FILES: ReadonlySet<string> = new Set([
  "apps/api/src/http/frame/capped.ts",
  "apps/api/src/http/frame/inspect.ts",
  "apps/api/src/http/frame/problem.ts",
  "apps/api/src/favicon/faviconCache.ts",
  "apps/api/src/favicon/faviconFetch.ts",
  "apps/api/src/scanPage/services.ts",
  "apps/api/src/scanPage/testSeed.ts",
  "apps/api/src/monitoringWeb/testHooks.ts",
]);

const fetchOnlyPathCache = new Map<string, boolean>();

const isFetchOnlyPath = (filePath: string): boolean => {
  const cached = fetchOnlyPathCache.get(filePath);
  if (cached !== undefined) {
    return cached;
  }
  const fetchOnly =
    !NON_FETCH_ONLY_FILES.has(filePath) &&
    Arr.some(FETCH_ONLY_PREFIXES, (prefix) => Str.startsWith(prefix)(filePath));
  fetchOnlyPathCache.set(filePath, fetchOnly);
  return fetchOnly;
};

/**
 * Marks unhit functions outside the fetch-only API directories as `untracked` so shared
 * packages, Durable Objects, Workflows and Queue consumers do not produce false cold candidates.
 */
const untrackNonFetchCode = (payload: CoveragePayload): CoveragePayload => ({
  ...payload,
  functions: Arr.map(payload.functions, (entry) =>
    entry.hitCount === 0 && !isFetchOnlyPath(entry.filePath)
      ? { ...entry, trackingState: "untracked" }
      : entry,
  ),
});

const parseRetryAfterMs = (header: string | undefined, nowMs: number): number | null => {
  if (header === undefined) {
    return null;
  }
  const trimmed = Str.trim(header);
  if (trimmed === "") {
    return null;
  }
  if (RETRY_AFTER_SECONDS.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds)
      ? Math.min(Math.round(seconds * 1_000), MAX_RETRY_AFTER_MS)
      : null;
  }
  if (NEGATIVE_NUMBER.test(trimmed)) {
    return null;
  }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isFinite(parsedDate)) {
    return null;
  }
  return Math.min(Math.max(0, parsedDate - nowMs), MAX_RETRY_AFTER_MS);
};

const parseIntHeader = (
  response: HttpClientResponse.HttpClientResponse,
  name: string,
): number | null => {
  const header = response.headers[name];
  if (header === undefined) {
    return null;
  }
  const parsed = Number.parseInt(header, 10);
  return Number.isFinite(parsed) ? parsed : null;
};

const parsePositiveIntHeader = (
  response: HttpClientResponse.HttpClientResponse,
  name: string,
): number | null => {
  const parsed = parseIntHeader(response, name);
  return parsed !== null && parsed > 0 ? parsed : null;
};

const hasZeroRuntimeAllowance = (response: HttpClientResponse.HttpClientResponse): boolean =>
  parseIntHeader(response, "x-ingest-budget-limit") === 0 &&
  parseIntHeader(response, "x-ingest-budget-payload-limit") === 0;

const budgetOutcome = (
  response: HttpClientResponse.HttpClientResponse,
  nowMs: number,
  minIntervalMs: number | null,
): SendOutcome => {
  const resetAt = parsePositiveIntHeader(response, "x-ingest-budget-reset");
  if (resetAt === null) {
    return { _tag: "Stopped" };
  }
  const maxPause = hasZeroRuntimeAllowance(response)
    ? INACTIVE_ENTITLEMENT_RECHECK_MS
    : MAX_BUDGET_PAUSE_MS;
  return {
    _tag: "Retry",
    retryAtMs: Math.min(resetAt * 1_000 + BUDGET_RESUME_SKEW_MS, nowMs + maxPause),
    minIntervalMs,
  };
};

/** Maps a response that is not 2xx to the outcome of the send. */
const errorOutcome = (
  response: HttpClientResponse.HttpClientResponse,
  nowMs: number,
  minIntervalMs: number | null,
): SendOutcome => {
  const status = response.status;
  if (status === 401 || status === 403) {
    return { _tag: "Stopped" };
  }
  if (status === 402) {
    return budgetOutcome(response, nowMs, minIntervalMs);
  }
  if (status === 429) {
    const retryAfterMs = parseRetryAfterMs(response.headers["retry-after"], nowMs);
    return {
      _tag: "Retry",
      retryAtMs: retryAfterMs === null ? null : nowMs + retryAfterMs,
      minIntervalMs,
    };
  }
  if (status >= 400 && status < 500 && status !== 408) {
    // Drop permanently rejected payloads (such as 413 oversized) so later deltas can send.
    return { _tag: "Committed", minIntervalMs, delivered: false };
  }
  return { _tag: "Retry", retryAtMs: null, minIntervalMs };
};

/** Maps one ingest response, or no response, to the outcome of the send. */
const outcomeOf = (
  response: HttpClientResponse.HttpClientResponse | null,
  nowMs: number,
): SendOutcome => {
  if (response === null) {
    return { _tag: "Retry", retryAtMs: null, minIntervalMs: null };
  }
  const minIntervalMs = parsePositiveIntHeader(response, "x-ingest-min-flush-interval-ms");
  return response.status >= 200 && response.status < 300
    ? { _tag: "Committed", minIntervalMs, delivered: true }
    : errorOutcome(response, nowMs, minIntervalMs);
};

const gzipBody = (plain: string): Effect.Effect<Uint8Array<ArrayBuffer> | null> => {
  if (typeof CompressionStream === "undefined" || plain.length < GZIP_MIN_BODY_LENGTH) {
    return Effect.succeed(null);
  }
  return Effect.tryPromise(() => {
    const stream = new Blob([plain]).stream().pipeThrough(new CompressionStream("gzip"));
    return new Response(stream).arrayBuffer().then((buffer) => new Uint8Array(buffer));
  }).pipe(Effect.orElseSucceed(() => null));
};

const refusesGzip = (response: HttpClientResponse.HttpClientResponse): Effect.Effect<boolean> => {
  if (response.status === 415) {
    return Effect.succeed(true);
  }
  if (response.status !== 400) {
    return Effect.succeed(false);
  }
  return response.json.pipe(
    Effect.map(
      (body) =>
        !(
          typeof body === "object" &&
          body !== null &&
          Reflect.get(body, "code") === "validation_error"
        ),
    ),
    Effect.orElseSucceed(() => true),
  );
};

/** The part of a delta that goes out as one payload; `deltaId` is its `payloadId`. */
export type PayloadDelta = Pick<CoverageDelta, "deltaId" | "commitSha" | "functions">;

/**
 * A short fingerprint of the ingest settings (FNV-1a, 64 bits as two 32-bit halves). A stored
 * stop after HTTP 401 or 403 applies only to the settings with the same fingerprint, so a new
 * key starts again. The fingerprint does not reveal the key.
 */
const fingerprint = (value: string): string => {
  let low = 0x811c9dc5;
  let high = 0xcbf29ce4;
  for (let index = 0; index < value.length; index += 1) {
    const code = Option.getOrElse(Str.charCodeAt(value, index), () => 0);
    low = Math.imul(low ^ code, 0x01000193) >>> 0;
    high = Math.imul(high ^ code, 0x01000193 ^ 0x5bd1e995) >>> 0;
  }
  return `${Str.padStart(high.toString(16), 8, "0")}${Str.padStart(low.toString(16), 8, "0")}`;
};

/** Sends coverage deltas to Fallow Cloud. */
export type IngestClient = {
  /** A fingerprint of the endpoint, project and key of this client. */
  readonly identity: string;
  /** Sends the deltas in one request. A failure is an outcome, never an error. */
  readonly send: (deltas: ReadonlyArray<PayloadDelta>) => Effect.Effect<SendOutcome>;
};

/** Optional overrides for tests. */
type IngestClientOptions = { readonly flushTimeoutMs?: number };

/** Creates the ingest client of one sender. */
export const makeIngestClient = (
  settings: IngestSettings,
  options?: IngestClientOptions,
): IngestClient => {
  const flushTimeoutMs = Math.max(1, options?.flushTimeoutMs ?? DEFAULT_FLUSH_TIMEOUT_MS);
  let gzipRefused = false;

  const postBody = (
    body: string | Uint8Array<ArrayBuffer>,
  ): Effect.Effect<HttpClientResponse.HttpClientResponse | null, never, HttpClient.HttpClient> =>
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const base = HttpClientRequest.post(`${settings.endpoint}/v1/ingest`).pipe(
        HttpClientRequest.setHeaders({
          Authorization: `Bearer ${settings.ingestKey}`,
          "x-fallow-beacon-version": BEACON_VERSION,
        }),
      );
      const request =
        typeof body === "string"
          ? HttpClientRequest.bodyText(base, body, "application/json")
          : HttpClientRequest.bodyUint8Array(base, body, "application/json").pipe(
              HttpClientRequest.setHeader("Content-Encoding", "gzip"),
            );
      return yield* client.execute(request);
    }).pipe(Effect.orElseSucceed(() => null));

  const send = (deltas: ReadonlyArray<PayloadDelta>): Effect.Effect<SendOutcome> =>
    Effect.gen(function* () {
      const startedAtMs = yield* Clock.currentTimeMillis;
      // A delta that goes out again keeps its id, so Fallow Cloud can drop the copy.
      const batch = Arr.map(deltas, (delta) =>
        untrackNonFetchCode({
          payloadId: delta.deltaId,
          projectId: settings.projectId,
          environment: "production",
          runtimeSurface: "api-worker",
          commitSha: delta.commitSha,
          timestamp: DateTime.formatIso(DateTime.makeUnsafe(startedAtMs)),
          functions: [...delta.functions],
          coverageSource: "istanbul",
          coverageOrigin: "production",
        }),
      );
      const encoded = yield* encodeJson({ v: PAYLOAD_SCHEMA_VERSION, batch }).pipe(Effect.option);
      if (Option.isNone(encoded)) {
        // A delta that cannot encode never will. Drop it so later deltas can send.
        const dropped: SendOutcome = { _tag: "Committed", minIntervalMs: null, delivered: false };
        return dropped;
      }
      const plain = encoded.value;
      const compressed = gzipRefused ? null : yield* gzipBody(plain);
      const response = yield* Effect.gen(function* () {
        let first = yield* postBody(compressed ?? plain);
        if (compressed !== null && first !== null && (yield* refusesGzip(first))) {
          gzipRefused = true;
          first = yield* postBody(plain);
        }
        return first;
      }).pipe(Effect.timeoutOption(Duration.millis(flushTimeoutMs)));
      return outcomeOf(Option.getOrNull(response), yield* Clock.currentTimeMillis);
    }).pipe(
      Effect.provide(sendLayer),
      Effect.orElseSucceed((): SendOutcome => ({
        _tag: "Retry",
        retryAtMs: null,
        minIntervalMs: null,
      })),
    );

  return {
    identity: fingerprint(`${settings.endpoint}\n${settings.projectId}\n${settings.ingestKey}`),
    send,
  };
};
