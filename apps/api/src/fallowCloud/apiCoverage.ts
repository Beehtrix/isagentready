/**
 * Runtime coverage of the API Worker for Fallow Cloud: the part that runs in each isolate.
 *
 * - Reads Istanbul counters from `globalThis.__coverage__` and gives incremental deltas to a
 *   delivery function inside `ctx.waitUntil`, at most once per isolate in each flush interval
 *   (default 30 seconds).
 * - In production the delivery function sends the delta to one `CoverageRelay` Durable Object.
 *   The object merges the deltas of all isolates and sends them to Fallow Cloud at a fixed
 *   total rate (`CoverageRelay.ts`). A rate for each isolate does not limit the total: under
 *   load, Cloudflare runs many isolates.
 * - Commits the last delivered counter snapshot only after the delivery succeeds. A failed
 *   delivery keeps the delta and merges all later hits into the next delivery.
 * - Coverage turns on only when the deploy sets an ingest key (`fallow_pub_k1_` or
 *   `fallow_srv_k1_`, bound as a Worker secret via `Config.Redacted`) and a full 40-hex commit
 *   SHA (`FALLOW_COMMIT_SHA`). Local development, test lanes and preview stages have no key.
 */
import type { FunctionCoverage } from "@fallow-cli/beacon";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Rec from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Str from "effect/String";
import type { CoverageDelta, IngestSettings } from "./ingestClient.ts";
import { makePacer, type SendOutcome } from "./pacer.ts";

/** The project of this repository in Fallow Cloud. */
export const FALLOW_PROJECT_ID = "isagentready/isagentready";

const DEFAULT_ENDPOINT = "https://api.fallow.cloud";
const PUBLISHABLE_INGEST_KEY_PREFIX = "fallow_pub_k1_";
const SERVER_INGEST_KEY_PREFIX = "fallow_srv_k1_";
const COMMIT_SHA = /^[0-9a-f]{40}$/;

const DEFAULT_MIN_FLUSH_INTERVAL_MS = 30_000;
const MAX_FILE_PATH_LENGTH = 1_024;
const MAX_FUNCTION_NAME_LENGTH = 512;
const ELLIPSIS = "...";
const DEFAULT_DENY_PATHS: ReadonlyArray<RegExp> = [/node_modules/, /\.test\./];

/** The coverage settings of one API Worker deploy. */
type ApiCoverageSettings = IngestSettings & { readonly commitSha: string };

const isIngestKey = (key: string): boolean =>
  Str.startsWith(PUBLISHABLE_INGEST_KEY_PREFIX)(key) ||
  Str.startsWith(SERVER_INGEST_KEY_PREFIX)(key);

/** Validates raw environment values into coverage settings, or returns null when coverage is off. */
export const apiCoverageSettings = (input: {
  readonly ingestKey: string;
  readonly commitSha: string;
  readonly endpoint: string;
  readonly projectId: string;
}): ApiCoverageSettings | null => {
  const endpoint = Str.trim(input.endpoint);
  const projectId = Str.trim(input.projectId);
  return isIngestKey(input.ingestKey) && COMMIT_SHA.test(input.commitSha)
    ? {
        ingestKey: input.ingestKey,
        commitSha: input.commitSha,
        endpoint: endpoint === "" ? DEFAULT_ENDPOINT : endpoint,
        projectId: projectId === "" ? FALLOW_PROJECT_ID : projectId,
      }
    : null;
};

/**
 * Checks whether deploy-time environment variables carry a valid ingest key and 40-hex commit SHA.
 * Used before reading Effect `Config` during Alchemy's plan phase so an invalid key (such as a
 * full `fallow_live_k1_` key) or an incomplete pair is never bound as a Worker secret.
 */
export const hasValidCoverageEnv = (variables: NodeJS.ProcessEnv): boolean =>
  isIngestKey(variables["FALLOW_INGEST_KEY"] ?? "") &&
  COMMIT_SHA.test(variables["FALLOW_COMMIT_SHA"] ?? "");

/**
 * Reads API Worker coverage settings through Effect `Config`. Alchemy's plan interceptor binds
 * each present `Config` value as a `secret_text` Worker secret, so deploy-time callers guard this
 * read with `hasValidCoverageEnv(process.env)` unless running inside workerd.
 */
export const apiCoverageConfig: Config.Config<ApiCoverageSettings | null> = Config.all({
  ingestKey: Config.option(Config.Redacted("FALLOW_INGEST_KEY")),
  commitSha: Config.option(Config.String("FALLOW_COMMIT_SHA")),
  endpoint: Config.option(Config.String("FALLOW_API_URL")),
  projectId: Config.option(Config.String("FALLOW_PROJECT_ID")),
}).pipe(
  Config.map(({ ingestKey, commitSha, endpoint, projectId }) =>
    apiCoverageSettings({
      ingestKey: Option.match(ingestKey, { onNone: () => "", onSome: Redacted.value }),
      commitSha: Option.getOrElse(commitSha, () => ""),
      endpoint: Option.getOrElse(endpoint, () => ""),
      projectId: Option.getOrElse(projectId, () => ""),
    }),
  ),
);

