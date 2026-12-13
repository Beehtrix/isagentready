import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import type { InspectorApi, V8CpuProfile } from "@fallow-cli/beacon/profiler";
import { fallowCoveragePlugin } from "@fallow-cli/beacon/coverage-plugin";
import { loadSourceMapRemap } from "@fallow-cli/beacon/source-map-remap";
import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Rec from "effect/Record";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { vi } from "vite-plus/test";
import {
  coverageBeacon,
  coverageContainerSettings,
  coverageSettings,
  FALLOW_PROJECT_ID,
  inventoryRemap,
  runnerCoverage,
} from "../src/fallowCloud/runnerCoverage.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";
/** Test values with the prefixes of ingest keys. They are not keys of Fallow Cloud. */
const TEST_INGEST_KEY = "fallow_pub_k1_lane-test-value";
const TEST_SERVER_INGEST_KEY = "fallow_srv_k1_lane-test-value";
const ENDPOINT = "http://fallow.test";

type Sent = { readonly url: string; readonly body: string };

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

/** The bytes of a request body. The beacon sends a string or gzip bytes. */
const bodyBytes = (body: RequestInit["body"]): Buffer =>
  typeof body === "string"
    ? Buffer.from(body)
    : Buffer.from(body instanceof Uint8Array ? body : []);

/** Replaces `fetch` and records each request with its decoded body text. */
const recordFetch = (): Array<Sent> => {
  const sent: Array<Sent> = [];
  vi.stubGlobal("fetch", (input: string, init: RequestInit): Promise<Response> => {
    const bytes = bodyBytes(init.body);
    const gzip = new Headers(init.headers).get("content-encoding") === "gzip";
    sent.push({ url: input, body: (gzip ? gunzipSync(bytes) : bytes).toString() });
    return Promise.resolve(new Response(null, { status: 202 }));
  });
  return sent;
};

/** A `fetch` that never answers, as a Fallow Cloud that does not respond. */
const hangingFetch = (): Promise<Response> => Effect.runPromise(Effect.never);

let loads = 0;

/**
 * Loads a module with counters, so the global coverage object has one file with two functions.
 * Node keeps each module URL, so each load adds a comment that makes a new URL.
 */
const loadModuleAt = (path: string) =>
  Effect.gen(function* () {
    const result = yield* Effect.promise(() =>
      fallowCoveragePlugin({ root: "/repo" }).transform.handler(
        "export const counted = () => 1;\nexport const unused = () => 2;\n",
        `/repo/${path}`,
      ),
    );
    loads += 1;
    const source = `${result?.code ?? ""}\n// load ${loads}`;
    const module: unknown = yield* Effect.promise(
      () => import(`data:text/javascript,${encodeURIComponent(source)}`),
    );
    const counted: unknown =
      typeof module === "object" ? Reflect.get(module ?? {}, "counted") : null;
    return (): void => {
      if (typeof counted === "function") {
        counted();
      }
    };
  });

const loadCountedModule = loadModuleAt("packages/sample/src/counted.ts");

type Observation = {
  readonly filePath: string;
  readonly functionName: string;
  readonly hitCount: number;
  readonly trackingState: string;
};

const isObservation = (value: unknown): value is Observation =>
  typeof value === "object" &&
  value !== null &&
  typeof Reflect.get(value, "filePath") === "string" &&
  typeof Reflect.get(value, "functionName") === "string" &&
  typeof Reflect.get(value, "hitCount") === "number" &&
  typeof Reflect.get(value, "trackingState") === "string";

/** Every function observation in a decoded request body. */
const observationsIn = (value: unknown): ReadonlyArray<Observation> =>
  isObservation(value)
    ? [value]
    : typeof value === "object" && value !== null
      ? Arr.flatMap(Reflect.ownKeys(value), (key) => observationsIn(Reflect.get(value, key)))
      : [];

/** The observations of all recorded requests, as `file:function:state:count`. */
const observed = (sent: ReadonlyArray<Sent>) =>
  Effect.forEach(sent, (request) => decodeJson(request.body)).pipe(
    Effect.map((bodies) =>
      Arr.map(
        Arr.flatMap(bodies, observationsIn),
        (entry) =>
          `${entry.filePath}:${entry.functionName}:${entry.trackingState}:${entry.hitCount}`,
      ),
    ),
  );

beforeEach(() => {
  Reflect.deleteProperty(globalThis, "__coverage__");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(globalThis, "__coverage__");
});

