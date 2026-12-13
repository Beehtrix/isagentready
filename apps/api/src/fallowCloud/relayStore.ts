/**
 * The SQLite store of the `CoverageRelay` Durable Object.
 *
 * - `coverage_pending` holds the merged counters of all isolates, one row for each commit and
 *   function. A push adds the hits of a delta to the row.
 * - `coverage_pushed` records the id of each delta that the relay took. An isolate sends a delta
 *   again when it did not get the answer, and the relay drops that copy.
 * - `coverage_sending` and `coverage_batch` hold the send in flight: its rows and the payload id
 *   of each commit. The relay sends the same rows with the same payload ids until Fallow Cloud
 *   takes them, also after a restart, so Fallow Cloud can drop a copy. A push during the send
 *   goes to `coverage_pending`.
 * - `coverage_sent_zero` records each function that the relay sent as `never_called` for a
 *   commit. Each new isolate reports all its unhit functions one time. The relay sends each of
 *   them one time for each commit, not one time for each isolate.
 * - `coverage_pace` holds the pace of the sender, so a restart does not send before the next
 *   interval or `Retry-After` time.
 *
 * Each method runs its statements without an await between them, so a Durable Object event
 * cannot see a half-done change.
 */
import type { FunctionCoverage } from "@fallow-cli/beacon";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { CoverageDelta } from "./ingestClient.ts";
import type { PaceState } from "./pacer.ts";

/** Runs one SQL statement and returns its rows. */
export type SqlExec = (
  query: string,
  ...bindings: ReadonlyArray<string | number | null>
) => ReadonlyArray<Readonly<Record<string, unknown>>>;

/** A record of a sent `never_called` function stays this long. */
const SENT_ZERO_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
/** A record of a taken delta id stays this long. */
const PUSHED_RETENTION_MS = 24 * 60 * 60 * 1_000;
/**
 * The functions of one push statement. One JSON value of this size stays far below the SQLite
 * limit of one value, also with long file paths.
 */
const PUSH_CHUNK = 250;

const COLUMNS =
  "commit_sha, fn_key, file_path, function_name, line_number, column_number, end_line, end_column, hits";

const CREATE_TABLES: ReadonlyArray<string> = Arr.map(
  ["coverage_pending", "coverage_sending"],
  (table) => `CREATE TABLE IF NOT EXISTS ${table} (
    commit_sha TEXT NOT NULL,
    fn_key TEXT NOT NULL,
    file_path TEXT NOT NULL,
    function_name TEXT NOT NULL,
    line_number INTEGER,
    column_number INTEGER,
    end_line INTEGER,
    end_column INTEGER,
    hits INTEGER NOT NULL,
    PRIMARY KEY (commit_sha, fn_key)
  )`,
).concat([
  `CREATE TABLE IF NOT EXISTS coverage_batch (
    commit_sha TEXT PRIMARY KEY,
    payload_id TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS coverage_sent_zero (
    commit_sha TEXT NOT NULL,
    fn_key TEXT NOT NULL,
    sent_at INTEGER NOT NULL,
    PRIMARY KEY (commit_sha, fn_key)
  )`,
  `CREATE TABLE IF NOT EXISTS coverage_pushed (
    delta_id TEXT PRIMARY KEY,
    pushed_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS coverage_pace (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    stopped INTEGER NOT NULL,
    last_sent_at INTEGER,
    server_min_interval_ms INTEGER NOT NULL,
    retry_after_until INTEGER NOT NULL,
    retry_count INTEGER NOT NULL
  )`,
]);

const field = (name: string): string => `json_extract(e.value, '$.${name}')`;

const PUSH = `INSERT INTO coverage_pending (${COLUMNS})
  SELECT ?, ${field("k")}, ${field("f")}, ${field("n")}, ${field("l")}, ${field("c")},
    ${field("el")}, ${field("ec")}, ${field("h")}
  FROM json_each(?) AS e
  WHERE ${field("h")} > 0 OR NOT EXISTS (
    SELECT 1 FROM coverage_sent_zero AS z WHERE z.commit_sha = ? AND z.fn_key = ${field("k")}
  )
  ON CONFLICT (commit_sha, fn_key) DO UPDATE SET hits = coverage_pending.hits + excluded.hits`;

const RECORD_SENT_ZEROS = `INSERT INTO coverage_sent_zero (commit_sha, fn_key, sent_at)
  SELECT commit_sha, fn_key, ? FROM coverage_sending WHERE hits = 0
  ON CONFLICT (commit_sha, fn_key) DO UPDATE SET sent_at = excluded.sent_at`;