/**
 * Reads the coverage settings in the Worker and in the `CoverageRelay` Durable Object. During
 * Alchemy's plan phase, the read checks `process.env` first, so an invalid or full key never
 * binds as a Worker secret.
 */
export const readApiCoverageSettings: Effect.Effect<
  ApiCoverageSettings | null,
  Config.ConfigError
> = Effect.gen(function* () {
  if (!globalThis.__ALCHEMY_RUNTIME__ && !hasValidCoverageEnv(process.env)) {
    return null;
  }
  return yield* apiCoverageConfig;
});

type RecordObject = Readonly<Record<string, unknown>>;

const isRecord = (value: unknown): value is RecordObject =>
  typeof value === "object" && value !== null && !Arr.isArray(value);

const readNumber = (record: RecordObject, key: string): number | null => {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
};

const readPoint = (range: unknown, edge: "start" | "end"): RecordObject | null => {
  if (!isRecord(range)) {
    return null;
  }
  const point = range[edge];
  return isRecord(point) ? point : null;
};

const readPointNumber = (point: RecordObject | null, key: string): number | null =>
  point === null ? null : readNumber(point, key);

const firstNumber = (...values: ReadonlyArray<number | null>): number | null => {
  for (const value of values) {
    if (value !== null) {
      return value;
    }
  }
  return null;
};

const truncateTo = (value: string, maxLength: number): string => {
  if (value.length <= maxLength) {
    return value;
  }
  if (maxLength <= ELLIPSIS.length) {
    return Str.slice(0, maxLength)(value);
  }
  return Str.slice(0, maxLength - ELLIPSIS.length)(value) + ELLIPSIS;
};

const normalizeIstanbulFilePath = (filePath: string): string =>
  Option.match(Str.indexOf("?")(filePath), {
    onNone: () => filePath,
    onSome: (queryIndex) => {
      const params = new URLSearchParams(Str.slice(queryIndex + 1)(filePath));
      return params.has("tsr-split") || params.has("tsr-shared")
        ? Str.slice(0, queryIndex)(filePath)
        : filePath;
    },
  });

type SnapshotEntry = {
  readonly filePath: string;
  readonly functionName: string;
  readonly lineNumber: number | null;
  readonly columnNumber: number | null;
  readonly endLine: number | null;
  readonly endColumn: number | null;
  readonly hitCount: number;
};

const snapshotKey = (entry: SnapshotEntry): string =>
  `${entry.filePath}::${entry.functionName}::${entry.lineNumber ?? "?"}::${entry.columnNumber ?? "?"}`;

const isIstanbulMap = (value: unknown): value is RecordObject => {
  if (!isRecord(value)) {
    return false;
  }
  return Arr.some(
    Rec.values(value),
    (fileCoverage) => isRecord(fileCoverage) && "fnMap" in fileCoverage && "f" in fileCoverage,
  );
};

const readDeclarationSpan = (
  meta: RecordObject,
): {
  readonly lineNumber: number | null;
  readonly columnNumber: number | null;
  readonly endLine: number | null;
  readonly endColumn: number | null;
} => {
  const declStart = readPoint(meta["decl"], "start");
  const declEnd = readPoint(meta["decl"], "end");
  const locStart = readPoint(meta["loc"], "start");
  const locEnd = readPoint(meta["loc"], "end");
  return {
    lineNumber: firstNumber(
      readPointNumber(declStart, "line"),
      readPointNumber(locStart, "line"),
      readNumber(meta, "line"),
    ),
    columnNumber: firstNumber(
      readPointNumber(declStart, "column"),
      readPointNumber(locStart, "column"),
    ),
    endLine: firstNumber(readPointNumber(locEnd, "line"), readPointNumber(declEnd, "line")),
    endColumn: firstNumber(readPointNumber(locEnd, "column"), readPointNumber(declEnd, "column")),
  };
};

const toSnapshotEntry = (filePath: string, meta: RecordObject, hitCount: number): SnapshotEntry => {
  const span = readDeclarationSpan(meta);
  const rawName =
    typeof meta["name"] === "string" && meta["name"].length > 0
      ? meta["name"]
      : `(anonymous@${filePath}:${span.lineNumber ?? "?"})`;
  return {
    filePath: truncateTo(filePath, MAX_FILE_PATH_LENGTH),
    functionName: truncateTo(rawName, MAX_FUNCTION_NAME_LENGTH),
    ...span,
    hitCount,
  };
};

