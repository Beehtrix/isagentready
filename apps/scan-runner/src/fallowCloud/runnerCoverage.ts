/**
 * The runtime coverage and CPU profiling of the runner containers for Fallow Cloud
 * (docs/operations/fallow-cloud.md).
 *
 * - Coverage is on only when the deploy gives an ingest key (`FALLOW_INGEST_KEY`, prefix
 *   `fallow_pub_k1_` or `fallow_srv_k1_`) and the full commit SHA (`FALLOW_COMMIT_SHA`).
 *   `tools/deploy` sets the SHA. Local development, the test lanes and the preview stage have no
 *   key, so the runners build no counters and send nothing.
 * - With coverage on, `fallowCoveragePlugin` adds counters to the bundle, and the beacon sends the
 *   function counts. A payload holds file paths, function names, counts, the commit SHA and the
 *   runner name. It holds no request, URL, address or scanned domain.
 * - When `FALLOW_INGEST_KEY` is a server-ingest key (`fallow_srv_k1_`), the scan, tool and audit
 *   runners also emit inline source maps without embedded source text and run `createCpuProfiler`
 *   in manual window mode (`beginWindow` / `endWindow`). Inline maps travel inside `index.mjs` and
 *   `*.js` chunks into the container image (`@alchemy.run/cloudflare` copies `index.mjs` and `*.js`
 *   only, not `*.map`). `loadSourceMapRemap` maps bundled frames to repository paths.
 * - The host destroys a scan, tool or audit container after its work. These runners take no
 *   timed snapshot (`manual`): they send the counts and profile before each answer
 *   (`RunnerCoverage.flush`), with a time limit. The host keeps the outbound runner warm for 30
 *   seconds after a call, so that runner takes and sends a snapshot every 10 seconds and no call
 *   waits for a send.
 * - A bundle file can hold functions that run only in a Worker or on the deploy machine. A
 *   runner cannot see those calls, so a function outside `apps/scan-runner/` that did not run
 *   goes out as `untracked`, not as `never_called` (`neverCalledPaths`).
 * - A full key (`fallow_live_k1_`) never reaches a container: a runner fetches untrusted sites.
 */
import { createNodeBeacon, type BeaconConfig, type NodeBeacon } from "@fallow-cli/beacon";
import {
  fallowCoveragePlugin,
  type FallowCoveragePlugin,
} from "@fallow-cli/beacon/coverage-plugin";
import {
  createCpuProfiler,
  type CpuProfiler,
  type InspectorApi,
} from "@fallow-cli/beacon/profiler";
import { loadSourceMapRemap } from "@fallow-cli/beacon/source-map-remap";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Str from "effect/String";
import { fileURLToPath, pathToFileURL } from "node:url";

/** The project of this repository in Fallow Cloud. */
export const FALLOW_PROJECT_ID = "isagentready/isagentready";

/** The beacon needs an explicit endpoint: without one it sends nothing. */
const DEFAULT_ENDPOINT = "https://api.fallow.cloud";
const PUBLISHABLE_INGEST_KEY_PREFIX = "fallow_pub_k1_";
const SERVER_INGEST_KEY_PREFIX = "fallow_srv_k1_";
const COMMIT_SHA = /^[0-9a-f]{40}$/;

/** The four runner containers. Fallow Cloud compares each one with the same runner of another deploy. */
export type RunnerSurface = "scan-runner" | "tool-runner" | "audit-runner" | "outbound-runner";

/** The coverage settings of one deploy. */
type CoverageSettings = {
  readonly ingestKey: string;
  readonly commitSha: string;
  readonly endpoint: string;
  readonly projectId: string;
  /** True when the key is a server-ingest key (`fallow_srv_k1_`), which accepts CPU profiles. */
  readonly cpuProfile: boolean;
};

type Variables = NodeJS.ProcessEnv;

const isIngestKey = (key: string): boolean =>
  Str.startsWith(PUBLISHABLE_INGEST_KEY_PREFIX)(key) ||
  Str.startsWith(SERVER_INGEST_KEY_PREFIX)(key);

/**
 * The coverage settings from the environment, or null when coverage is off. A key without an
 * ingest prefix (`fallow_pub_k1_` or `fallow_srv_k1_`) or a SHA that is not a full commit SHA
 * turns coverage off.
 */