const SAVE_PACE = `INSERT INTO coverage_pace
  (id, stopped, last_sent_at, server_min_interval_ms, retry_after_until, retry_count)
  VALUES (1, ?, ?, ?, ?, ?)
  ON CONFLICT (id) DO UPDATE SET stopped = excluded.stopped,
    last_sent_at = excluded.last_sent_at,
    server_min_interval_ms = excluded.server_min_interval_ms,
    retry_after_until = excluded.retry_after_until,
    retry_count = excluded.retry_count`;

const SendingRow = Schema.Struct({
  commit_sha: Schema.String,
  payload_id: Schema.String,
  file_path: Schema.String,
  function_name: Schema.String,
  line_number: Schema.NullOr(Schema.Finite),
  column_number: Schema.NullOr(Schema.Finite),
  end_line: Schema.NullOr(Schema.Finite),
  end_column: Schema.NullOr(Schema.Finite),
  hits: Schema.Finite,
});

type SendingRow = typeof SendingRow.Type;

const PaceRow = Schema.Struct({
  stopped: Schema.Finite,
  last_sent_at: Schema.NullOr(Schema.Finite),
  server_min_interval_ms: Schema.Finite,
  retry_after_until: Schema.Finite,
  retry_count: Schema.Finite,
});

const decodeSendingRow = Schema.decodeUnknownOption(SendingRow);
const decodePaceRow = Schema.decodeUnknownOption(PaceRow);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/** The identity of one function in one commit, as in the isolate snapshot. */
const coverageKey = (entry: FunctionCoverage): string =>
  `${entry.filePath}::${entry.functionName}::${entry.lineNumber ?? "?"}::${entry.columnNumber ?? "?"}`;

const toFunction = (row: SendingRow): FunctionCoverage => ({
  filePath: row.file_path,
  functionName: row.function_name,
  lineNumber: row.line_number,
  ...(row.column_number === null ? {} : { columnNumber: row.column_number }),
  ...(row.end_line === null ? {} : { endLine: row.end_line }),
  ...(row.end_column === null ? {} : { endColumn: row.end_column }),
  hitCount: row.hits,
  trackingState: row.hits > 0 ? "called" : "never_called",
});

const groupByCommit = (rows: ReadonlyArray<SendingRow>): ReadonlyArray<CoverageDelta> => {
  const byCommit = new Map<string, { deltaId: string; functions: Array<FunctionCoverage> }>();
  for (const row of rows) {
    const group = byCommit.get(row.commit_sha) ?? { deltaId: row.payload_id, functions: [] };
    group.functions.push(toFunction(row));
    byCommit.set(row.commit_sha, group);
  }
  return Arr.map([...byCommit], ([commitSha, group]) => ({ commitSha, ...group }));
};

const encodeChunk = (functions: ReadonlyArray<FunctionCoverage>): Effect.Effect<string> =>
  encodeJson(
    Arr.map(functions, (entry) => ({
      k: coverageKey(entry),
      f: entry.filePath,
      n: entry.functionName,
      l: entry.lineNumber,
      c: entry.columnNumber ?? null,
      el: entry.endLine ?? null,
      ec: entry.endColumn ?? null,
      h: entry.trackingState === "called" ? Math.max(0, entry.hitCount) : 0,
    })),
  ).pipe(Effect.orDie);

/** How a send in flight ended. */
export type SendEnd = "delivered" | "dropped" | "kept";

/** The store of the relay. */
export type RelayStore = {
  /** Adds the hits of one delta to the pending counters, one time for each delta id. */
  readonly push: (delta: CoverageDelta, nowMs: number) => Effect.Effect<void>;
  /**
   * Returns the send in flight, one delta for each commit. Without one, moves at most
   * `maxFunctions` pending rows to a new send in flight with new payload ids.
   */
  readonly begin: (
    maxFunctions: number,
    newId: () => string,
  ) => Effect.Effect<ReadonlyArray<CoverageDelta>>;
  /** Ends the send in flight. `kept` keeps it for the next send. */
  readonly settle: (end: SendEnd, nowMs: number) => Effect.Effect<void>;
  /** Whether a send in flight or pending counters wait. */
  readonly hasWork: () => Effect.Effect<boolean>;
  readonly loadPace: () => Effect.Effect<PaceState | undefined>;
  readonly savePace: (state: PaceState) => Effect.Effect<void>;
};