const extractFileEntries = (
  filePath: string,
  rawFileCoverage: unknown,
): ReadonlyArray<SnapshotEntry> => {
  if (!isRecord(rawFileCoverage) || !isRecord(rawFileCoverage["fnMap"])) {
    return [];
  }
  const hits = isRecord(rawFileCoverage["f"]) ? rawFileCoverage["f"] : {};
  const entries: Array<SnapshotEntry> = [];
  for (const [fnId, meta] of Rec.toEntries(rawFileCoverage["fnMap"])) {
    if (isRecord(meta)) {
      entries.push(toSnapshotEntry(filePath, meta, readNumber(hits, fnId) ?? 0));
    }
  }
  return entries;
};

const extractIstanbulEntries = (coverageMap: RecordObject): ReadonlyArray<SnapshotEntry> =>
  Arr.flatMap(Rec.toEntries(coverageMap), ([rawFilePath, rawFileCoverage]) => {
    const filePath = normalizeIstanbulFilePath(rawFilePath);
    return Arr.some(DEFAULT_DENY_PATHS, (pattern) => pattern.test(filePath))
      ? []
      : extractFileEntries(filePath, rawFileCoverage);
  });

const toFunctionCoverage = (
  entry: SnapshotEntry,
  hitCount: number,
  trackingState: "called" | "never_called",
): FunctionCoverage => ({
  filePath: entry.filePath,
  functionName: entry.functionName,
  lineNumber: entry.lineNumber,
  ...(entry.columnNumber === null ? {} : { columnNumber: entry.columnNumber }),
  ...(entry.endLine === null ? {} : { endLine: entry.endLine }),
  ...(entry.endColumn === null ? {} : { endColumn: entry.endColumn }),
  hitCount,
  trackingState,
});

type DeltaSnapshot = {
  readonly snapshot: Map<string, number>;
  readonly pendingZeros: ReadonlyArray<string>;
  readonly functions: Array<FunctionCoverage>;
};

const diffIstanbul = (
  acknowledgedHits: ReadonlyMap<string, number>,
  acknowledgedZeros: ReadonlySet<string>,
  entries: ReadonlyArray<SnapshotEntry>,
): DeltaSnapshot => {
  const snapshot = new Map<string, number>();
  const pendingZeros: Array<string> = [];
  const seenZeros = new Set<string>();
  const functions: Array<FunctionCoverage> = [];
  for (const entry of entries) {
    const key = snapshotKey(entry);
    const previousHits = acknowledgedHits.get(key) ?? 0;
    snapshot.set(key, entry.hitCount);
    const diff = entry.hitCount - previousHits;
    if (diff > 0) {
      functions.push(toFunctionCoverage(entry, diff, "called"));
      continue;
    }
    if (
      entry.hitCount === 0 &&
      previousHits === 0 &&
      !acknowledgedZeros.has(key) &&
      !seenZeros.has(key)
    ) {
      seenZeros.add(key);
      pendingZeros.push(key);
      functions.push(toFunctionCoverage(entry, 0, "never_called"));
    }
  }
  return { snapshot, pendingZeros, functions };
};

/** A delta and the id that each delivery of it carries. */
type UnconfirmedDelta = {
  readonly id: string;
  readonly createdAtMs: number;
  readonly delta: DeltaSnapshot;
};

/** Registers a background flush promise with workerd's `ctx.waitUntil`. */
type ScheduleBackground = (promise: Promise<unknown>) => void;

/** Gives one coverage delta to its receiver. A failure is an outcome, never an error. */
export type DeliverCoverage = (delta: CoverageDelta) => Effect.Effect<SendOutcome>;

/** Isolate-scoped API Worker coverage controls. All methods are no-ops without settings. */
type ApiCoverage = {
  readonly recordRequest: (schedule: ScheduleBackground, deliver: DeliverCoverage) => void;
  readonly flush: (schedule: ScheduleBackground, deliver: DeliverCoverage) => void;
  readonly stop: () => void;
};

/** Optional overrides for tests. */
type ApiCoverageOptions = {
  readonly minFlushIntervalMs?: number;
  readonly sampleRate?: number;
};

const NOOP_COVERAGE: ApiCoverage = {
  recordRequest: () => {},
  flush: () => {},
  stop: () => {},
};

const currentNowMs = (): number => Effect.runSync(Clock.currentTimeMillis);

const isSampledIn = (sampleRate: number): boolean =>
  sampleRate >= 1 || (sampleRate > 0 && Effect.runSync(Random.next) < sampleRate);

