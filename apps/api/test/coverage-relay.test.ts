import { afterEach, describe, expect, it } from "@effect/vitest";
import type { FunctionCoverage } from "@fallow-cli/beacon";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { vi } from "vite-plus/test";
import { makeIngestClient } from "../src/fallowCloud/ingestClient.ts";
import { makeCoverageRelay, type RelayAlarm } from "../src/fallowCloud/relay.ts";
import { makeRelayStore, type SqlExec } from "../src/fallowCloud/relayStore.ts";

const SHA_A = "0123456789abcdef0123456789abcdef01234567";
const SHA_B = "89abcdef0123456789abcdef0123456789abcdef";
/** A test value with the prefix of an ingest key. It is not a key of Fallow Cloud. */
const SETTINGS = {
  ingestKey: "fallow_srv_k1_relay-test-value",
  endpoint: "http://fallow.test",
  projectId: "isagentready/isagentready",
};
const START = Date.parse("2026-12-13T08:00:00.000Z");
const ROUTE = "apps/api/src/http/relayRoute.ts";

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

type Answer = Response | Promise<Response>;

/** Records each ingest request and answers with the next answer, then with HTTP 202. */
const stubIngest = (answers: ReadonlyArray<() => Answer> = []): Array<string> => {
  const bodies: Array<string> = [];
  vi.stubGlobal("fetch", (_input: string | URL, init: RequestInit): Promise<Response> => {
    const bytes = Buffer.from(
      init.body instanceof Uint8Array ? init.body : typeof init.body === "string" ? init.body : "",
    );
    const gzip = new Headers(init.headers).get("content-encoding") === "gzip";
    bodies.push((gzip ? gunzipSync(bytes) : bytes).toString());
    const answer = answers[bodies.length - 1];
    return Promise.resolve(answer === undefined ? new Response(null, { status: 202 }) : answer());
  });
  return bodies;
};

/** The functions of each payload of one request, as `commit:name:state:hits`. */
const payloadsOf = (body: string | undefined): ReadonlyArray<ReadonlyArray<string>> => {
  const batch: unknown = Reflect.get(Object(Option.getOrNull(decodeJson(body ?? "{}"))), "batch");
  return Arr.map(Arr.isArray(batch) ? batch : [], (payload: unknown) => {
    const functions: unknown = Reflect.get(Object(payload), "functions");
    const commit = Str.slice(0, 4)(String(Reflect.get(Object(payload), "commitSha")));
    return Arr.map(Arr.isArray(functions) ? functions : [], (entry: unknown) =>
      Arr.join(
        [
          commit,
          String(Reflect.get(Object(entry), "functionName")),
          String(Reflect.get(Object(entry), "trackingState")),
          String(Reflect.get(Object(entry), "hitCount")),
        ],
        ":",
      ),
    );
  });
};

const called = (functionName: string, hitCount: number): FunctionCoverage => ({
  filePath: ROUTE,
  functionName,
  lineNumber: 1,
  columnNumber: 0,
  hitCount,
  trackingState: "called",
});

const unhit = (functionName: string): FunctionCoverage => ({
  filePath: ROUTE,
  functionName,
  lineNumber: 2,
  columnNumber: 0,
  hitCount: 0,
  trackingState: "never_called",
});

const memoryExec = (): SqlExec => {
  const database = new DatabaseSync(":memory:");
  return (query, ...bindings) => database.prepare(query).all(...bindings);
};

/** A relay with an in-memory database and an alarm that the test fires. */
const makeHarness = (exec: SqlExec = memoryExec()) =>
  Effect.gen(function* () {
    let alarmAt: number | null = null;
    const alarm: RelayAlarm<never> = {
      get: () => Effect.sync(() => alarmAt),
      set: (atMs) =>
        Effect.sync(() => {
          alarmAt = atMs;
        }),
    };
    const relay = makeCoverageRelay(yield* makeRelayStore(exec), makeIngestClient(SETTINGS), alarm);
    /** Fires the alarm when it is due, as Cloudflare does: the alarm is gone during the handler. */
    const fireDueAlarm = Effect.flatMap(Clock.currentTimeMillis, (nowMs) => {
      if (alarmAt === null || nowMs < alarmAt) {
        return Effect.succeed(false);
      }
      alarmAt = null;
      return Effect.as(relay.alarm(), true);
    });
    return { relay, fireDueAlarm, alarmAt: () => alarmAt };
  });

let elapsedMs = 0;

const advance = (ms: number): void => {
  elapsedMs += ms;
  vi.setSystemTime(START + elapsedMs);
};