export const coverageSettings = (variables: Variables): CoverageSettings | null => {
  const ingestKey = variables["FALLOW_INGEST_KEY"] ?? "";
  const commitSha = variables["FALLOW_COMMIT_SHA"] ?? "";
  const endpoint = variables["FALLOW_API_URL"] ?? "";
  const projectId = Str.trim(variables["FALLOW_PROJECT_ID"] ?? "");
  return isIngestKey(ingestKey) && COMMIT_SHA.test(commitSha)
    ? {
        ingestKey,
        commitSha,
        endpoint: endpoint === "" ? DEFAULT_ENDPOINT : endpoint,
        projectId: projectId === "" ? FALLOW_PROJECT_ID : projectId,
        cpuProfile: Str.startsWith(SERVER_INGEST_KEY_PREFIX)(ingestKey),
      }
    : null;
};

/** How each runner takes its snapshots. */
const SEND_PLANS: Record<
  RunnerSurface,
  Pick<BeaconConfig, "snapshotSchedule" | "flushIntervalMs">
> = {
  "scan-runner": { snapshotSchedule: "manual" },
  "tool-runner": { snapshotSchedule: "manual" },
  "audit-runner": { snapshotSchedule: "manual" },
  "outbound-runner": { snapshotSchedule: "interval", flushIntervalMs: 10_000 },
};