describe("coverageSettings", () => {
  it("is off without a key, with a full or read key or without a full commit SHA", () => {
    expect(coverageSettings({})).toBeNull();
    expect(coverageSettings({ FALLOW_COMMIT_SHA: SHA })).toBeNull();
    expect(
      coverageSettings({ FALLOW_INGEST_KEY: "fallow_live_k1_full", FALLOW_COMMIT_SHA: SHA }),
    ).toBeNull();
    expect(
      coverageSettings({ FALLOW_INGEST_KEY: "fallow_read_k1_readonly", FALLOW_COMMIT_SHA: SHA }),
    ).toBeNull();
    expect(
      coverageSettings({ FALLOW_INGEST_KEY: TEST_INGEST_KEY, FALLOW_COMMIT_SHA: "0123abc" }),
    ).toBeNull();
    expect(
      coverageSettings({ FALLOW_INGEST_KEY: TEST_INGEST_KEY, FALLOW_COMMIT_SHA: "" }),
    ).toBeNull();
  });

  it("uses the default endpoint unless the environment gives one, and enables CPU profiling for server-ingest keys", () => {
    expect(
      coverageSettings({ FALLOW_INGEST_KEY: TEST_INGEST_KEY, FALLOW_COMMIT_SHA: SHA }),
    ).toEqual({
      ingestKey: TEST_INGEST_KEY,
      commitSha: SHA,
      endpoint: "https://api.fallow.cloud",
      projectId: FALLOW_PROJECT_ID,
      cpuProfile: false,
    });
    expect(
      coverageSettings({
        FALLOW_INGEST_KEY: TEST_SERVER_INGEST_KEY,
        FALLOW_COMMIT_SHA: SHA,
        FALLOW_API_URL: ENDPOINT,
        FALLOW_PROJECT_ID: "fork/repo",
      }),
    ).toEqual({
      ingestKey: TEST_SERVER_INGEST_KEY,
      commitSha: SHA,
      endpoint: ENDPOINT,
      projectId: "fork/repo",
      cpuProfile: true,
    });
  });
});

/** A temporary bundle directory with the given files, removed when the scope closes. */
const bundleDir = (files: Record<string, string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "runner-coverage-" }),
    );
    for (const [name, content] of Rec.toEntries(files)) {
      yield* fs.writeFileString(`${dir}/${name}`, content);
    }
    return dir;
  });

/** A minimal V3 source map that maps line 1, col 0 of a bundle to line 10, col 4 of `source`. */
const singleEntryMapJson = (source: string): string =>
  // Line 1, col 0 -> source 0, line 9 (0-based = 1-based line 10), col 4 -> AASI
  `{"version":3,"sources":["${source}"],"names":[],"mappings":"AASI"}`;

const inlineMapComment = (source: string): string =>
  `//# sourceMappingURL=data:application/json;charset=utf-8;base64,${Buffer.from(singleEntryMapJson(source), "utf8").toString("base64")}`;

