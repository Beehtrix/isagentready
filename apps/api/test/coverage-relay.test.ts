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
import { makeRelayStore, type SqlExec, type SqlPort } from "../src/fallowCloud/relayStore.ts";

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
/** The limits of the Fallow Cloud ingest endpoint. Above one of them, it answers HTTP 413. */
const RECEIVER = {
  maxFunctions: 25_000,
  maxFunctionsPerPayload: 10_000,
  maxPayloads: 100,
  maxBytes: 5_000_000,
};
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
  return { deltaId: `delta-${deltas}`, createdAtMs: START + elapsedMs, commitSha, functions };
};

/**
 * An in-memory database with a transaction, as Durable Object SQLite has. It refuses a value
 * above the SQLite limit in UTF-8 bytes. `failOn` makes one statement fail, as a full disk or a
 * too large value does.
 */
const memorySql = (failOn: (query: string) => boolean = () => false): SqlPort => {
  const database = new DatabaseSync(":memory:");
  const exec: SqlExec = (query, ...bindings) => {
    for (const binding of bindings) {
      expect(typeof binding === "string" ? Buffer.byteLength(binding) : 0).toBeLessThanOrEqual(
        SQLITE_VALUE_LIMIT,
      );
    }
    expect(failOn(query)).toBe(false);
    return database.prepare(query).all(...bindings);
  };
  return {
    exec,
    transaction: (body) => {
      database.exec("BEGIN");
      const exit = Effect.runSync(Effect.exit(Effect.sync(body)));
      database.exec(exit._tag === "Success" ? "COMMIT" : "ROLLBACK");
      return Effect.runSync(exit);
    },
  };
};

const countRows = (exec: SqlExec, table: string): number =>
  Number(Reflect.get(Object(exec(`SELECT COUNT(*) AS n FROM ${table}`)[0]), "n"));

/**
 * A relay with an in-memory database and an alarm that the test fires. A second harness on the
 * same database is the same object after a restart: memory is gone, storage and alarm stay.
 */