const withClock = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E> =>
  Effect.ensuring(
    Effect.suspend(() => {
      // Only the date is fake: the fibers of the relay keep the real scheduler.
      vi.useFakeTimers({ toFake: ["Date"] });
      elapsedMs = 0;
      vi.setSystemTime(START);
      return effect;
    }),
    Effect.sync(() => {
      vi.useRealTimers();
    }),
  );

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("CoverageRelay send loop", () => {
  it.live("sends one merged request for the deltas of many isolates in one interval", () =>
    withClock(
      Effect.gen(function* () {
        const bodies = stubIngest();
        const { relay, fireDueAlarm } = yield* makeHarness();

        // Under load, Cloudflare runs many isolates. Each one delivers its own delta.
        for (let isolate = 0; isolate < 40; isolate += 1) {
          yield* relay.push({ commitSha: SHA_A, functions: [called("counted", 1)] });
        }
        expect(yield* fireDueAlarm).toBe(true);
        expect(bodies.length).toBe(1);
        expect(payloadsOf(bodies[0])).toEqual([["0123:counted:called:40"]]);

        // The next 40 deltas in the same interval wait for one send at the interval end.
        advance(1_000);
        for (let isolate = 0; isolate < 40; isolate += 1) {
          yield* relay.push({ commitSha: SHA_A, functions: [called("counted", 2)] });
          expect(yield* fireDueAlarm).toBe(false);
        }
        advance(28_999);
        expect(yield* fireDueAlarm).toBe(false);
        advance(1);
        expect(yield* fireDueAlarm).toBe(true);
        expect(bodies.length).toBe(2);
        expect(payloadsOf(bodies[1])).toEqual([["0123:counted:called:80"]]);
      }),
    ),
  );

  it.live("keeps the merged counters on HTTP 429 and sends them once after Retry-After", () =>
    withClock(
      Effect.gen(function* () {
        const bodies = stubIngest([
          () => new Response(null, { status: 429, headers: { "Retry-After": "45" } }),
        ]);
        const { relay, fireDueAlarm, alarmAt } = yield* makeHarness();

        yield* relay.push({ commitSha: SHA_A, functions: [called("counted", 1)] });
        expect(yield* fireDueAlarm).toBe(true);
        expect(bodies.length).toBe(1);
        expect(alarmAt()).toBe(START + 45_000);

        // Past the send interval, but inside Retry-After: no send.
        advance(30_000);
        yield* relay.push({ commitSha: SHA_A, functions: [called("counted", 2)] });
        expect(yield* fireDueAlarm).toBe(false);
        expect(bodies.length).toBe(1);

        advance(15_000);
        expect(yield* fireDueAlarm).toBe(true);
        expect(bodies.length).toBe(2);
        expect(payloadsOf(bodies[1])).toEqual([["0123:counted:called:3"]]);
        expect(alarmAt()).toBeNull();
      }),
    ),
  );

  it.live("keeps the counters after a failed send and merges them with later deltas", () =>
    withClock(
      Effect.gen(function* () {
        const bodies = stubIngest([() => new Response(null, { status: 503 })]);
        const { relay, fireDueAlarm, alarmAt } = yield* makeHarness();

        yield* relay.push({ commitSha: SHA_A, functions: [called("counted", 1), unhit("cold")] });
        expect(yield* fireDueAlarm).toBe(true);
        yield* relay.push({ commitSha: SHA_A, functions: [called("counted", 4), unhit("cold")] });

        // The backoff after a 5xx answer starts at 3 seconds; the send interval is longer.
        expect(alarmAt()).toBe(START + 30_000);
        advance(30_000);
        expect(yield* fireDueAlarm).toBe(true);
        expect(payloadsOf(bodies[1])).toEqual([
          ["0123:counted:called:5", "0123:cold:never_called:0"],
        ]);
      }),
    ),
  );

  it.live("counts a delta that arrives during a send in the next send only", () =>
    withClock(
      Effect.gen(function* () {
        const services = yield* Effect.context<never>();
        const answer = yield* Deferred.make<Response>();
        const started = yield* Deferred.make<void>();
        const bodies = stubIngest([
          () =>
            Effect.runPromiseWith(services)(
              Effect.andThen(Deferred.succeed(started, undefined), Deferred.await(answer)),
            ),
        ]);
        const { relay, fireDueAlarm } = yield* makeHarness();

        yield* relay.push({ commitSha: SHA_A, functions: [called("counted", 1)] });
        const sending = yield* Effect.forkChild(fireDueAlarm);
        yield* Deferred.await(started);
        yield* relay.push({ commitSha: SHA_A, functions: [called("counted", 7)] });
        yield* Deferred.succeed(answer, new Response(null, { status: 202 }));
        expect(yield* Fiber.join(sending)).toBe(true);

        advance(30_000);
        expect(yield* fireDueAlarm).toBe(true);
        expect(payloadsOf(bodies[1])).toEqual([["0123:counted:called:7"]]);
      }),
    ),
  );

  it.live("sends each unhit function once for each commit, not once for each isolate", () =>
    withClock(
      Effect.gen(function* () {
        const bodies = stubIngest();
        const { relay, fireDueAlarm, alarmAt } = yield* makeHarness();

        yield* relay.push({ commitSha: SHA_A, functions: [unhit("cold"), called("counted", 1)] });
        expect(yield* fireDueAlarm).toBe(true);
        expect(payloadsOf(bodies[0])).toEqual([
          ["0123:counted:called:1", "0123:cold:never_called:0"],
        ]);

        // A new isolate of the same commit reports the same unhit function: nothing to send.
        advance(30_000);
        yield* relay.push({ commitSha: SHA_A, functions: [unhit("cold")] });
        expect(alarmAt()).toBeNull();

        // A delta of another commit (an isolate of the previous deploy) goes in the same request.
        yield* relay.push({ commitSha: SHA_B, functions: [unhit("cold")] });
        yield* relay.push({ commitSha: SHA_A, functions: [called("cold", 2)] });
        expect(yield* fireDueAlarm).toBe(true);
        expect(payloadsOf(bodies[1])).toEqual([
          ["0123:cold:called:2"],
          ["89ab:cold:never_called:0"],
        ]);
      }),
    ),
  );

  it.live("restores the rows of a send that ended without an answer", () =>
    withClock(
      Effect.gen(function* () {
        const bodies = stubIngest();
        const exec = memoryExec();
        const first = yield* makeRelayStore(exec);
        yield* first.push({ commitSha: SHA_A, functions: [called("counted", 3)] });
        // The object restarts during the send: `settle` never runs.
        expect((yield* first.begin()).length).toBe(1);

        const { relay, fireDueAlarm } = yield* makeHarness(exec);
        yield* relay.push({ commitSha: SHA_A, functions: [called("counted", 2)] });
        expect(yield* fireDueAlarm).toBe(true);
        expect(payloadsOf(bodies[0])).toEqual([["0123:counted:called:5"]]);
      }),
    ),
  );

  it.live("stops after HTTP 401 and keeps no alarm", () =>
    withClock(
      Effect.gen(function* () {
        const bodies = stubIngest([() => new Response(null, { status: 401 })]);
        const { relay, fireDueAlarm, alarmAt } = yield* makeHarness();

        yield* relay.push({ commitSha: SHA_A, functions: [called("counted", 1)] });
        expect(yield* fireDueAlarm).toBe(true);
        yield* relay.push({ commitSha: SHA_A, functions: [called("counted", 1)] });
        expect(alarmAt()).toBeNull();
        advance(60_000);
        expect(yield* fireDueAlarm).toBe(false);
        expect(bodies.length).toBe(1);
      }),
    ),
  );
});

