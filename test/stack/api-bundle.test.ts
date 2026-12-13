/**
 * The API Worker bundle through Alchemy's Cloudflare `WorkerBundle` with and without Fallow Cloud
 * coverage. The file deploys no stack.
 *
 * Verifies that enabling `fallowCoveragePlugin` on the real Effect Worker virtual entry:
 * - Keeps `ApiRuntime-*.js` behind a dynamic `import()` from `worker.js` (issue #242).
 * - Dead-code-eliminates `workerCoverage.ts` via `__ALCHEMY_RUNTIME__` so workerd never imports
 *   or runs deploy-time coverage build logic or `oxc-coverage-instrument`.
 * - Embeds Istanbul counters when coverage keys are set and omits them otherwise.
 * - Produces the same bundle hash after Alchemy's `stripEffects` diff pass.
 */
import {
  WorkerBundle,
  workerBundleOptions,
} from "@alchemy.run/cloudflare/Workers/Sources/Rolldown";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { stripEffects } from "alchemy/Diff";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Str from "effect/String";
import { fileURLToPath } from "node:url";
import { workerCoverageBuild } from "../../apps/api/src/config/workerCoverage.ts";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const ENTRY = `${REPO_ROOT}apps/api/src/${"worker.ts"}`;
const SHA = "0123456789abcdef0123456789abcdef01234567";

const offBuild = workerCoverageBuild({});
const onBuild = workerCoverageBuild({
  FALLOW_INGEST_KEY: "fallow_srv_k1_lane-test-value",
  FALLOW_COMMIT_SHA: SHA,
});

const bundleApi = (config: typeof onBuild) =>
  Effect.flatMap(WorkerBundle, (bundler) =>
    bundler.build(
      workerBundleOptions({
        id: "Api",
        props: { main: ENTRY, ...config },
        compatibility: { date: "2026-04-01", flags: ["nodejs_compat"] },
        stack: { name: "isagentready", stage: "bundle-test" },
      }),
    ),
  ).pipe(
    Effect.map(({ files, hash }) => ({
      hash,
      files: Arr.map(
        Arr.filter(files, (file) => !Str.endsWith(".map")(file.path)),
        (file) => ({
          name: file.path,
          source:
            typeof file.content === "string"
              ? file.content
              : new TextDecoder().decode(file.content),
        }),
      ),
    })),
    Effect.provide(NodeServices.layer),
  );

const assertLazyInitSplit = (
  files: ReadonlyArray<{ readonly name: string; readonly source: string }>,
): { readonly entrySource: string; readonly runtimeSource: string } => {
  const entry = Arr.findFirst(files, (file) => file.name === "worker.js");
  const runtime = Arr.findFirst(files, (file) => Str.startsWith("ApiRuntime-")(file.name));
  expect(entry._tag).toBe("Some");
  expect(runtime._tag).toBe("Some");
  const entrySource = entry._tag === "Some" ? entry.value.source : "";
  const runtimeName = runtime._tag === "Some" ? runtime.value.name : "";
  const runtimeSource = runtime._tag === "Some" ? runtime.value.source : "";
  const escaped = Str.replaceAll(".", "\\.")(runtimeName);
  expect(entrySource).toMatch(new RegExp(`import\\(["'\`]\\./${escaped}["'\`]\\)`));
  expect(entrySource).not.toMatch(new RegExp(`from\\s*["'\`]\\./${escaped}["'\`]`));
  for (const file of files) {
    expect(file.name).not.toContain("workerCoverage");
    expect(file.source).not.toContain("workerCoverageBuild");
    expect(file.source).not.toContain("oxc-coverage-instrument.darwin");
  }
  return { entrySource, runtimeSource };
};

describe("the API Worker bundle with coverage", () => {
  it.effect(
    "preserves the lazy ApiRuntime import, drops workerCoverage via __ALCHEMY_RUNTIME__, and keeps hash parity after stripEffects",
    () =>
      Effect.gen(function* () {
        const applied = yield* bundleApi(onBuild);
        const compared = yield* bundleApi(stripEffects(onBuild));
        expect(compared.hash).toBe(applied.hash);

        const { runtimeSource } = assertLazyInitSplit(applied.files);
        expect(runtimeSource).toContain("statementMap");
        expect(runtimeSource).toContain("apps/api/src/ApiRuntime.ts");
      }),
    120_000,
  );

  it.effect(
    "adds no counters, drops workerCoverage, and keeps the lazy ApiRuntime import when coverage keys are absent",
    () =>
      Effect.gen(function* () {
        const built = yield* bundleApi(offBuild);
        assertLazyInitSplit(built.files);
        for (const file of built.files) {
          expect(file.source).not.toContain("apps/api/src/ApiRuntime.ts");
          expect(file.source).not.toContain("statementMap");
        }
      }),
    120_000,
  );
});
