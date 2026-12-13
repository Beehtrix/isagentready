/**
 * The send loop of the `CoverageRelay` Durable Object. A push merges a delta into the store and
 * sets the alarm when no alarm waits. The alarm sends all merged counters in one request and
 * sets the next alarm when counters still wait. So the relay sends at most one request in each
 * interval, and a 429 answer moves the next alarm to the `Retry-After` time.
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type { CoverageDelta, IngestClient } from "./ingestClient.ts";
import { makePacer } from "./pacer.ts";
import type { RelayStore } from "./relayStore.ts";

/** The minimum time between two sends of the relay to Fallow Cloud. */
const SEND_INTERVAL_MS = 30_000;

/** The one alarm of the relay object. */
export type RelayAlarm<R> = {
  readonly get: () => Effect.Effect<number | null, never, R>;
  readonly set: (atMs: number) => Effect.Effect<void, never, R>;
};

type CoverageRelay<R> = {
  readonly push: (delta: CoverageDelta) => Effect.Effect<void, never, R>;
  readonly alarm: () => Effect.Effect<void, never, R>;
};

/** Creates the send loop. Without a client (coverage is off), a push does nothing. */
export const makeCoverageRelay = <R>(
  store: RelayStore,
  client: IngestClient | null,
  alarm: RelayAlarm<R>,
): CoverageRelay<R> => {
  const pacer = makePacer(SEND_INTERVAL_MS);

  const scheduleSend = (replace: boolean): Effect.Effect<void, never, R> =>
    Effect.gen(function* () {
      if (pacer.isStopped() || !(yield* store.hasPending())) {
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
      const deltas = yield* store.begin();
      if (deltas.length === 0) {
        return;
      }
      pacer.markSent(nowMs);
      const outcome = yield* sender.send(deltas);
      const settledAtMs = yield* Clock.currentTimeMillis;
      yield* store.settle(pacer.apply(outcome, settledAtMs), settledAtMs);
    });

  return {
    push: (delta) =>
      client === null ? Effect.void : Effect.andThen(store.push(delta), scheduleSend(false)),
    alarm: () =>
      client === null || pacer.isStopped()
        ? Effect.void
        : Effect.andThen(send(client), scheduleSend(true)),
  };
};
