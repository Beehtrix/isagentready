/**
 * Deploy-time build configuration for API Worker runtime coverage (docs/operations/fallow-cloud.md).
 *
 * `worker.ts` loads this module only through a dynamic import inside its Alchemy Worker props
 * Effect, so workerd never imports or evaluates it at Worker startup. Keeping
 * `oxc-coverage-instrument` in `external` prevents the native instrumenter from entering the
 * Worker bundle whether coverage is on or off.
 */
import {
  fallowCoveragePlugin,
  type FallowCoveragePlugin,
} from "@fallow-cli/beacon/coverage-plugin";
import { hasValidCoverageEnv } from "./apiCoverage.ts";

/** Alchemy's default workerd externals plus the build-time native coverage instrumenter. */
const WORKER_EXTERNALS = ["lightningcss", "fsevents", "oxc-coverage-instrument"];

/** The root of the repository as a POSIX path (deploy hosts run macOS or Linux). */
const repositoryRoot = decodeURIComponent(new URL("../../../..", import.meta.url).pathname);

/**
 * The plugin counts only workspace source. Generated data modules stay out, as they stay out of
 * the static inventory (`tools/deploy/src/inventory.ts`).
 */
const COVERAGE_SCOPE = {
  include: [/^(?:apps|packages|lib)\//],
  exclude: [/^packages\/rendering\/src\/font-data\.ts$/, /^packages\/i18n\/src\/paraglide\//],
};

/** The Worker `build` props that keep the instrumenter external and enable counters when keys are set. */
type WorkerCoverageBuild = {
  readonly build: {
    readonly input: {
      readonly external: Array<string>;
      readonly plugins?: Array<FallowCoveragePlugin>;
    };
  };
};

/**
 * Returns the Worker `build` props for the current deploy environment. Without keys the props
 * hold no plugin: `alchemy dev` sends the props to its sidecar process, and a plugin hook does
 * not survive that step.
 */
export const workerCoverageBuild = (variables: NodeJS.ProcessEnv): WorkerCoverageBuild => ({
  build: {
    input: {
      external: [...WORKER_EXTERNALS],
      ...(hasValidCoverageEnv(variables)
        ? { plugins: [fallowCoveragePlugin({ root: repositoryRoot, ...COVERAGE_SCOPE })] }
        : {}),
    },
  },
});
