import { afterEach, describe, expect, it } from "@effect/vitest";
import type { FunctionCoverage } from "@fallow-cli/beacon";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { vi } from "vite-plus/test";
import { type CoverageDelta, makeIngestClient } from "../src/fallowCloud/ingestClient.ts";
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
/** Fallow Cloud takes at most 25,000 function observations in one request. */
const INGEST_FUNCTION_CAP = 25_000;
/** Durable Object SQLite refuses a string or row above 2 MB. */
const SQLITE_VALUE_LIMIT = 2_000_000;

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

const payloadList = (body: string | undefined): ReadonlyArray<unknown> => {
  const batch: unknown = Reflect.get(Object(Option.getOrNull(decodeJson(body ?? "{}"))), "batch");
  return Arr.isArray(batch) ? batch : [];
};

const functionList = (payload: unknown): ReadonlyArray<unknown> => {
  const functions: unknown = Reflect.get(Object(payload), "functions");
  return Arr.isArray(functions) ? functions : [];
};

/** The functions of each payload of one request, as `commit:name:state:hits`. */
const payloadsOf = (body: string | undefined): ReadonlyArray<ReadonlyArray<string>> =>
  Arr.map(payloadList(body), (payload) => {
    const commit = Str.slice(0, 4)(String(Reflect.get(Object(payload), "commitSha")));
    return Arr.map(functionList(payload), (entry) =>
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

const payloadIdsOf = (body: string | undefined): ReadonlyArray<string> =>
  Arr.map(payloadList(body), (payload) => String(Reflect.get(Object(payload), "payloadId")));

const functionCountOf = (body: string | undefined): number =>
  Arr.reduce(payloadList(body), 0, (sum, payload) => sum + functionList(payload).length);

const called = (functionName: string, hitCount: number): FunctionCoverage => ({
  filePath: ROUTE,
  functionName,
  lineNumber: 1,
  columnNumber: 0,
  hitCount,
  trackingState: "called",
});

const unhit = (functionName: string, filePath: string = ROUTE): FunctionCoverage => ({
  filePath,
  functionName,
  lineNumber: 2,
  columnNumber: 0,
  hitCount: 0,
  trackingState: "never_called",
});

let deltas = 0;

/** A delta with a new id, as an isolate makes it. */
const delta = (commitSha: string, functions: ReadonlyArray<FunctionCoverage>): CoverageDelta => {
  deltas += 1;
  return { deltaId: `delta-${deltas}`, commitSha, functions };
};

/** An in-memory database that refuses a value above the Durable Object SQLite limit. */
const memoryExec = (): SqlExec => {
  const database = new DatabaseSync(":memory:");
  return (query, ...bindings) => {
    for (const binding of bindings) {
      expect(typeof binding === "string" ? binding.length : 0).toBeLessThanOrEqual(
        SQLITE_VALUE_LIMIT,
      );
    }
    return database.prepare(query).all(...bindings);
  };
};

const countRows = (exec: SqlExec, table: string): number =>
  Number(Reflect.get(Object(exec(`SELECT COUNT(*) AS n FROM ${table}`)[0]), "n"));

/**
 * A relay with an in-memory database and an alarm that the test fires. A second harness on the
 * same database is the same object after a restart: memory is gone, storage and alarm stay.
 */
const makeHarness = (exec: SqlExec = memoryExec(), alarmAt: { at: number | null } = { at: null }) =>
  Effect.gen(function* () {
    const alarm: RelayAlarm<never> = {
      get: () => Effect.sync(() => alarmAt.at),
      set: (atMs) =>
        Effect.sync(() => {
          alarmAt.at = atMs;
        }),
    };
    const relay = yield* makeCoverageRelay(
      yield* makeRelayStore(exec),
      makeIngestClient(SETTINGS),
      alarm,
    );
    /** Fires the alarm when it is due, as Cloudflare does: the alarm is gone during the handler. */
    const fireDueAlarm = Effect.flatMap(Clock.currentTimeMillis, (nowMs) => {
      const at = alarmAt.at;
      if (at === null || nowMs < at) {
        return Effect.succeed(false);
      }
      alarmAt.at = null;
      return Effect.as(relay.alarm(), true);
    });
    return { relay, fireDueAlarm, alarmAt: () => alarmAt.at, exec, alarmState: alarmAt };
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
          expect(yield* relay.push(delta(SHA_A, [called("counted", 1)]))).toBe(true);
        }
        expect(yield* fireDueAlarm).toBe(true);
        expect(bodies.length).toBe(1);
        expect(payloadsOf(bodies[0])).toEqual([["0123:counted:called:40"]]);

        // The next 40 deltas in the same interval wait for one send at the interval end.
        advance(1_000);
        for (let isolate = 0; isolate < 40; isolate += 1) {
          yield* relay.push(delta(SHA_A, [called("counted", 2)]));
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

  it.live("sends the same payload again after Retry-After and later deltas after it", () =>
    withClock(
      Effect.gen(function* () {
        const bodies = stubIngest([
          () => new Response(null, { status: 429, headers: { "Retry-After": "45" } }),
        ]);
        const { relay, fireDueAlarm, alarmAt } = yield* makeHarness();

        yield* relay.push(delta(SHA_A, [called("counted", 1)]));
        expect(yield* fireDueAlarm).toBe(true);
        expect(bodies.length).toBe(1);
        expect(alarmAt()).toBe(START + 45_000);

        // Past the send interval, but inside Retry-After: no send.
        advance(30_000);
        yield* relay.push(delta(SHA_A, [called("counted", 2)]));
        expect(yield* fireDueAlarm).toBe(false);
        expect(bodies.length).toBe(1);

        // Fallow Cloud drops a copy by its payload id, so the retry keeps the id and the rows.
        advance(15_000);
        expect(yield* fireDueAlarm).toBe(true);
        expect(payloadsOf(bodies[1])).toEqual([["0123:counted:called:1"]]);
        expect(payloadIdsOf(bodies[1])).toEqual(payloadIdsOf(bodies[0]));

        advance(30_000);
        expect(yield* fireDueAlarm).toBe(true);
        expect(payloadsOf(bodies[2])).toEqual([["0123:counted:called:2"]]);
        expect(payloadIdsOf(bodies[2])).not.toEqual(payloadIdsOf(bodies[0]));
        expect(alarmAt()).toBeNull();
      }),
    ),
  );

  it.live("keeps the send after a failed answer and sends it again at the next interval", () =>
    withClock(
      Effect.gen(function* () {
        const bodies = stubIngest([() => new Response(null, { status: 503 })]);
        const { relay, fireDueAlarm, alarmAt } = yield* makeHarness();

        yield* relay.push(delta(SHA_A, [called("counted", 1), unhit("cold")]));
        expect(yield* fireDueAlarm).toBe(true);
        yield* relay.push(delta(SHA_A, [called("counted", 4)]));

        // The backoff after a 5xx answer starts at 3 seconds; the send interval is longer.
        expect(alarmAt()).toBe(START + 30_000);
        advance(30_000);
        expect(yield* fireDueAlarm).toBe(true);
        expect(payloadsOf(bodies[1])).toEqual([
          ["0123:counted:called:1", "0123:cold:never_called:0"],
        ]);
        expect(payloadIdsOf(bodies[1])).toEqual(payloadIdsOf(bodies[0]));
        advance(30_000);
        expect(yield* fireDueAlarm).toBe(true);
        expect(payloadsOf(bodies[2])).toEqual([["0123:counted:called:4"]]);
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

        yield* relay.push(delta(SHA_A, [called("counted", 1)]));
        const sending = yield* Effect.forkChild(fireDueAlarm);
        yield* Deferred.await(started);
        yield* relay.push(delta(SHA_A, [called("counted", 7)]));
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

        yield* relay.push(delta(SHA_A, [unhit("cold"), called("counted", 1)]));
        expect(yield* fireDueAlarm).toBe(true);
        expect(payloadsOf(bodies[0])).toEqual([
          ["0123:counted:called:1", "0123:cold:never_called:0"],
        ]);

        // A new isolate of the same commit reports the same unhit function: nothing to send.
        advance(30_000);
        yield* relay.push(delta(SHA_A, [unhit("cold")]));
        expect(alarmAt()).toBeNull();

        // A delta of another commit (an isolate of the previous deploy) goes in the same request.
        yield* relay.push(delta(SHA_B, [unhit("cold")]));
        yield* relay.push(delta(SHA_A, [called("cold", 2)]));
        expect(yield* fireDueAlarm).toBe(true);
        expect(payloadsOf(bodies[1])).toEqual([
          ["0123:cold:called:2"],
          ["89ab:cold:never_called:0"],
        ]);
      }),
    ),
  );

  it.live("keeps the send interval after a restart of the object", () =>
    withClock(
      Effect.gen(function* () {
        const bodies = stubIngest();
        const first = yield* makeHarness();
        yield* first.relay.push(delta(SHA_A, [called("counted", 1)]));
        expect(yield* first.fireDueAlarm).toBe(true);
        expect(bodies.length).toBe(1);

        // The object restarts with an empty queue: only storage keeps the time of the last send.
        advance(1_000);
        const restarted = yield* makeHarness(first.exec, first.alarmState);
        yield* restarted.relay.push(delta(SHA_A, [called("counted", 2)]));
        expect(restarted.alarmAt()).toBe(START + 30_000);
        expect(yield* restarted.fireDueAlarm).toBe(false);
        expect(bodies.length).toBe(1);
        advance(29_000);
        expect(yield* restarted.fireDueAlarm).toBe(true);
        expect(payloadsOf(bodies[1])).toEqual([["0123:counted:called:2"]]);
      }),
    ),
  );

  it.live("sends the same rows and payload ids again after a restart during a send", () =>
    withClock(
      Effect.gen(function* () {
        const bodies = stubIngest();
        const exec = memoryExec();
        const first = yield* makeRelayStore(exec);
        yield* first.push(delta(SHA_A, [called("counted", 3)]), START);
        // The object restarts during the request: Fallow Cloud can have the payload already.
        const lost = yield* first.begin(20_000, () => "payload-before-restart");

        const restarted = yield* makeHarness(exec, { at: START });
        yield* restarted.relay.push(delta(SHA_A, [called("counted", 2)]));
        expect(yield* restarted.fireDueAlarm).toBe(true);
        expect(payloadIdsOf(bodies[0])).toEqual(Arr.map(lost, (sent) => sent.deltaId));
        expect(payloadsOf(bodies[0])).toEqual([["0123:counted:called:3"]]);

        advance(30_000);
        expect(yield* restarted.fireDueAlarm).toBe(true);
        expect(payloadsOf(bodies[1])).toEqual([["0123:counted:called:2"]]);
      }),
    ),
  );

  it.live("takes a delta once when an isolate sends it again after a lost answer", () =>
    withClock(
      Effect.gen(function* () {
        const bodies = stubIngest();
        const { relay, fireDueAlarm } = yield* makeHarness();
        const retried = delta(SHA_A, [called("counted", 5)]);

        yield* relay.push(retried);
        yield* relay.push(retried);
        expect(yield* fireDueAlarm).toBe(true);
        expect(payloadsOf(bodies[0])).toEqual([["0123:counted:called:5"]]);
      }),
    ),
  );

  it.live("keeps each request below the function cap of the ingest endpoint", () =>
    withClock(
      Effect.gen(function* () {
        // A real endpoint refuses a request above the cap with HTTP 413.
        const bodies: Array<string> = [];
        vi.stubGlobal("fetch", (_input: string | URL, init: RequestInit): Promise<Response> => {
          const bytes = Buffer.from(init.body instanceof Uint8Array ? init.body : "");
          const body = gunzipSync(bytes).toString();
          bodies.push(body);
          return Promise.resolve(
            new Response(null, {
              status: functionCountOf(body) > INGEST_FUNCTION_CAP ? 413 : 202,
            }),
          );
        });
        const { relay, fireDueAlarm } = yield* makeHarness();

        // Five commits of 5,100 functions wait, for example after a budget pause across deploys.
        const commits = Arr.map(Arr.range(1, 5), (n) => Str.repeat(String(n), 40));
        for (const commitSha of commits) {
          yield* relay.push(
            delta(
              commitSha,
              Arr.map(Arr.range(1, 5_100), (n) => unhit(`fn${n}`)),
            ),
          );
        }
        expect(yield* fireDueAlarm).toBe(true);
        advance(30_000);
        expect(yield* fireDueAlarm).toBe(true);

        expect(Arr.map(bodies, functionCountOf)).toEqual([20_000, 5_500]);
      }),
    ),
  );

  it.live("takes a large delta with long paths in parts below the SQLite value limit", () =>
    withClock(
      Effect.gen(function* () {
        const bodies = stubIngest();
        const { relay, fireDueAlarm } = yield* makeHarness();
        const longPath = `apps/api/src/http/${Str.repeat("nested/", 22)}route.ts`;

        yield* relay.push(
          delta(
            SHA_A,
            Arr.map(Arr.range(1, 6_000), (n) => unhit(`fn${n}`, longPath)),
          ),
        );
        expect(yield* fireDueAlarm).toBe(true);
        expect(functionCountOf(bodies[0])).toBe(6_000);
      }),
    ),
  );

  it.live("stops after HTTP 401: it stores no new delta and tells the isolate to stop", () =>
    withClock(
      Effect.gen(function* () {
        const bodies = stubIngest([() => new Response(null, { status: 401 })]);
        const { relay, fireDueAlarm, alarmAt, exec } = yield* makeHarness();

        yield* relay.push(delta(SHA_A, [called("counted", 1)]));
        expect(yield* fireDueAlarm).toBe(true);
        const pending = countRows(exec, "coverage_pending");
        expect(yield* relay.push(delta(SHA_A, [called("other", 1)]))).toBe(false);
        expect(countRows(exec, "coverage_pending")).toBe(pending);
        expect(alarmAt()).toBeNull();

        // A restart keeps the stop.
        const restarted = yield* makeHarness(exec);
        expect(yield* restarted.relay.push(delta(SHA_A, [called("other", 1)]))).toBe(false);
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
      return yield* makeIngestClient(SETTINGS).send([delta(SHA_A, [called("counted", 1)])]);
    });

  it.live("maps each ingest answer to the outcome of the send", () =>
    withClock(
      Effect.gen(function* () {
        expect(yield* send(202, { "x-ingest-min-flush-interval-ms": "60000" })).toEqual({
          _tag: "Committed",
          minIntervalMs: 60_000,
          delivered: true,
        });
        expect(yield* send(413)).toEqual({
          _tag: "Committed",
          minIntervalMs: null,
          delivered: false,
        });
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

  it.live("uses the delta id as the payload id", () =>
    Effect.gen(function* () {
      const bodies = stubIngest();
      yield* makeIngestClient(SETTINGS).send([
        { deltaId: "fixed-id", commitSha: SHA_A, functions: [called("counted", 1)] },
      ]);
      expect(payloadIdsOf(bodies[0])).toEqual(["fixed-id"]);
    }),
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