describe("makeIngestClient", () => {
  const send = (status: number, headers: Record<string, string> = {}) =>
    Effect.gen(function* () {
      stubIngest([() => new Response(null, { status, headers })]);
      return yield* makeIngestClient(SETTINGS).send([
        { commitSha: SHA_A, functions: [called("counted", 1)] },
      ]);
    });

  it.live("maps each ingest answer to the outcome of the send", () =>
    withClock(
      Effect.gen(function* () {
        expect(yield* send(202, { "x-ingest-min-flush-interval-ms": "60000" })).toEqual({
          _tag: "Committed",
          minIntervalMs: 60_000,
        });
        expect(yield* send(413)).toEqual({ _tag: "Committed", minIntervalMs: null });
        expect(yield* send(401)).toEqual({ _tag: "Stopped" });
        expect(yield* send(403)).toEqual({ _tag: "Stopped" });
        expect(yield* send(503)).toEqual({ _tag: "Retry", retryAtMs: null, minIntervalMs: null });
        expect(yield* send(408)).toEqual({ _tag: "Retry", retryAtMs: null, minIntervalMs: null });
        expect(yield* send(429, { "Retry-After": "Sun, 13 Dec 2026 08:01:00 GMT" })).toEqual({
          _tag: "Retry",
          retryAtMs: START + 60_000,
          minIntervalMs: null,
        });
        expect(yield* send(429, { "Retry-After": "-5" })).toEqual({
          _tag: "Retry",
          retryAtMs: null,
          minIntervalMs: null,
        });
      }),
    ),
  );

  it.live("waits for the budget reset on HTTP 402 and stops without a reset time", () =>
    withClock(
      Effect.gen(function* () {
        const resetAt = START / 1_000 + 3_600;
        expect(yield* send(402, { "x-ingest-budget-reset": String(resetAt) })).toEqual({
          _tag: "Retry",
          retryAtMs: resetAt * 1_000 + 60_000,
          minIntervalMs: null,
        });
        // A plan without runtime allowance checks again after 5 minutes.
        expect(
          yield* send(402, {
            "x-ingest-budget-reset": String(resetAt),
            "x-ingest-budget-limit": "0",
            "x-ingest-budget-payload-limit": "0",
          }),
        ).toEqual({ _tag: "Retry", retryAtMs: START + 5 * 60_000, minIntervalMs: null });
        expect(yield* send(402)).toEqual({ _tag: "Stopped" });
      }),
    ),
  );
});
