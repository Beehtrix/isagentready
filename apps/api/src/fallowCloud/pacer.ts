/**
 * The send pace of one coverage sender: a minimum interval between sends, the
 * `Retry-After` wait or exponential backoff after a failed send, and a stop
 * after a refused key.
 */
import * as Effect from "effect/Effect";
import * as Random from "effect/Random";

const BASE_BACKOFF_MS = 3_000;
const MAX_BACKOFF_MS = 5 * 60 * 1_000;

/**
 * The result of one send.
 *
 * - `Committed`: the receiver took the delta, or refused it for good. The sender drops it.
 * - `Retry`: the sender keeps the delta. `retryAtMs` is the earliest next send, or null
 *   for exponential backoff.
 * - `Stopped`: the receiver refused the key. The sender sends nothing more.
 *
 * `minIntervalMs` is the minimum interval that the receiver asks for, or null.
 */
export type SendOutcome =
  | {
      readonly _tag: "Committed";
      readonly minIntervalMs: number | null;
      /** False when the receiver refused the delta for good (for example HTTP 413). */
      readonly delivered: boolean;
    }
  | {
      readonly _tag: "Retry";
      readonly retryAtMs: number | null;
      readonly minIntervalMs: number | null;
    }
  | { readonly _tag: "Stopped" };

/** The pace state of one sender. */
type Pacer = {
  readonly isStopped: () => boolean;
  /** The earliest time of the next send. An explicit flush skips the interval, not a wait. */
  readonly nextSendAt: (options: { readonly respectInterval: boolean }) => number;
  readonly markSent: (nowMs: number) => void;
  /** Applies the outcome of a send. Returns true when the sender can drop the delta. */
  readonly apply: (outcome: SendOutcome, nowMs: number) => boolean;
  readonly stop: () => void;
  /** The state to store, so a restarted sender keeps its pace. */
  readonly state: () => PaceState;
};

/** The pace state of one sender. */
export type PaceState = {
  readonly stopped: boolean;
  readonly lastSentAt: number | null;
  readonly serverMinIntervalMs: number;
  readonly retryAfterUntil: number;
  readonly retryCount: number;
};

const FRESH: PaceState = {
  stopped: false,
  lastSentAt: null,
  serverMinIntervalMs: 0,
  retryAfterUntil: 0,
  retryCount: 0,
};

const backoffMs = (attempt: number): number => {
  const base = Math.min(BASE_BACKOFF_MS * 2 ** attempt, MAX_BACKOFF_MS);
  const jitter = Effect.runSync(Random.next) * base * 0.5;
  return Math.min(Math.round(base + jitter), MAX_BACKOFF_MS);
};

/** Creates the pace state of one sender with a configured minimum interval. */
export const makePacer = (configuredMinIntervalMs: number, initial: PaceState = FRESH): Pacer => {
  let stopped = initial.stopped;
  let lastSentAt = initial.lastSentAt;
  let serverMinIntervalMs = initial.serverMinIntervalMs;
  let retryAfterUntil = initial.retryAfterUntil;
  let retryCount = initial.retryCount;

  const learnInterval = (minIntervalMs: number | null): void => {
    if (minIntervalMs !== null) {
      serverMinIntervalMs = Math.max(serverMinIntervalMs, minIntervalMs);
    }
  };

  return {
    isStopped: () => stopped,
    nextSendAt: ({ respectInterval }) => {
      const intervalEnd =
        respectInterval && lastSentAt !== null
          ? lastSentAt + Math.max(configuredMinIntervalMs, serverMinIntervalMs)
          : 0;
      return Math.max(retryAfterUntil, intervalEnd);
    },
    markSent: (nowMs) => {
      lastSentAt = nowMs;
    },
    apply: (outcome, nowMs) => {
      switch (outcome._tag) {
        case "Stopped":
          stopped = true;
          return false;
        case "Committed":
          learnInterval(outcome.minIntervalMs);
          retryCount = 0;
          retryAfterUntil = 0;
          return true;
        case "Retry":
          learnInterval(outcome.minIntervalMs);
          if (outcome.retryAtMs === null) {
            retryAfterUntil = nowMs + backoffMs(retryCount);
            retryCount += 1;
          } else {
            retryAfterUntil = outcome.retryAtMs;
            retryCount = 0;
          }
          return false;
        default: {
          const unknown: never = outcome;
          return unknown;
        }
      }
    },
    stop: () => {
      stopped = true;
    },
    state: () => ({ stopped, lastSentAt, serverMinIntervalMs, retryAfterUntil, retryCount }),
  };
};
