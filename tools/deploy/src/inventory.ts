/**
 * The scope of the static inventory that `stack-deploy` uploads to Fallow Cloud
 * (docs/operations/fallow-cloud.md).
 *
 * The runner containers and the API Worker send runtime coverage. An inventory of the whole
 * repository makes Fallow Cloud count Website Worker functions, tests and tools as unused. So the
 * inventory holds only the files that `fallowCoveragePlugin` instruments in a runner or API Worker
 * bundle:
 *
 * 1. The entries are the modules of `apps/scan-runner/src/` and `apps/api/src/worker.ts` that
 *    `alchemy.run.ts` imports. Deploy-time-only modules (`apps/api/src/ReplayDocuments.ts`,
 *    `apps/api/src/config/workerCoverage.ts`) stay out of the inventory.
 * 2. The script follows each import, re-export, dynamic import and `require` call of those
 *    entries: relative paths and the `exports` of the workspace packages, with the conditions of
 *    the bundle (`import` for an import, `require` for a `require` call). A package from npm, a
 *    Node built-in, deploy-time-only Worker build helpers, and git-ignored generated modules
 *    (`packages/rendering/src/font-data.ts`, `packages/i18n/src/paraglide/`) end the walk.
 * 3. An `import type` or `export type` statement adds no code. With `verbatimModuleSyntax`,
 *    `import { type A } from "x"` still runs `x`, so the walk follows it. A re-export of types
 *    only (`export { type A } from "x"`) adds no code.
 * 4. The plugin filter (`instrumentsPath`) removes tests, stories, fixtures and other skipped
 *    files, as it does for the counters.
 *
 * The script limits `fallow coverage upload-inventory` with `--exclude-paths`. It gives each
 * tracked folder without an inventory file as one glob, and each other tracked file in a folder
 * with an inventory file as its own path. A Git submodule is a folder for Fallow, so it gives
 * `<path>/**`. Fallow 3.56.0 also supports `--include-paths` and applies path filters to
 * functions, caller edges, and routes.
 *
 * An import that the script cannot resolve stops the upload: an inventory with a gap would show
 * runner functions as untracked. The deploy continues (`main.ts`).
 */
import { instrumentsPath } from "@fallow-cli/beacon/coverage-plugin";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import type { Parse } from "./parser.ts";
import { DeployError } from "./plan.ts";

/** The stack module. Its runner entries and API Worker entry are the instrumented runtime roots. */
const STACK_MODULE = "alchemy.run.ts";
const RUNNER_SOURCE = "apps/scan-runner/src/";
const API_WORKER_ENTRY = "apps/api/src/worker.ts";
/** Git-ignored generated files and deploy-time-only modules eliminated by `__ALCHEMY_RUNTIME__`. */
const SKIPPED_MODULES = new Set([
  "packages/rendering/src/font-data.ts",
  "apps/api/src/config/workerCoverage.ts",
]);
const GENERATED_PREFIXES: ReadonlyArray<string> = ["packages/i18n/src/paraglide/"];
const WORKSPACE_MANIFEST = /^(?:apps|packages|lib|tools)\/[^/]+\/package\.json$/;
const WORKSPACE_SCOPE = "@isagentready/";

const isCoveredEntry = (path: string): boolean =>
  Str.startsWith(RUNNER_SOURCE)(path) || path === API_WORKER_ENTRY;

const isSkippedModule = (path: string): boolean =>
  SKIPPED_MODULES.has(path) ||
  Arr.some(GENERATED_PREFIXES, (prefix) => Str.startsWith(prefix)(path));

/** Reads one file of the repository at its root-relative path. */
type ReadFile = (path: string) => Effect.Effect<string, DeployError>;

/** A workspace package: its folder and the raw values of its `exports`, by subpath. */
interface Workspace {
  readonly folder: string;
  readonly exports: ReadonlyMap<string, unknown>;
}

/** How a module loads another module. The kind selects the `import` or `require` condition. */
type ImportKind = "import" | "require";

/** One module request of a module. */
interface Specifier {
  readonly request: string;
  readonly kind: ImportKind;
}

const fail = (message: string): DeployError => new DeployError({ message });

/** The folder part of a root-relative path, without the last `/`, or "" for a root file. */
const folderOf = (path: string): string =>
  Option.match(Str.lastIndexOf("/")(path), {
    onNone: () => "",
    onSome: (index) => Str.slice(0, index)(path),
  });

