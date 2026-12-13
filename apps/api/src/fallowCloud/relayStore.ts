/**
 * The SQLite store of the `CoverageRelay` Durable Object.
 *
 * - `coverage_pending` holds the merged counters of all isolates, one row for each commit and
 *   function. A push adds the hits of a delta to the row.
 * - `coverage_sending` holds the rows of the send in flight. A push during the send goes to
 *   `coverage_pending`, so the send never loses or counts a hit two times.
 * - `coverage_sent_zero` records each function that the relay sent as `never_called` for a
 *   commit. Each new isolate reports all its unhit functions one time. The relay sends each of
 *   them one time for each commit, not one time for each isolate.
 */
import type { FunctionCoverage } from "@fallow-cli/beacon";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { CoverageDelta } from "./ingestClient.ts";

/** Runs one SQL statement and returns its rows. */
export type SqlExec = (
  query: string,
  ...bindings: ReadonlyArray<string | number | null>
) => ReadonlyArray<Readonly<Record<string, unknown>>>;

/** A record of a sent `never_called` function stays this long. */
const SENT_ZERO_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;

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
  `CREATE TABLE IF NOT EXISTS coverage_sent_zero (
    commit_sha TEXT NOT NULL,
    fn_key TEXT NOT NULL,
    sent_at INTEGER NOT NULL,
    PRIMARY KEY (commit_sha, fn_key)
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

const RESTORE_SENDING = `INSERT INTO coverage_pending (${COLUMNS})
  SELECT ${COLUMNS} FROM coverage_sending WHERE true
  ON CONFLICT (commit_sha, fn_key) DO UPDATE SET hits = coverage_pending.hits + excluded.hits`;

const RECORD_SENT_ZEROS = `INSERT INTO coverage_sent_zero (commit_sha, fn_key, sent_at)
  SELECT commit_sha, fn_key, ? FROM coverage_sending WHERE hits = 0
  ON CONFLICT (commit_sha, fn_key) DO UPDATE SET sent_at = excluded.sent_at`;

const PendingRow = Schema.Struct({
  commit_sha: Schema.String,
  fn_key: Schema.String,
  file_path: Schema.String,
  function_name: Schema.String,
  line_number: Schema.NullOr(Schema.Finite),
  column_number: Schema.NullOr(Schema.Finite),
  end_line: Schema.NullOr(Schema.Finite),
  end_column: Schema.NullOr(Schema.Finite),
  hits: Schema.Finite,
});

type PendingRow = typeof PendingRow.Type;

const decodeRow = Schema.decodeUnknownOption(PendingRow);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/** The identity of one function in one commit, as in the isolate snapshot. */
const coverageKey = (entry: FunctionCoverage): string =>
  `${entry.filePath}::${entry.functionName}::${entry.lineNumber ?? "?"}::${entry.columnNumber ?? "?"}`;

const toFunction = (row: PendingRow): FunctionCoverage => ({
  filePath: row.file_path,
  functionName: row.function_name,
  lineNumber: row.line_number,
  ...(row.column_number === null ? {} : { columnNumber: row.column_number }),
  ...(row.end_line === null ? {} : { endLine: row.end_line }),
  ...(row.end_column === null ? {} : { endColumn: row.end_column }),
  hitCount: row.hits,
  trackingState: row.hits > 0 ? "called" : "never_called",
});

const groupByCommit = (rows: ReadonlyArray<PendingRow>): ReadonlyArray<CoverageDelta> => {
  const byCommit = new Map<string, Array<FunctionCoverage>>();
  for (const row of rows) {
    const functions = byCommit.get(row.commit_sha) ?? [];
    functions.push(toFunction(row));
    byCommit.set(row.commit_sha, functions);
  }
  return Arr.map([...byCommit], ([commitSha, functions]) => ({ commitSha, functions }));
};

/** The store of the relay. Each method runs its statements without an await between them. */
export type RelayStore = {
  /** Adds the hits of one delta to the pending counters. */
  readonly push: (delta: CoverageDelta) => Effect.Effect<void>;
  /** Moves the pending counters to the send in flight and returns them, one delta per commit. */
  readonly begin: () => Effect.Effect<ReadonlyArray<CoverageDelta>>;
  /** Ends the send in flight. Without `committed`, its counters go back to the pending counters. */
  readonly settle: (committed: boolean, nowMs: number) => Effect.Effect<void>;
  readonly hasPending: () => Effect.Effect<boolean>;
};

/** Creates the tables when they do not exist and returns the store. */
export const makeRelayStore = (exec: SqlExec): Effect.Effect<RelayStore> =>
  Effect.sync(() => {
    for (const statement of CREATE_TABLES) {
      exec(statement);
    }

    const restoreSending = (): void => {
      exec(RESTORE_SENDING);
      exec("DELETE FROM coverage_sending");
    };

    return {
      push: (delta) =>
        encodeJson(
          Arr.map(delta.functions, (entry) => ({
            k: coverageKey(entry),
            f: entry.filePath,
            n: entry.functionName,
            l: entry.lineNumber,
            c: entry.columnNumber ?? null,
            el: entry.endLine ?? null,
            ec: entry.endColumn ?? null,
            h: entry.trackingState === "called" ? Math.max(0, entry.hitCount) : 0,
          })),
        ).pipe(
          Effect.orDie,
          Effect.map((entries) => {
            exec(PUSH, delta.commitSha, entries, delta.commitSha);
          }),
        ),
      begin: () =>
        Effect.sync(() => {
          // A send that ended without `settle` (the object restarted) did not commit.
          restoreSending();
          exec(`INSERT INTO coverage_sending (${COLUMNS}) SELECT ${COLUMNS} FROM coverage_pending`);
          exec("DELETE FROM coverage_pending");
          const rows = exec(
            `SELECT ${COLUMNS} FROM coverage_sending
              ORDER BY commit_sha, file_path, line_number, column_number, function_name`,
          );
          return groupByCommit(Arr.getSomes(Arr.map(rows, (row) => decodeRow(row))));
        }),
      settle: (committed, nowMs) =>
        Effect.sync(() => {
          if (!committed) {
            restoreSending();
            return;
          }
          exec(RECORD_SENT_ZEROS, nowMs);
          exec("DELETE FROM coverage_sending");
          exec("DELETE FROM coverage_sent_zero WHERE sent_at < ?", nowMs - SENT_ZERO_RETENTION_MS);
        }),
      hasPending: () =>
        Effect.sync(() => exec("SELECT 1 AS found FROM coverage_pending LIMIT 1").length > 0),
    };
  });
