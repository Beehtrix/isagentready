/**
 * The send loop of the `CoverageRelay` Durable Object. A push merges a delta into the store and
 * sets the alarm when no alarm waits. The alarm sends the merged counters in one request and
 * sets the next alarm when counters still wait. So the relay sends at most one request in each
 * interval, and a 429 answer moves the next alarm to the `Retry-After` time. The pace is in
 * storage, so a restarted object keeps it.
 */
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type { CoverageDelta, IngestClient } from "./ingestClient.ts";
import { makePacer, type SendOutcome } from "./pacer.ts";
import type { RelayStore, SendEnd } from "./relayStore.ts";

/** The minimum time between two sends of the relay to Fallow Cloud. */
const SEND_INTERVAL_MS = 30_000;

/** Fallow Cloud takes at most 25,000 function observations in one request. */
const MAX_FUNCTIONS_PER_SEND = 20_000;

/** The one alarm of the relay object. */
export type RelayAlarm<R> = {
  readonly get: () => Effect.Effect<number | null, never, R>;
  readonly set: (atMs: number) => Effect.Effect<void, never, R>;
};

type CoverageRelay<R> = {
  /** Takes one delta. False when the relay sends nothing more (coverage is off or refused). */
  readonly push: (delta: CoverageDelta) => Effect.Effect<boolean, never, R>;
  readonly alarm: () => Effect.Effect<void, never, R>;
};

const sendEnd = (outcome: SendOutcome): SendEnd => {
  if (outcome._tag !== "Committed") {
    return "kept";
  }
  return outcome.delivered ? "delivered" : "dropped";
};

/** Creates the send loop. Without a client (coverage is off), a push does nothing. */
export const makeCoverageRelay = <R>(
  store: RelayStore,
  client: IngestClient | null,
  alarm: RelayAlarm<R>,
): Effect.Effect<CoverageRelay<R>> =>
  Effect.map(store.loadPace(), (saved) => {
    const pacer = makePacer(SEND_INTERVAL_MS, saved);
    const savePace = Effect.suspend(() => store.savePace(pacer.state()));

    const scheduleSend = (replace: boolean): Effect.Effect<void, never, R> =>
      Effect.gen(function* () {
        if (pacer.isStopped() || !(yield* store.hasWork())) {
          return;
        }
        if (!replace && (yield* alarm.get()) !== null) {
          return;
        }
        const nowMs = yield* Clock.currentTimeMillis;
        yield* alarm.set(Math.max(nowMs, pacer.nextSendAt({ respectInterval: true })));
      });

    const send = (sender: IngestClient): Effect.Effect<void> =>
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        if (nowMs < pacer.nextSendAt({ respectInterval: true })) {
          return;
        }
        const deltas = yield* store.begin(MAX_FUNCTIONS_PER_SEND, () =>
          SecureRandom.uuidV4Unsafe(),
        );
        if (deltas.length === 0) {
          return;
        }
        // Store the send time before the request: a restart during the request keeps the pace.
        pacer.markSent(nowMs);
        yield* savePace;
        const outcome = yield* sender.send(deltas);
        const settledAtMs = yield* Clock.currentTimeMillis;
        pacer.apply(outcome, settledAtMs);
        yield* savePace;
        yield* store.settle(sendEnd(outcome), settledAtMs);
      });

    return {
      push: (delta) =>
        client === null || pacer.isStopped()
          ? Effect.succeed(false)
          : Effect.gen(function* () {
              yield* store.push(delta, yield* Clock.currentTimeMillis);
              yield* scheduleSend(false);
              return true;
            }),
      alarm: () =>
        client === null || pacer.isStopped()
          ? Effect.void
          : Effect.andThen(send(client), scheduleSend(true)),
    };
  });