/** Joins a relative specifier to a folder and removes `.` and `..` parts, or null above the root. */
const joinPath = (folder: string, specifier: string): string | null => {
  const parts: Array<string> = folder === "" ? [] : Str.split("/")(folder);
  for (const part of Str.split("/")(specifier)) {
    if (part === "..") {
      if (parts.length === 0) {
        return null;
      }
      parts.pop();
    } else if (part !== "." && part !== "") {
      parts.push(part);
    }
  }
  return Arr.join(parts, "/");
};

/**
 * The conditions of a runner bundle: `NODE_CONDITION_NAMES` of the Alchemy bundle for a Node
 * container, plus `import` or `require` for the kind of the request.
 */
const CONDITIONS: Record<ImportKind, ReadonlySet<string>> = {
  import: new Set(["node", "module", "import", "default"]),
  require: new Set(["node", "module", "require", "default"]),
};

/**
 * The file target of one `exports` value. In a conditions object, the keys apply in the object
 * order, as in Node. A key that is an active condition but gives no target lets the next key
 * apply.
 */
const exportTarget = (value: unknown, conditions: ReadonlySet<string>): string | null => {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value !== "object" || value === null || Arr.isArray(value)) {
    return null;
  }
  for (const key of Reflect.ownKeys(value)) {
    const target =
      typeof key === "string" && conditions.has(key)
        ? exportTarget(Reflect.get(value, key), conditions)
        : null;
    if (target !== null) {
      return target;
    }
  }
  return null;
};

/** The fields of a `package.json` that the walk reads. */
const Manifest = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.optional(Schema.String),
    exports: Schema.optional(
      Schema.Union([Schema.String, Schema.Record(Schema.String, Schema.Unknown)]),
    ),
  }),
);

/** Whether `exports` maps subpaths (`.`, `./x`) and not conditions of the package root. */
const isSubpathMap = (exports: unknown): boolean =>
  typeof exports === "object" &&
  exports !== null &&
  Arr.some(Reflect.ownKeys(exports), (key) => typeof key === "string" && Str.startsWith(".")(key));

/** The workspace package of one `package.json`, or null when it has no name in the scope. */
const workspaceOf = (
  manifestPath: string,
  text: string,
): Effect.Effect<readonly [string, Workspace] | null, DeployError> =>
  Schema.decodeEffect(Manifest)(text).pipe(
    Effect.mapError(() => fail(`${manifestPath} is not a readable package.json.`)),
    Effect.map(({ name, exports }) => {
      if (name === undefined || !Str.startsWith(WORKSPACE_SCOPE)(name)) {
        return null;
      }
      const entries: ReadonlyArray<readonly [string, unknown]> =
        exports === undefined
          ? []
          : isSubpathMap(exports) && typeof exports !== "string"
            ? Record.toEntries(exports)
            : [[".", exports]];
      const workspace: Workspace = { folder: folderOf(manifestPath), exports: new Map(entries) };
      return [name, workspace] as const;
    }),
  );

/** The export target of `subpath` (`.` or `./x`), with one `*` pattern allowed per key. */
const matchExport = (
  exports: ReadonlyMap<string, unknown>,
  subpath: string,
  conditions: ReadonlySet<string>,
): string | null => {
  if (exports.has(subpath)) {
    return exportTarget(exports.get(subpath), conditions);
  }
  for (const [key, value] of exports) {
    const target = exportTarget(value, conditions);
    if (target === null) {
      continue;
    }
    const star = Str.indexOf("*")(key);
    if (Option.isNone(star)) {
      continue;
    }
    const prefix = Str.slice(0, star.value)(key);
    const suffix = Str.slice(star.value + 1)(key);
    if (
      subpath.length >= prefix.length + suffix.length &&
      Str.startsWith(prefix)(subpath) &&
      Str.endsWith(suffix)(subpath)
    ) {
      const part = Str.slice(prefix.length, subpath.length - suffix.length)(subpath);
      return Str.replaceAll("*", part)(target);
    }
  }
  return null;
};