/** Creates the tables when they do not exist and returns the store. */
export const makeRelayStore = (exec: SqlExec): Effect.Effect<RelayStore> =>
  Effect.sync(() => {
    for (const statement of CREATE_TABLES) {
      exec(statement);
    }

    const readSending = (): ReadonlyArray<CoverageDelta> =>
      groupByCommit(
        Arr.getSomes(
          Arr.map(
            exec(
              `SELECT s.commit_sha, b.payload_id, s.file_path, s.function_name, s.line_number,
                s.column_number, s.end_line, s.end_column, s.hits
              FROM coverage_sending AS s JOIN coverage_batch AS b ON b.commit_sha = s.commit_sha
              ORDER BY s.commit_sha, s.file_path, s.line_number, s.column_number, s.function_name`,
            ),
            (row) => decodeSendingRow(row),
          ),
        ),
      );

    return {
      push: (delta, nowMs) =>
        Effect.flatMap(
          Effect.forEach(Arr.chunksOf(delta.functions, PUSH_CHUNK), encodeChunk),
          (chunks) =>
            Effect.sync(() => {
              const seen =
                exec("SELECT 1 AS found FROM coverage_pushed WHERE delta_id = ?", delta.deltaId)
                  .length > 0;
              if (seen) {
                return;
              }
              exec(
                "INSERT INTO coverage_pushed (delta_id, pushed_at) VALUES (?, ?)",
                delta.deltaId,
                nowMs,
              );
              for (const chunk of chunks) {
                exec(PUSH, delta.commitSha, chunk, delta.commitSha);
              }
            }),
        ),
      begin: (maxFunctions, newId) =>
        Effect.sync(() => {
          const inFlight = readSending();
          if (inFlight.length > 0) {
            return inFlight;
          }
          exec(
            `INSERT INTO coverage_sending (${COLUMNS})
              SELECT ${COLUMNS} FROM coverage_pending ORDER BY commit_sha, fn_key LIMIT ?`,
            maxFunctions,
          );
          exec(
            `DELETE FROM coverage_pending
              WHERE (commit_sha, fn_key) IN (SELECT commit_sha, fn_key FROM coverage_sending)`,
          );
          const commits = exec("SELECT DISTINCT commit_sha FROM coverage_sending");
          for (const row of commits) {
            const commitSha = row["commit_sha"];
            if (typeof commitSha === "string") {
              exec(
                "INSERT INTO coverage_batch (commit_sha, payload_id) VALUES (?, ?)",
                commitSha,
                newId(),
              );
            }
          }
          return readSending();
        }),
      settle: (end, nowMs) =>
        Effect.sync(() => {
          if (end === "kept") {
            return;
          }
          if (end === "delivered") {
            exec(RECORD_SENT_ZEROS, nowMs);
          }
          exec("DELETE FROM coverage_sending");
          exec("DELETE FROM coverage_batch");
          exec("DELETE FROM coverage_sent_zero WHERE sent_at < ?", nowMs - SENT_ZERO_RETENTION_MS);
          exec("DELETE FROM coverage_pushed WHERE pushed_at < ?", nowMs - PUSHED_RETENTION_MS);
        }),
      hasWork: () =>
        Effect.sync(
          () =>
            exec(
              `SELECT 1 AS found WHERE EXISTS (SELECT 1 FROM coverage_sending)
                OR EXISTS (SELECT 1 FROM coverage_pending)`,
            ).length > 0,
        ),
      loadPace: () =>
        Effect.sync(() =>
          Option.getOrUndefined(
            Option.map(
              Option.flatMap(Arr.head(exec("SELECT * FROM coverage_pace WHERE id = 1")), (row) =>
                decodePaceRow(row),
              ),
              (row): PaceState => ({
                stopped: row.stopped !== 0,
                lastSentAt: row.last_sent_at,
                serverMinIntervalMs: row.server_min_interval_ms,
                retryAfterUntil: row.retry_after_until,
                retryCount: row.retry_count,
              }),
            ),
          ),
        ),
      savePace: (state) =>
        Effect.sync(() => {
          exec(
            SAVE_PACE,
            state.stopped ? 1 : 0,
            state.lastSentAt,
            state.serverMinIntervalMs,
            state.retryAfterUntil,
            state.retryCount,
          );
        }),
    };
  });