/** The beacon configuration of one runner. It reads only the counters of the bundle. */
const beaconConfig = (settings: CoverageSettings, surface: RunnerSurface): BeaconConfig => ({
  apiKey: settings.ingestKey,
  projectId: settings.projectId,
  endpoint: settings.endpoint,
  commitSha: settings.commitSha,
  coverageOrigin: "production",
  coverageSource: "istanbul",
  runtimeSurface: surface,
  ...SEND_PLANS[surface],
  // Only the runner files run in the containers alone. Other unhit functions go out as `untracked`.
  neverCalledPaths: [/^apps\/scan-runner\//],
  // Workers Logs keep these lines. They name the reason, never the key.
  onRuntimeMismatch: (detail) => {
    Effect.runSync(Effect.logError(`Fallow Cloud coverage is off in ${surface}: ${detail.reason}`));
  },
  onFallback: () => {
    Effect.runSync(
      Effect.logError(`Fallow Cloud refused the coverage of ${surface} or has no coverage source`),
    );
  },
});

/** The beacon of one runner, or null without settings. A null beacon sends nothing. */
export const coverageBeacon = (
  settings: CoverageSettings | null,
  surface: RunnerSurface,
  flushIntervalMs?: number,
): NodeBeacon | null =>
  settings === null
    ? null
    : createNodeBeacon({
        ...beaconConfig(settings, surface),
        ...(flushIntervalMs === undefined ? {} : { flushIntervalMs }),
      });

const shouldProfile = (settings: CoverageSettings | null, surface: RunnerSurface): boolean =>
  settings !== null && settings.cpuProfile && SEND_PLANS[surface].snapshotSchedule === "manual";

/**
 * Safety cutoff for one manual CPU profile window. Covers the longest runner
 * deadlines (150 s scan and audit page, 180 s audit prepare) with margin.
 */
const MAX_MANUAL_WINDOW_MS = 200_000;

/** The longest wait for one send of the counts or profile. A slow Fallow Cloud does not hold a scan longer. */
const FLUSH_LIMIT = "2 seconds";
const BEGIN_WINDOW_LIMIT = "1 second";
/**
 * Budget for decoding bundle source maps once during container `ready()`.
 * `runnerStart` allows 30 seconds for `ready()`, while cold 1/4 vCPU boots can
 * exceed 1 second when decoding inline maps for large bundles.
 */
const SOURCE_MAP_LOAD_LIMIT = "5 seconds";

type RemapPosition = NonNullable<BeaconConfig["remapPosition"]>;

/** Keeps each frame at its bundled position. */
const NO_REMAP: RemapPosition = () => null;

/** The path roots of the static inventory and of the dependencies. */
const KNOWN_ROOT = /^(?:apps|packages|lib|node_modules)\//;

/**
 * Keeps only a remapped frame whose path the inventory can join. Another frame keeps its bundled
 * position. The bundle writes repository paths (`repositorySourcePath`), so this is a guard for a
 * map that the build did not write.
 */
export const inventoryRemap =
  (remap: RemapPosition): RemapPosition =>
  (filePath, line, column) => {
    const position = remap(filePath, line, column);
    return position !== null && KNOWN_ROOT.test(position.filePath ?? "") ? position : null;
  };

/** The remap of the bundle frames. A frame without a map keeps its bundled position. */
const loadRemap = (
  surface: RunnerSurface,
  sourceMapDir: string | undefined,
): Effect.Effect<RemapPosition> =>
  Effect.tryPromise(() =>
    loadSourceMapRemap(sourceMapDir ?? fileURLToPath(new URL(".", import.meta.url))),
  ).pipe(
    Effect.map(inventoryRemap),
    Effect.timeout(SOURCE_MAP_LOAD_LIMIT),
    Effect.catch(() =>
      Effect.as(
        Effect.logWarning(`Fallow Cloud CPU profiler loaded no source maps for ${surface}`),
        NO_REMAP,
      ),
    ),
  );

/** The manual CPU profiler of a scan, tool or audit runner with a server-ingest key. */
const coverageProfiler = (
  settings: CoverageSettings,
  surface: RunnerSurface,
  remapPosition: RemapPosition,
  inspectorApi?: InspectorApi,
): CpuProfiler =>
  createCpuProfiler(
    {
      ...beaconConfig(settings, surface),
      schedule: "manual",
      maxManualWindowMs: MAX_MANUAL_WINDOW_MS,
      remapPosition,
    },
    inspectorApi,
  );

/** Optional overrides for tests. */
type RunnerCoverageOptions = {
  readonly flushIntervalMs?: number;
  readonly inspectorApi?: InspectorApi;
  readonly sourceMapDir?: string;
};

/** The start, manual CPU window, and send of one runner. All do nothing without settings. */
type RunnerCoverage = {
  /**
   * Starts the beacon (and manual CPU profiler with `fallow_srv_k1_`) one time. Alchemy also
   * evaluates a container program on the deploy machine, so a runner runs this effect at its first
   * `ready` call, which happens only in the container.
   */
  readonly start: Effect.Effect<void>;
  /** Starts one manual CPU profile window when CPU profiling is active. It never fails. */
  readonly beginWindow: Effect.Effect<void>;
  /** Ends any active CPU window and sends counts and profiles, waiting at most `FLUSH_LIMIT`. It never fails. */
  readonly flush: Effect.Effect<void>;
  /** Stops the beacon and CPU profiler and releases the inspector guard. It never fails. */
  readonly stop: Effect.Effect<void>;
};

/** Runs a promise of the beacon with a time limit. It never fails. */
const settle = (run: () => Promise<unknown>): Effect.Effect<void> =>
  Effect.tryPromise(run).pipe(Effect.timeout(FLUSH_LIMIT), Effect.ignore);

/** The coverage and optional CPU profiler of one runner. */
export const runnerCoverage = (
  settings: CoverageSettings | null,
  surface: RunnerSurface,
  options?: RunnerCoverageOptions,
): RunnerCoverage => {
  if (settings === null) {
    return { start: Effect.void, beginWindow: Effect.void, flush: Effect.void, stop: Effect.void };
  }
  let beacon: NodeBeacon | null = null;
  let profiler: CpuProfiler | null = null;
  const start = Effect.gen(function* () {
    beacon ??= coverageBeacon(settings, surface, options?.flushIntervalMs);
    beacon?.start();
    if (profiler === null && shouldProfile(settings, surface)) {
      const remap = yield* loadRemap(surface, options?.sourceMapDir);
      profiler = coverageProfiler(settings, surface, remap, options?.inspectorApi);
    }
    profiler?.start();
  });
  const beginWindow = Effect.suspend(() => {
    const active = profiler;
    return active === null
      ? Effect.void
      : Effect.tryPromise(() => active.beginWindow()).pipe(
          Effect.timeout(BEGIN_WINDOW_LIMIT),
          Effect.ignore,
        );
  });
  const flush = Effect.suspend(() => {
    const startedBeacon = beacon;
    const startedProfiler = profiler;
    return Effect.all(
      [
        startedBeacon === null ? Effect.void : settle(() => startedBeacon.flush()),
        startedProfiler === null
          ? Effect.void
          : settle(() =>
              startedProfiler
                .endWindow()
                .catch(() => undefined)
                .then(() => startedProfiler.flush()),
            ),
      ],
      { concurrency: "unbounded", discard: true },
    );
  });
  const stop = Effect.suspend(() => {
    const startedBeacon = beacon;
    const startedProfiler = profiler;
    beacon = null;
    profiler = null;
    return Effect.all(
      [
        startedBeacon === null ? Effect.void : settle(() => startedBeacon.stop()),
        startedProfiler === null ? Effect.void : settle(() => startedProfiler.stop()),
      ],
      { concurrency: "unbounded", discard: true },
    );
  });
  return { start, beginWindow, flush, stop };
};

/** The root of the repository: the counters use paths relative to it. */
const repositoryRoot = fileURLToPath(new URL("../../../..", import.meta.url));

/**
 * Writes each source of a bundle map relative to the repository root, as the static inventory
 * does (`sourcemapPathTransform`). By default the sources are relative to the output folder that
 * Alchemy picks. Outside a deploy that is `apps/scan-runner/dist` (sources `../src/...`), and the
 * folder can be outside the checkout. The remap cannot turn such a source into a repository path
 * (#239). A source outside the repository keeps its default path.
 */
const repositorySourcePath = (relativeSourcePath: string, sourcemapPath: string): string => {
  const encoded = Arr.join(Arr.map(Str.split("/")(relativeSourcePath), encodeURIComponent), "/");
  const source = fileURLToPath(new URL(encoded, pathToFileURL(sourcemapPath)));
  return Str.startsWith(repositoryRoot)(source)
    ? Str.slice(repositoryRoot.length)(source)
    : relativeSourcePath;
};

/**
 * The plugin counts only workspace source. Generated data modules stay out, as they stay out of
 * the static inventory (`tools/deploy/src/inventory.ts`).
 */
const COVERAGE_SCOPE = {
  include: [/^(?:apps|packages|lib)\//],
  exclude: [/^packages\/rendering\/src\/font-data\.ts$/, /^packages\/i18n\/src\/paraglide\//],
};

/** The container settings that coverage adds. They are empty when coverage is off. */
export type CoverageContainerSettings = {
  readonly env?: Record<string, string>;
  readonly external?: Array<string>;
  readonly autoInstallExternals?: boolean;
  readonly build?: {
    readonly input: { readonly plugins: Array<FallowCoveragePlugin> };
    readonly output?: {
      readonly sourcemap: "inline";
      readonly sourcemapExcludeSources: true;
      readonly sourcemapPathTransform: typeof repositorySourcePath;
    };
  };
};

/**
 * The bundle and environment settings of a runner image for the deploy.
 *
 * - The instrumenter stays external and the image does not install it: the container runs the
 *   instrumented code and never loads the instrumenter.
 * - Without coverage, the bundle has no counters and the environment does not change. The
 *   bundle still holds the beacon and the plugin code, but no runner starts the beacon.
 * - With a server-ingest key (`fallow_srv_k1_`), profiling runners (`scan-runner`, `tool-runner`,
 *   `audit-runner`) also emit inline source maps without embedded source text so
 *   `createCpuProfiler` can remap bundled frames locally inside the container image. The map
 *   sources are repository paths (`repositorySourcePath`).
 *   `outbound-runner` does not profile and omits inline source maps.
 */
export const coverageContainerSettings = (
  variables: Variables,
  surface: RunnerSurface = "scan-runner",
): CoverageContainerSettings => {
  const settings = coverageSettings(variables);
  const external = { external: ["oxc-coverage-instrument"], autoInstallExternals: false };
  if (settings === null) {
    return external;
  }
  const endpoint = variables["FALLOW_API_URL"] ?? "";
  const projectId = Str.trim(variables["FALLOW_PROJECT_ID"] ?? "");
  return {
    ...external,
    env: {
      FALLOW_INGEST_KEY: settings.ingestKey,
      FALLOW_COMMIT_SHA: settings.commitSha,
      ...(endpoint === "" ? {} : { FALLOW_API_URL: endpoint }),
      ...(projectId === "" ? {} : { FALLOW_PROJECT_ID: projectId }),
    },
    build: {
      input: { plugins: [fallowCoveragePlugin({ root: repositoryRoot, ...COVERAGE_SCOPE })] },
      ...(shouldProfile(settings, surface)
        ? {
            output: {
              sourcemap: "inline" as const,
              sourcemapExcludeSources: true as const,
              sourcemapPathTransform: repositorySourcePath,
            },
          }
        : {}),
    },
  };
};