/** The text of a string literal in source code, or null for another expression. */
const literalText = (source: string): string | null => {
  const match = /^(["'`])([^"'`$\\]*)\1$/.exec(Str.trim(source));
  return match === null ? null : (match[2] ?? null);
};

/** The parsed module information of oxc. */
type ModuleInfo = ReturnType<Parse>["module"];

/**
 * Whether a statement is `import type ...` or `export type ...`. TypeScript removes only these
 * statements. `import type from "x"` imports a default binding with the name `type`.
 */
const TYPE_STATEMENT = /^(?:import|export)\s+type\b(?!\s+from\b)(?!\s*,)/;

const COMMENT = /\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;

const isTypeStatement = (source: string, start: number, end: number): boolean =>
  TYPE_STATEMENT.test(Str.replace(COMMENT, " ")(Str.slice(start, end)(source)));

/** The requests of the import statements that TypeScript keeps. */
const valueImports = (source: string, module: ModuleInfo): ReadonlyArray<string> =>
  Arr.filterMap(module.staticImports, (statement) =>
    isTypeStatement(source, statement.start, statement.end)
      ? Result.failVoid
      : Result.succeed(statement.moduleRequest.value),
  );

/**
 * The requests of the re-exports that the bundle keeps: each entry that is not a type. A
 * statement that re-exports only types (`export type { A } from`, `export { type A } from`)
 * gives no request.
 */
const valueReExports = (source: string, module: ModuleInfo): ReadonlyArray<string> =>
  Arr.flatMap(module.staticExports, (statement) =>
    isTypeStatement(source, statement.start, statement.end)
      ? []
      : Arr.filterMap(statement.entries, (entry) =>
          entry.moduleRequest === null || entry.isType
            ? Result.failVoid
            : Result.succeed(entry.moduleRequest.value),
        ),
  );

/** One `require("x")` call: the expression of its first argument. */
type RequireCall = { readonly argument: unknown };

/** One field of a syntax tree node, or undefined for a value that is not an object. */
const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;

/** The `require` call of one node, or null for another node. */
const requireCall = (node: unknown): RequireCall | null => {
  const callee = field(node, "callee");
  const args = field(node, "arguments");
  return field(node, "type") === "CallExpression" &&
    field(callee, "type") === "Identifier" &&
    field(callee, "name") === "require" &&
    Arr.isArray(args)
    ? { argument: args[0] }
    : null;
};

/** The child values of one node of the syntax tree. */
const childrenOf = (node: unknown): ReadonlyArray<unknown> => {
  if (Arr.isArray(node)) {
    return node;
  }
  return typeof node === "object" && node !== null
    ? Arr.map(Reflect.ownKeys(node), (key) => Reflect.get(node, key))
    : [];
};

/** Collects the `require` calls below one node of the syntax tree. */
const collectRequires = (node: unknown, found: Array<RequireCall>): void => {
  const call = requireCall(node);
  if (call !== null) {
    found.push(call);
  }
  for (const child of childrenOf(node)) {
    collectRequires(child, found);
  }
};

/**
 * The requests of the `require` calls with a string literal. The bundle cannot load a module for
 * a call of another expression, for example a callback with the name `require`, so the walk
 * skips that call.
 */
const requireCalls = (program: unknown): ReadonlyArray<string> => {
  const found: Array<RequireCall> = [];
  collectRequires(program, found);
  return Arr.filterMap(found, ({ argument }) => {
    const value = field(argument, "type") === "Literal" ? field(argument, "value") : null;
    return typeof value === "string" ? Result.succeed(value) : Result.failVoid;
  });
};

/** The specifiers of the dynamic imports, or a failure for an import of another expression. */
const dynamicImports = (
  path: string,
  source: string,
  module: ModuleInfo,
): Effect.Effect<ReadonlyArray<string>, DeployError> =>
  Effect.forEach(module.dynamicImports, (expression) => {
    const text = literalText(
      Str.slice(expression.moduleRequest.start, expression.moduleRequest.end)(source),
    );
    return text === null
      ? Effect.fail(
          fail(
            "A module of the inventory scope has a dynamic import that the scope cannot follow.",
          ),
        )
      : Effect.succeed(text);
  });

/**
 * The requests of one module that can add code to a bundle: imports and re-exports that
 * TypeScript keeps, dynamic imports and `require` calls. A dynamic import of another expression
 * than a string literal fails: the bundle can load a module for it, and the walk cannot follow it.
 */
const moduleSpecifiers = (
  parse: Parse,
  path: string,
  source: string,
): Effect.Effect<ReadonlyArray<Specifier>, DeployError> => {
  if (Str.endsWith(".json")(path)) {
    return Effect.succeed([]);
  }
  const parsed = parse(path, source, { sourceType: "module" });
  if (parsed.errors.length > 0) {
    return Effect.fail(
      fail("A module of the inventory scope does not parse, so the inventory scope is unknown."),
    );
  }
  return Effect.map(dynamicImports(path, source, parsed.module), (dynamic) => {
    const imported = Arr.dedupe([
      ...valueImports(source, parsed.module),
      ...valueReExports(source, parsed.module),
      ...dynamic,
    ]);
    const required = Arr.dedupe(requireCalls(parsed.program));
    return [
      ...Arr.map(imported, (request): Specifier => ({ request, kind: "import" })),
      ...Arr.map(required, (request): Specifier => ({ request, kind: "require" })),
    ];
  });
};

const resolveWorkspaceTarget = (
  specifier: string,
  kind: ImportKind,
  workspaces: ReadonlyMap<string, Workspace>,
): string | null => {
  const parts = Str.split("/")(specifier);
  const workspace = workspaces.get(Arr.join(parts.slice(0, 2), "/"));
  if (workspace === undefined) {
    return null;
  }
  const subpath = parts.length > 2 ? `./${Arr.join(parts.slice(2), "/")}` : ".";
  const exported = matchExport(workspace.exports, subpath, CONDITIONS[kind]);
  return exported === null ? null : joinPath(workspace.folder, exported);
};

/**
 * The root-relative file of `specifier` in the module at `importer`, null for a package from
 * npm, a Node built-in or a git-ignored generated module, or a failure for a repository import
 * without a tracked file.
 */
const resolveSpecifier = (
  importer: string,
  { request: specifier, kind }: Specifier,
  workspaces: ReadonlyMap<string, Workspace>,
  tracked: ReadonlySet<string>,
): Effect.Effect<string | null, DeployError> => {
  const unresolved = fail(
    // The specifier and the path of the importer come from the imports of `alchemy.run.ts`, so the
    // message names neither (issue #198).
    "A module of the inventory scope imports a module without a tracked file.",
  );
  let target: string | null;
  if (Str.startsWith(".")(specifier)) {
    target = joinPath(folderOf(importer), specifier);
  } else if (Str.startsWith(WORKSPACE_SCOPE)(specifier)) {
    target = resolveWorkspaceTarget(specifier, kind, workspaces);
  } else {
    return Effect.succeed(null);
  }
  if (target === null) {
    return Effect.fail(unresolved);
  }
  if (isSkippedModule(target)) {
    return Effect.succeed(null);
  }
  return tracked.has(target) ? Effect.succeed(target) : Effect.fail(unresolved);
};

/** The workspace packages of the repository, by package name. */
const loadWorkspaces = (
  tracked: ReadonlyArray<string>,
  read: ReadFile,
): Effect.Effect<ReadonlyMap<string, Workspace>, DeployError> =>
  Effect.map(
    Effect.forEach(
      Arr.filter(tracked, (path) => WORKSPACE_MANIFEST.test(path)),
      (manifest) => Effect.flatMap(read(manifest), (text) => workspaceOf(manifest, text)),
    ),
    (entries) => new Map(Arr.filter(entries, (entry) => entry !== null)),
  );

/** Resolves each specifier of one module and keeps the repository files. */
const moduleImports = (
  parse: Parse,
  path: string,
  read: ReadFile,
  workspaces: ReadonlyMap<string, Workspace>,
  tracked: ReadonlySet<string>,
): Effect.Effect<ReadonlyArray<string>, DeployError> =>
  Effect.flatMap(read(path), (source) =>
    Effect.flatMap(moduleSpecifiers(parse, path, source), (specifiers) =>
      Effect.map(
        Effect.forEach(specifiers, (specifier) =>
          resolveSpecifier(path, specifier, workspaces, tracked),
        ),
        (targets) => Arr.filter(targets, (target) => target !== null),
      ),
    ),
  );

/**
 * The tracked files that the instrumented runner and API Worker bundles hold, from the covered
 * entries that `STACK_MODULE` imports. `tracked` holds the output of `git ls-files`.
 */
const coveredModules = (
  parse: Parse,
  tracked: ReadonlyArray<string>,
  read: ReadFile,
): Effect.Effect<ReadonlyArray<string>, DeployError> =>
  Effect.gen(function* () {
    const trackedSet = new Set(tracked);
    const workspaces = yield* loadWorkspaces(tracked, read);
    const entries = Arr.filter(
      yield* moduleImports(parse, STACK_MODULE, read, workspaces, trackedSet),
      isCoveredEntry,
    );
    if (entries.length === 0) {
      return yield* fail(
        `${STACK_MODULE} imports no covered module below ${RUNNER_SOURCE} or ${API_WORKER_ENTRY}.`,
      );
    }
    const seen = new Set<string>(entries);
    const queue = [...entries];
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      for (const target of yield* moduleImports(parse, next, read, workspaces, trackedSet)) {
        if (!seen.has(target)) {
          seen.add(target);
          queue.push(target);
        }
      }
    }
    return Arr.sort([...seen], Str.Order);
  });

/**
 * The characters with a meaning in a Fallow glob. `!` has a meaning only at the start of a class
 * or a pattern, and `[!]` opens a negated class, so `!` stays as it is.
 */
const GLOB_CHARACTERS = new Set(["*", "?", "[", "]", "{", "}", "\\"]);

/** A path as a glob that matches only that path: each glob character becomes a class. */
const literalGlob = (path: string): string =>
  Arr.join(
    Arr.map(Str.split("")(path), (char) => (GLOB_CHARACTERS.has(char) ? `[${char}]` : char)),
    "",
  );

/**
 * The `--exclude-paths` globs that leave only `kept` of the `tracked` files in the walk.
 *
 * - A folder without a kept file gives one glob `<folder>/**`, and its subfolders give none.
 * - In a folder with a kept file, each other file gives its own path, and each Git submodule
 *   of `submodules` gives `<path>/**`.
 */
export const excludeGlobs = (
  tracked: ReadonlyArray<string>,
  kept: ReadonlyArray<string>,
  submodules: ReadonlySet<string> = new Set(),
): ReadonlyArray<string> => {
  const keptSet = new Set(kept);
  const keptFolders = foldersOf(kept);
  const globs = new Set<string>();
  for (const path of tracked) {
    if (keptSet.has(path)) {
      continue;
    }
    const folder = firstFolderOutside(path, keptFolders) ?? (submodules.has(path) ? path : null);
    globs.add(folder === null ? literalGlob(path) : `${literalGlob(folder)}/**`);
  }
  return Arr.sort([...globs], Str.Order);
};

/** Each folder that holds one of `paths`, with the root "". */
const foldersOf = (paths: ReadonlyArray<string>): ReadonlySet<string> => {
  const folders = new Set<string>([""]);
  for (const path of paths) {
    for (let folder = folderOf(path); folder !== ""; folder = folderOf(folder)) {
      folders.add(folder);
    }
  }
  return folders;
};

/** The highest folder of `path` that is not in `folders`, or null when each folder is in it. */
const firstFolderOutside = (path: string, folders: ReadonlySet<string>): string | null => {
  const parts = Str.split("/")(path);
  for (let depth = 1; depth < parts.length; depth++) {
    const folder = Arr.join(parts.slice(0, depth), "/");
    if (!folders.has(folder)) {
      return folder;
    }
  }
  return null;
};

/** The inventory files and the globs that exclude every other tracked file. */
interface InventoryScope {
  readonly files: ReadonlyArray<string>;
  readonly excludes: ReadonlyArray<string>;
}

/** The tracked paths of `HEAD`, and the paths of them that are Git submodules. */
interface TrackedPaths {
  readonly files: ReadonlyArray<string>;
  readonly submodules: ReadonlySet<string>;
}

/** The submodule mode of `git ls-files --stage`. */
const SUBMODULE_MODE = "160000";

/** Reads the output of `git ls-files --stage -z`: `<mode> <object> <stage>\t<path>` per entry. */
export const trackedPaths = (output: string): TrackedPaths => {
  const files: Array<string> = [];
  const submodules = new Set<string>();
  for (const entry of Str.split("\0")(output)) {
    const tab = Str.indexOf("\t")(entry);
    if (Option.isNone(tab)) {
      continue;
    }
    const path = Str.slice(tab.value + 1)(entry);
    files.push(path);
    if (Str.startsWith(`${SUBMODULE_MODE} `)(entry)) {
      submodules.add(path);
    }
  }
  return { files: Arr.dedupe(files), submodules };
};

/**
 * The inventory scope of the runner and API Worker bundles for the tracked paths of `HEAD`.
 * `parse` comes from `loadParser` (`parser.ts`).
 */
export const inventoryScope = (
  tracked: TrackedPaths,
  read: ReadFile,
  parse: Parse,
): Effect.Effect<InventoryScope, DeployError> =>
  Effect.map(coveredModules(parse, tracked.files, read), (modules) => {
    const files = Arr.filter(modules, (path) => instrumentsPath(path, {}));
    return { files, excludes: excludeGlobs(tracked.files, files, tracked.submodules) };
  });