const makeHarness = (
  sql: SqlPort = memorySql(),
  alarmAt: { at: number | null } = { at: null },
  settings: typeof SETTINGS = SETTINGS,
) =>
  Effect.gen(function* () {
    const alarm: RelayAlarm<never> = {
      get: () => Effect.sync(() => alarmAt.at),
      set: (atMs) =>
        Effect.sync(() => {
          alarmAt.at = atMs;
        }),
    };
    const relay = yield* makeCoverageRelay(
      yield* makeRelayStore(sql),
      makeIngestClient(settings),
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
    return { relay, fireDueAlarm, alarmAt: () => alarmAt.at, sql, alarmState: alarmAt };
  });

/** Fires each due alarm until no alarm waits, one send interval apart. */
const drain = (harness: {
  readonly fireDueAlarm: Effect.Effect<boolean>;
  readonly alarmAt: () => number | null;
}) =>
  Effect.gen(function* () {
    while (harness.alarmAt() !== null) {
      yield* harness.fireDueAlarm;
      advance(30_000);
    }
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
        const restarted = yield* makeHarness(first.sql, first.alarmState);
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
        const sql = memorySql();
        const first = yield* makeRelayStore(sql);
        yield* first.push(delta(SHA_A, [called("counted", 3)]), START);
        // The object restarts during the request: Fallow Cloud can have the payload already.
        const lost = yield* first.begin(
          { ...RECEIVER, maxFunctions: 20_000 },
          () => "payload-before-restart",
        );

        const restarted = yield* makeHarness(sql, { at: START });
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

  it.live.each([
    {
      name: "two deltas of one commit above the payload limit together",
      deltas: (): ReadonlyArray<CoverageDelta> => [
        delta(
          SHA_A,
          Arr.map(Arr.range(1, 5_100), (n) => unhit(`a${n}`)),
        ),
        delta(
          SHA_A,
          Arr.map(Arr.range(1, 5_100), (n) => unhit(`b${n}`)),
        ),
      ],
    },
    {
      name: "five commits above the function limit together",
      deltas: (): ReadonlyArray<CoverageDelta> =>
        Arr.map(Arr.range(1, 5), (c) =>
          delta(
            Str.repeat(String(c), 40),
            Arr.map(Arr.range(1, 5_100), (n) => unhit(`fn${n}`)),
          ),
        ),
    },
    {
      name: "four commits with long paths above the byte limit together",
      deltas: (): ReadonlyArray<CoverageDelta> =>
        Arr.map(Arr.range(1, 4), (c) =>
          delta(
            Str.repeat(String(c), 40),
            Arr.map(Arr.range(1, 5_000), (n) =>
              unhit(`fn${n}`, `apps/api/src/http/${Str.repeat("deep/", 60)}route.ts`),
            ),
          ),
        ),
    },
    {
      name: "101 commits above the payload count limit together",
      deltas: (): ReadonlyArray<CoverageDelta> =>
        Arr.map(Arr.range(1, 101), (c) =>
          delta(Str.padStart(String(c), 40, "0"), [called("counted", 1)]),
        ),
    },
  ])("keeps each request within the receiver limits: $name", ({ deltas: make }) =>
    withClock(
      Effect.gen(function* () {
        const accepted: Array<number> = [];
        let refused = 0;
        vi.stubGlobal("fetch", (_input: string | URL, init: RequestInit): Promise<Response> => {
          const raw = Buffer.from(
            init.body instanceof Uint8Array
              ? init.body
              : typeof init.body === "string"
                ? init.body
                : "",
          );
          const gzip = new Headers(init.headers).get("content-encoding") === "gzip";
          const body = gzip ? gunzipSync(raw) : raw;
          const text = body.toString();
          const payloads = payloadList(text);
          const tooLarge =
            body.length > RECEIVER.maxBytes ||
            payloads.length > RECEIVER.maxPayloads ||
            functionCountOf(text) > RECEIVER.maxFunctions ||
            Arr.some(payloads, (p) => functionList(p).length > RECEIVER.maxFunctionsPerPayload);
          if (tooLarge) {
            refused += 1;
          } else {
            accepted.push(functionCountOf(text));
          }
          return Promise.resolve(new Response(null, { status: tooLarge ? 413 : 202 }));
        });
        const harness = yield* makeHarness();
        const all = make();
        for (const each of all) {
          yield* harness.relay.push(each);
        }
        yield* drain(harness);
        expect(refused).toBe(0);
        expect(Arr.reduce(accepted, 0, (sum, n) => sum + n)).toBe(
          Arr.reduce(all, 0, (sum, each) => sum + each.functions.length),
        );
      }),
    ),
  );

  it.live("takes a large delta with long paths in parts below the SQLite value limit", () =>
    withClock(
      Effect.gen(function* () {
        const bodies = stubIngest();
        const harness = yield* makeHarness();
        const longPath = `apps/api/src/http/${Str.repeat("nested/", 22)}route.ts`;

        yield* harness.relay.push(
          delta(
            SHA_A,
            Arr.map(Arr.range(1, 6_000), (n) => unhit(`fn${n}`, longPath)),
          ),
        );
        yield* drain(harness);
        expect(Arr.reduce(bodies, 0, (sum, body) => sum + functionCountOf(body))).toBe(6_000);
      }),
    ),
  );

  it.live("leaves no part of a delta when one of its statements fails", () =>
    withClock(
      Effect.gen(function* () {
        const bodies = stubIngest();
        let pushes = 0;
        // The second chunk statement fails once, as SQLite does for a too large value.
        const sql = memorySql((query) => {
          if (!Str.includes("json_each")(query)) {
            return false;
          }
          pushes += 1;
          return pushes === 2;
        });
        const harness = yield* makeHarness(sql);
        // Long names make three JSON chunks of at most 500,000 bytes.
        const large = delta(
          SHA_A,
          Arr.map(Arr.range(1, 3_000), (n) => called(`${Str.repeat("x", 400)}${n}`, 1)),
        );

        expect((yield* Effect.exit(harness.relay.push(large)))._tag).toBe("Failure");
        expect(countRows(sql.exec, "coverage_pending")).toBe(0);
        expect(countRows(sql.exec, "coverage_pushed")).toBe(0);
        yield* harness.relay.push(large);
        yield* drain(harness);
        expect(Arr.reduce(bodies, 0, (sum, body) => sum + functionCountOf(body))).toBe(3_000);
      }),
    ),
  );

  it.live("writes multibyte paths in parts below the SQLite value limit in bytes", () =>
    withClock(
      Effect.gen(function* () {
        const bodies = stubIngest();
        const harness = yield* makeHarness();
        // Paths of 1,000 and names of 400 three-byte characters, within the caps of the isolate:
        // 250 of them pass the 2 MB SQLite limit in one JSON value.
        const multibytePath = `apps/api/src/http/${Str.repeat("\u20ac", 1_000)}.ts`;
        yield* harness.relay.push(
          delta(
            SHA_A,
            Arr.map(Arr.range(1, 2_000), (n) =>
              unhit(`${Str.repeat("\u20ac", 400)}${n}`, multibytePath),
            ),
          ),
        );
        yield* drain(harness);
        expect(Arr.reduce(bodies, 0, (sum, body) => sum + functionCountOf(body))).toBe(2_000);
      }),
    ),
  );

  it.live("drops a delta that is older than the record of its id", () =>
    withClock(
      Effect.gen(function* () {
        const bodies = stubIngest();
        const { relay, fireDueAlarm } = yield* makeHarness();
        const first = delta(SHA_A, [called("counted", 4)]);
        yield* relay.push(first);
        expect(yield* fireDueAlarm).toBe(true);

        // An isolate sends the delta again much later, after the relay pruned old records.
        advance(2 * 24 * 60 * 60 * 1_000 + 1);
        yield* relay.push(delta(SHA_A, [called("other", 1)]));
        expect(yield* fireDueAlarm).toBe(true);
        yield* relay.push(first);
        advance(30_000);
        expect(yield* fireDueAlarm).toBe(false);
        expect(payloadsOf(bodies[1])).toEqual([["0123:other:called:1"]]);
        expect(bodies.length).toBe(2);
      }),
    ),
  );

  it.live("prunes old records through an index", () =>
    Effect.gen(function* () {
      const sql = memorySql();
      yield* makeRelayStore(sql);
      for (const query of [
        "DELETE FROM coverage_pushed WHERE pushed_at < 1",
        "DELETE FROM coverage_sent_zero WHERE sent_at < 1",
      ]) {
        const plan = sql.exec(`EXPLAIN QUERY PLAN ${query}`);
        expect(Arr.map(plan, (row) => String(Reflect.get(row, "detail")))).toEqual([
          expect.stringContaining("USING INDEX"),
        ]);
      }
    }),
  );

  it.live("stops after HTTP 401: it stores no new delta and tells the isolate to stop", () =>
    withClock(
      Effect.gen(function* () {
        const bodies = stubIngest([() => new Response(null, { status: 401 })]);
        const { relay, fireDueAlarm, alarmAt, sql } = yield* makeHarness();

        yield* relay.push(delta(SHA_A, [called("counted", 1)]));
        expect(yield* fireDueAlarm).toBe(true);
        const pending = countRows(sql.exec, "coverage_pending");
        expect(yield* relay.push(delta(SHA_A, [called("other", 1)]))).toBe(false);
        expect(countRows(sql.exec, "coverage_pending")).toBe(pending);
        expect(alarmAt()).toBeNull();

        // A restart with the same key keeps the stop.
        const restarted = yield* makeHarness(sql);
        expect(yield* restarted.relay.push(delta(SHA_A, [called("other", 1)]))).toBe(false);
        advance(60_000);
        expect(yield* fireDueAlarm).toBe(false);
        expect(bodies.length).toBe(1);

        // A deploy with a new key starts again.
        const rotated = yield* makeHarness(
          sql,
          { at: null },
          { ...SETTINGS, ingestKey: "fallow_srv_k1_relay-test-value-2" },
        );
        expect(yield* rotated.relay.push(delta(SHA_A, [called("other", 1)]))).toBe(true);
        expect(yield* rotated.fireDueAlarm).toBe(true);
        expect(bodies.length).toBe(2);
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
        {
          deltaId: "fixed-id",
          commitSha: SHA_A,
          functions: [called("counted", 1)],
        },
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