/** Creates the isolate-scoped coverage controls of `api-worker`, or a no-op without settings. */
export const makeApiCoverage = (
  settings: ApiCoverageSettings | null,
  options?: ApiCoverageOptions,
): ApiCoverage => {
  if (settings === null) {
    return NOOP_COVERAGE;
  }
  const pacer = makePacer(
    Math.max(0, options?.minFlushIntervalMs ?? DEFAULT_MIN_FLUSH_INTERVAL_MS),
  );
  const sampleRate = options?.sampleRate ?? 1;

  let mismatchReported = false;
  let inFlight: Promise<void> | null = null;
  let queuedFlush: Promise<void> | null = null;
  let activeFiber: Fiber.Fiber<void> | null = null;
  let acknowledgedHits = new Map<string, number>();
  const acknowledgedZeros = new Set<string>();
  /**
   * The delta of the last delivery without a confirmation. The next delivery sends it again with
   * the same id, so a receiver that took it already drops the copy. Later hits wait for the
   * delta after it.
   */
  let unconfirmed: UnconfirmedDelta | null = null;

  const commitDelta = (delta: DeltaSnapshot): void => {
    acknowledgedHits = delta.snapshot;
    for (const key of delta.pendingZeros) {
      acknowledgedZeros.add(key);
    }
  };

  const deliverDelta = (pending: UnconfirmedDelta, deliver: DeliverCoverage): Effect.Effect<void> =>
    deliver({
      deltaId: pending.id,
      createdAtMs: pending.createdAtMs,
      commitSha: settings.commitSha,
      functions: pending.delta.functions,
    }).pipe(
      Effect.flatMap((outcome) =>
        Effect.map(Clock.currentTimeMillis, (nowMs) => {
          if (!pacer.isStopped() && pacer.apply(outcome, nowMs)) {
            commitDelta(pending.delta);
            if (unconfirmed === pending) {
              unconfirmed = null;
            }
          }
        }),
      ),
    );

  const nextDelta = (rawCoverage: RecordObject, nowMs: number): UnconfirmedDelta | null => {
    const delta = diffIstanbul(
      acknowledgedHits,
      acknowledgedZeros,
      extractIstanbulEntries(rawCoverage),
    );
    return delta.functions.length === 0
      ? null
      : { id: SecureRandom.uuidV4Unsafe(), createdAtMs: nowMs, delta };
  };

  const startFlush = (nowMs: number, deliver: DeliverCoverage): Promise<void> | null => {
    const rawCoverage: unknown = Reflect.get(globalThis, "__coverage__");
    if (!isIstanbulMap(rawCoverage)) {
      if (!mismatchReported) {
        mismatchReported = true;
        Effect.runSync(
          Effect.logError("Fallow Cloud coverage is off in api-worker: no-v8-and-no-istanbul"),
        );
      }
      return null;
    }
    const pending = unconfirmed ?? nextDelta(rawCoverage, nowMs);
    if (pending === null) {
      return null;
    }
    unconfirmed = pending;
    pacer.markSent(nowMs);
    const fiber = Effect.runFork(deliverDelta(pending, deliver));
    activeFiber = fiber;
    const run = Effect.runPromise(Fiber.await(fiber)).then(() => {
      if (activeFiber === fiber) {
        activeFiber = null;
      }
      if (inFlight === run) {
        inFlight = null;
      }
    });
    inFlight = run;
    return run;
  };

  const queueFollowUpFlush = (current: Promise<void>, deliver: DeliverCoverage): Promise<void> => {
    if (queuedFlush !== null) {
      return queuedFlush;
    }
    const chained = current.then(() => {
      if (queuedFlush === chained) {
        queuedFlush = null;
      }
      if (pacer.isStopped()) {
        return;
      }
      const nextNowMs = currentNowMs();
      if (nextNowMs < pacer.nextSendAt({ respectInterval: false })) {
        return;
      }
      return startFlush(nextNowMs, deliver) ?? undefined;
    });
    queuedFlush = chained;
    return chained;
  };

  return {
    recordRequest: (schedule, deliver) => {
      if (pacer.isStopped() || inFlight !== null) {
        return;
      }
      if (!isSampledIn(sampleRate)) {
        return;
      }
      const nowMs = currentNowMs();
      if (nowMs < pacer.nextSendAt({ respectInterval: true })) {
        return;
      }
      const run = startFlush(nowMs, deliver);
      if (run !== null) {
        schedule(run);
      }
    },
    flush: (schedule, deliver) => {
      if (pacer.isStopped()) {
        return;
      }
      const nowMs = currentNowMs();
      if (nowMs < pacer.nextSendAt({ respectInterval: false })) {
        return;
      }
      if (inFlight !== null) {
        schedule(queueFollowUpFlush(inFlight, deliver));
        return;
      }
      const run = startFlush(nowMs, deliver);
      if (run !== null) {
        schedule(run);
      }
    },
    stop: () => {
      pacer.stop();
      const fiber = activeFiber;
      activeFiber = null;
      inFlight = null;
      queuedFlush = null;
      if (fiber !== null) {
        Effect.runFork(Fiber.interrupt(fiber));
      }
    },
  };
};
