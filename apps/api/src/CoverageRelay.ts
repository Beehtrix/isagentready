import * as Cloudflare from "@alchemy.run/cloudflare";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import type * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { type DeliverCoverage, readApiCoverageSettings } from "./fallowCloud/apiCoverage.ts";
import { type CoverageDelta, makeIngestClient } from "./fallowCloud/ingestClient.ts";
import type { SendOutcome } from "./fallowCloud/pacer.ts";
import { makeCoverageRelay } from "./fallowCloud/relay.ts";
import { makeRelayStore } from "./fallowCloud/relayStore.ts";

/**
 * The one sender of API Worker coverage to Fallow Cloud. Each isolate gives its deltas to this
 * object. The object merges them in SQLite storage and sends one request in each interval, so
 * the total ingest rate does not grow with the number of isolates (`fallowCloud/relay.ts`).
 */
export class CoverageRelay extends Cloudflare.DurableObject<
  CoverageRelay,
  { push: (delta: CoverageDelta) => Effect.Effect<boolean, never, RuntimeContext> }
>()("CoverageRelay") {}

/** The name of the one relay object. */
const RELAY_NAME = "api-worker";

/** An isolate waits this long for the relay before it keeps the delta for a later delivery. */
const PUSH_TIMEOUT = Duration.seconds(5);

const COMMITTED: SendOutcome = { _tag: "Committed", minIntervalMs: null, delivered: true };
const RETRY: SendOutcome = { _tag: "Retry", retryAtMs: null, minIntervalMs: null };
const STOPPED: SendOutcome = { _tag: "Stopped" };

export const CoverageRelayLive = CoverageRelay.make(
  // The Worker init reads the same settings and fails on a bad value. Here a bad value turns
  // coverage off.
  Effect.map(
    Effect.orElseSucceed(readApiCoverageSettings, () => null),
    (settings) =>
      Effect.gen(function* () {
        const { storage, raw } = yield* Cloudflare.DurableObjectState;
        const store = yield* makeRelayStore({
          exec: (query, ...bindings) => storage.sql.raw.exec(query, ...bindings).toArray(),
          transaction: (body) => raw.storage.transactionSync(body),
        });
        const relay = yield* makeCoverageRelay(
          store,
          settings === null ? null : makeIngestClient(settings),
          { get: () => storage.getAlarm(), set: (atMs) => storage.setAlarm(atMs) },
        );
        return { push: relay.push, alarm: relay.alarm };
      }),
  ),
);

/**
 * The delivery of one isolate to the relay. The isolate keeps the delta when the relay does
 * not answer in time, and stops when the relay sends nothing more.
 */
export const relayDelivery =
  (
    relays: Effect.Success<typeof CoverageRelay>,
    context: Context.Context<RuntimeContext>,
  ): DeliverCoverage =>
  (delta) =>
    relays
      .getByName(RELAY_NAME)
      .push(delta)
      .pipe(
        Effect.timeoutOption(PUSH_TIMEOUT),
        Effect.map(
          Option.match({
            onNone: () => RETRY,
            onSome: (accepted) => (accepted ? COMMITTED : STOPPED),
          }),
        ),
        Effect.catchCause(() => Effect.succeed(RETRY)),
        Effect.provideContext(context),
      );
