/**
 * The runner bundle of a deploy with coverage. The file deploys no stack.
 *
 * The container provider of Alchemy bundles a runner two times: `diff` bundles it for the image
 * hash of an existing runner, and create or update bundles it for the image. `diff` gives the
 * props to `stripEffects` first. Both bundles must hold the counters and have the same hash, or
 * each deploy fails or updates every runner image (#260).
 */
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Bundle from "alchemy/Bundle";
import { stripEffects } from "alchemy/Diff";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { fileURLToPath } from "node:url";
import { loadSourceMapRemap } from "@fallow-cli/beacon/source-map-remap";
import { coverageContainerSettings } from "../../apps/scan-runner/src/fallowCloud/runnerCoverage.ts";

/** A runner source file without imports below `apps/`, so the plugin instruments it. */
const ENTRY = fileURLToPath(
  new URL("../../apps/scan-runner/src/scan/instances.ts", import.meta.url),
);

const settings = coverageContainerSettings({
  FALLOW_INGEST_KEY: "fallow_pub_k1_lane-test-value",
  FALLOW_COMMIT_SHA: "0123456789abcdef0123456789abcdef01234567",
});

const serverSettings = coverageContainerSettings({
  FALLOW_INGEST_KEY: "fallow_srv_k1_lane-test-value",
  FALLOW_COMMIT_SHA: "0123456789abcdef0123456789abcdef01234567",
});

/**
 * The folder that the container provider bundles a runner in: the nearest folder of the entry
 * with a `package.json` (`findCwdForBundle`).
 */
const RUNNER_DIR = fileURLToPath(new URL("../../apps/scan-runner", import.meta.url));

/**
 * Bundles the entry with the plugins and output options of `build`, and gives the code and the
 * hash. The container provider sets the bundle `cwd`. Alchemy picks the output folder: during a
 * deploy it is `<dotAlchemy>/bundles/...`, outside a deploy it is the default `dist`.
 */
const bundleWith = (build: typeof settings.build, dir?: string) =>
  Bundle.build(
    { input: ENTRY, cwd: RUNNER_DIR, platform: "node", plugins: build?.input.plugins },
    { format: "esm", ...build?.output, ...(dir === undefined ? {} : { dir }) },
  ).pipe(
    Effect.map(({ files: [entry], hash }) => ({
      hash,
      code:
        typeof entry.content === "string" ? entry.content : new TextDecoder().decode(entry.content),
    })),
  );

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const decodeInlineSourceMap = (code: string) =>
  Effect.gen(function* () {
    const trimmed = Str.trimEnd(code);
    const lastLineAt = Str.lastIndexOf("\n")(trimmed);
    const lastLine = Option.isSome(lastLineAt) ? Str.slice(lastLineAt.value + 1)(trimmed) : trimmed;
    const marker = "base64,";
    const markerAt = Str.indexOf(marker)(lastLine);
    expect(markerAt._tag).toBe("Some");
    const encoded =
      markerAt._tag === "Some" ? Str.slice(markerAt.value + marker.length)(lastLine) : "";
    return yield* decodeJson(Buffer.from(encoded, "base64").toString("utf8"));
  });

/** The source position of `SCAN_RUNNER_SLOTS` in the runner source. */
const INSTANCES_POSITION = {
  filePath: "apps/scan-runner/src/scan/instances.ts",
  line: 6,
  column: 0,
};

/** Writes the bundle to a new folder, as the image does, and remaps the `SCAN_RUNNER_SLOTS` line. */
const remapRunnerSlots = (code: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "runner-bundle-map-" });
    const bundlePath = path.join(dir, "index.mjs");
    yield* fs.writeFileString(bundlePath, code);
    const remap = yield* Effect.promise(() => loadSourceMapRemap(dir));
    const lineIndex = Arr.findFirstIndex(Str.split("\n")(code), (line) =>
      Str.includes("SCAN_RUNNER_SLOTS =")(line),
    );
    expect(lineIndex._tag).toBe("Some");
    return lineIndex._tag === "Some" ? remap(bundlePath, lineIndex.value + 1, 0) : null;
  });

describe("the runner bundle with coverage", () => {
  it.effect("holds the counters when Alchemy creates or updates a runner image", () =>
    Effect.gen(function* () {
      const { code } = yield* bundleWith(settings.build);
      expect(code).toContain("apps/scan-runner/src/scan/instances.ts");
      expect(code).toContain("__coverage__");
    }),
  );

  it.effect("has the same hash when Alchemy compares the props of an existing runner", () =>
    Effect.gen(function* () {
      const applied = yield* bundleWith(settings.build);
      const compared = yield* bundleWith(stripEffects(settings).build);
      expect(compared.code).toContain("__coverage__");
      expect(compared.hash).toBe(applied.hash);
    }),
  );

  it.effect(
    "embeds an inline source map without source text for server-ingest keys and keeps the same hash after stripEffects",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const applied = yield* bundleWith(serverSettings.build);
          const compared = yield* bundleWith(stripEffects(serverSettings).build);
          expect(compared.hash).toBe(applied.hash);
          expect(applied.code).toContain("sourceMappingURL=data:application/json;");
          const decodedMap = yield* decodeInlineSourceMap(applied.code);
          expect(typeof decodedMap === "object" && decodedMap !== null).toBe(true);
          if (typeof decodedMap === "object" && decodedMap !== null) {
            expect(Reflect.has(decodedMap, "sourcesContent")).toBe(false);
          }

          const remapped = yield* remapRunnerSlots(applied.code);
          expect(remapped).toEqual(INSTANCES_POSITION);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "maps a runner frame to its repository path when the output folder is outside the checkout",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const outside = yield* fs.makeTempDirectoryScoped({ prefix: "runner-bundle-out-" });
          const { code } = yield* bundleWith(serverSettings.build, outside);
          expect(yield* remapRunnerSlots(code)).toEqual(INSTANCES_POSITION);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