describe("inventoryRemap", () => {
  it.effect(
    "keeps a repository or dependency path and drops a path that the inventory cannot join",
    () =>
      Effect.gen(function* () {
        const dir = yield* bundleDir({
          "shared.mjs": `export const x = 1;\n${inlineMapComment("../../packages/scanner/src/utf8.ts")}\n`,
          "own.mjs": `export const y = 2;\n${inlineMapComment("../src/scan/instances.ts")}\n`,
          "dependency.mjs": `export const z = 3;\n${inlineMapComment("../node_modules/effect/dist/Effect.js")}\n`,
        });
        const remap = inventoryRemap(yield* Effect.promise(() => loadSourceMapRemap(dir)));
        expect(remap(`${dir}/shared.mjs`, 1, 0)?.filePath).toBe("packages/scanner/src/utf8.ts");
        expect(remap(`${dir}/dependency.mjs`, 1, 0)?.filePath).toBe(
          "node_modules/effect/dist/Effect.js",
        );
        expect(remap(`${dir}/own.mjs`, 1, 0)).toBeNull();
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("the source paths of the runner bundle map", () => {
  const repository = fileURLToPath(new URL("../../..", import.meta.url));
  const transform = coverageContainerSettings({
    FALLOW_INGEST_KEY: TEST_SERVER_INGEST_KEY,
    FALLOW_COMMIT_SHA: SHA,
  }).build?.output?.sourcemapPathTransform;

  it("writes a source of a map in the default output folder of the runner as a repository path", () => {
    expect(
      transform?.("../src/scan/instances.ts", `${repository}apps/scan-runner/dist/index.mjs.map`),
    ).toBe("apps/scan-runner/src/scan/instances.ts");
  });

  it("writes a source of a map in the build folder of Alchemy as a repository path", () => {
    expect(
      transform?.(
        "../../../packages/scanner/src/utf8.ts",
        `${repository}.alchemy/tmp/prd-scan-runner-container/index.mjs.map`,
      ),
    ).toBe("packages/scanner/src/utf8.ts");
  });

  it("keeps the default path of a source outside the repository", () => {
    expect(transform?.("../src/a.ts", "/outside/dist/index.mjs.map")).toBe("../src/a.ts");
  });
});

describe("coverageContainerSettings", () => {
  it("adds no environment and no plugin without a key", () => {
    const settings = coverageContainerSettings({ FALLOW_COMMIT_SHA: SHA });
    expect(settings.env).toBeUndefined();
    expect(settings.build).toBeUndefined();
    // The instrumenter stays out of the bundle and out of the image.
    expect(settings.external).toEqual(["oxc-coverage-instrument"]);
    expect(settings.autoInstallExternals).toBe(false);
  });

  it("adds the ingest key, the SHA and the plugin with a key, and never the full key", () => {
    const settings = coverageContainerSettings({
      FALLOW_INGEST_KEY: TEST_INGEST_KEY,
      FALLOW_COMMIT_SHA: SHA,
      FALLOW_API_KEY: "fallow_live_k1_full",
    });
    expect(settings.env).toEqual({ FALLOW_INGEST_KEY: TEST_INGEST_KEY, FALLOW_COMMIT_SHA: SHA });
    expect(Arr.map(settings.build?.input.plugins ?? [], (plugin) => plugin.name)).toEqual([
      "fallow-coverage",
    ]);
    expect(settings.build?.output).toBeUndefined();
    expect(
      coverageContainerSettings(
        {
          FALLOW_INGEST_KEY: TEST_SERVER_INGEST_KEY,
          FALLOW_COMMIT_SHA: SHA,
        },
        "scan-runner",
      ).build?.output,
    ).toEqual({
      sourcemap: "inline",
      sourcemapExcludeSources: true,
      sourcemapPathTransform: expect.any(Function),
    });
    expect(
      coverageContainerSettings(
        {
          FALLOW_INGEST_KEY: TEST_SERVER_INGEST_KEY,
          FALLOW_COMMIT_SHA: SHA,
        },
        "outbound-runner",
      ).build?.output,
    ).toBeUndefined();
    expect(
      coverageContainerSettings({
        FALLOW_INGEST_KEY: "fallow_pub_k1_x",
        FALLOW_COMMIT_SHA: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        FALLOW_PROJECT_ID: "fork/repo",
      }).env,
    ).toEqual({
      FALLOW_INGEST_KEY: "fallow_pub_k1_x",
      FALLOW_COMMIT_SHA: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      FALLOW_PROJECT_ID: "fork/repo",
    });
    expect(
      coverageContainerSettings({
        FALLOW_INGEST_KEY: TEST_INGEST_KEY,
        FALLOW_COMMIT_SHA: SHA,
        FALLOW_API_URL: ENDPOINT,
      }).env,
    ).toEqual({
      FALLOW_INGEST_KEY: TEST_INGEST_KEY,
      FALLOW_COMMIT_SHA: SHA,
      FALLOW_API_URL: ENDPOINT,
    });
  });
});

const onSettings = coverageSettings({
  FALLOW_INGEST_KEY: TEST_INGEST_KEY,
  FALLOW_COMMIT_SHA: SHA,
  FALLOW_API_URL: ENDPOINT,
});

const serverSettings = coverageSettings({
  FALLOW_INGEST_KEY: TEST_SERVER_INGEST_KEY,
  FALLOW_COMMIT_SHA: SHA,
  FALLOW_API_URL: ENDPOINT,
});

const fakeInspector = (
  profile: V8CpuProfile,
  onMethod?: (method: string) => void,
): { readonly api: InspectorApi; readonly methods: Array<string> } => {
  const methods: Array<string> = [];
  const api: InspectorApi = {
    url: () => undefined,
    createSession: () => ({
      connect: () => {
        methods.push("connect");
      },
      disconnect: () => {
        methods.push("disconnect");
      },
      post: (method, _params, callback) => {
        methods.push(method);
        onMethod?.(method);
        callback(null, method === "Profiler.stop" ? { profile } : undefined);
      },
    }),
  };
  return { api, methods };
};

describe("runnerCoverage", () => {
  it.live("has no beacon and sends nothing without a key, also when the bundle has counters", () =>
    Effect.gen(function* () {
      const sent = recordFetch();
      const counted = yield* loadCountedModule;
      counted();
      expect(coverageBeacon(coverageSettings({}), "scan-runner")).toBeNull();
      expect(
        coverageBeacon(
          coverageSettings({ FALLOW_INGEST_KEY: "fallow_live_k1_full", FALLOW_COMMIT_SHA: SHA }),
          "scan-runner",
        ),
      ).toBeNull();
      const coverage = runnerCoverage(coverageSettings({}), "scan-runner");
      yield* coverage.start;
      counted();
      yield* coverage.flush;
      yield* Effect.sleep("50 millis");
      expect(sent).toEqual([]);
    }),
  );

  it.live("sends to the default ingest endpoint when the deploy sets none", () =>
    Effect.gen(function* () {
      const sent = recordFetch();
      const counted = yield* loadCountedModule;
      const coverage = runnerCoverage(
        coverageSettings({ FALLOW_INGEST_KEY: TEST_INGEST_KEY, FALLOW_COMMIT_SHA: SHA }),
        "tool-runner",
      );
      yield* coverage.start;
      counted();
      yield* coverage.flush;
      expect(Arr.map(sent, (request) => request.url)).toEqual([
        "https://api.fallow.cloud/v1/ingest",
      ]);
    }),
  );

  it.live("sends the function counts at a flush, with the SHA and no page data", () =>
    Effect.gen(function* () {
      const sent = recordFetch();
      const counted = yield* loadCountedModule;
      const coverage = runnerCoverage(onSettings, "scan-runner");
      // A flush before the start sends nothing: the runner starts the beacon at `ready`.
      yield* coverage.flush;
      expect(sent).toEqual([]);
      yield* coverage.start;
      counted();
      counted();
      yield* coverage.flush;
      expect(Arr.map(sent, (request) => request.url)).toEqual([`${ENDPOINT}/v1/ingest`]);
      const body = sent[0]?.body ?? "";
      // A shared file can hold code that runs only in a Worker, so a function there that did not
      // run is untracked, not never called.
      expect(yield* observed(sent)).toEqual([
        "packages/sample/src/counted.ts:counted:called:2",
        "packages/sample/src/counted.ts:unused:untracked:0",
      ]);
      expect(body).toContain(SHA);
      expect(body).toContain(FALLOW_PROJECT_ID);
      expect(body).toContain('"runtimeSurface":"scan-runner"');
      expect(body).toContain('"coverageOrigin":"production"');
      expect(body).toContain("packages/sample/src/counted.ts");
      expect(body).not.toContain(TEST_INGEST_KEY);
      expect(body).not.toContain("/repo/");
      expect(body).not.toMatch(/https?:\/\//);
    }),
  );

  it.live("reports a runner function that did not run as never called", () =>
    Effect.gen(function* () {
      const sent = recordFetch();
      const counted = yield* loadModuleAt("apps/scan-runner/src/sample.ts");
      const coverage = runnerCoverage(onSettings, "scan-runner");
      yield* coverage.start;
      counted();
      yield* coverage.flush;
      expect(yield* observed(sent)).toEqual([
        "apps/scan-runner/src/sample.ts:counted:called:1",
        "apps/scan-runner/src/sample.ts:unused:never_called:0",
      ]);
    }),
  );

  it.live("sends the calls of the outbound runner without a flush, after the start", () =>
    Effect.gen(function* () {
      const sent = recordFetch();
      const counted = yield* loadCountedModule;
      const coverage = runnerCoverage(onSettings, "outbound-runner", { flushIntervalMs: 300 });
      yield* Effect.ensuring(
        Effect.gen(function* () {
          yield* coverage.start;
          // A call after the start: only a timed snapshot can see it, because the outbound runner
          // never flushes.
          yield* Effect.sleep("100 millis");
          counted();
          yield* Effect.sleep("1200 millis");
          expect(yield* observed(sent)).toContain(
            "packages/sample/src/counted.ts:counted:called:1",
          );
        }),
        coverage.stop,
      );
    }),
  );

  it.live("captures and remaps a manual CPU profile window for server-ingest keys", () =>
    Effect.gen(function* () {
      const sent = recordFetch();
      // A map source is relative to the directory where the deploy runs the bundler.
      const dir = yield* bundleDir({
        "index.mjs": `export const decodeUtf8 = () => 1;\n${inlineMapComment("../packages/scanner/src/utf8.ts")}\n`,
      });
      const bundlePath = `${dir}/index.mjs`;
      const profile: V8CpuProfile = {
        nodes: [
          {
            id: 1,
            callFrame: {
              functionName: "(root)",
              url: "",
              lineNumber: -1,
              columnNumber: -1,
            },
            children: [2],
          },
          {
            id: 2,
            callFrame: {
              functionName: "decodeUtf8",
              url: `file://${bundlePath}`,
              lineNumber: 0,
              columnNumber: 0,
            },
            hitCount: 5,
          },
        ],
        samples: [2, 2, 2, 2, 2],
        startTime: 0,
        endTime: 5000,
      };
      const inspector = fakeInspector(profile);
      const coverage = runnerCoverage(serverSettings, "scan-runner", {
        inspectorApi: inspector.api,
        sourceMapDir: dir,
      });
      yield* Effect.ensuring(
        Effect.gen(function* () {
          yield* coverage.start;
          yield* coverage.beginWindow;
          yield* coverage.flush;
        }),
        coverage.stop,
      );
      expect(inspector.methods).toContain("Profiler.start");
      expect(inspector.methods).toContain("Profiler.stop");
      const cpuRequests = Arr.filter(sent, (request) => Str.includes('"cpuProfile"')(request.body));
      expect(cpuRequests.length).toBe(1);
      const body = cpuRequests[0]?.body ?? "";
      expect(cpuRequests[0]?.url).toBe(`${ENDPOINT}/v1/ingest`);
      expect(body).toContain('"filePath":"packages/scanner/src/utf8.ts"');
      expect(body).toContain('"functionName":"decodeUtf8"');
      expect(body).toContain('"lineNumber":10');
      expect(body).toContain('"runtimeSurface":"scan-runner"');
      expect(body).not.toContain(TEST_SERVER_INGEST_KEY);
      expect(body).not.toContain(dir);
      expect(body).not.toContain(bundlePath);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("keeps a manual CPU profile window open past 60 s and closes it at 200 s", () =>
    Effect.gen(function* () {
      vi.useFakeTimers();
      recordFetch();
      const inspector = fakeInspector({ nodes: [], startTime: 0, endTime: 0 });
      const coverage = runnerCoverage(serverSettings, "scan-runner", {
        inspectorApi: inspector.api,
      });
      yield* Effect.ensuring(
        Effect.gen(function* () {
          yield* coverage.start;
          yield* coverage.beginWindow;
          expect(inspector.methods).toContain("Profiler.start");
          expect(inspector.methods).not.toContain("Profiler.stop");
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(180_000));
          expect(inspector.methods).not.toContain("Profiler.stop");
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(20_000));
          expect(inspector.methods).toContain("Profiler.stop");
        }),
        coverage.stop,
      );
    }),
  );

  it.live("does not start the CPU profiler on outbound-runner even with a server-ingest key", () =>
    Effect.gen(function* () {
      recordFetch();
      const inspector = fakeInspector({ nodes: [], startTime: 0, endTime: 0 });
      const coverage = runnerCoverage(serverSettings, "outbound-runner", {
        flushIntervalMs: 60_000,
        inspectorApi: inspector.api,
      });
      yield* Effect.ensuring(
        Effect.gen(function* () {
          yield* coverage.start;
          yield* coverage.beginWindow;
          yield* coverage.flush;
        }),
        coverage.stop,
      );
      expect(inspector.methods).toEqual([]);
    }),
  );

  it.live("stops waiting for Fallow Cloud after the time limit", () =>
    Effect.gen(function* () {
      vi.stubGlobal("fetch", hangingFetch);
      const counted = yield* loadCountedModule;
      const coverage = runnerCoverage(onSettings, "tool-runner");
      yield* coverage.start;
      counted();
      const [elapsed] = yield* Effect.timed(coverage.flush);
      expect(Duration.toMillis(elapsed)).toBeLessThan(3_000);
    }),
  );
});
