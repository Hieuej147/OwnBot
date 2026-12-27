import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

/**
 * Architecture boundaries for workspace dependencies and server layers:
 *  1. package direction, from import/export/dynamic-import specifiers and package.json manifests;
 *  2. server layering: routes/** stays transport-only (no db, executor, gateway, tools);
 *  3. no upward imports from services/executor/gateway/tools into routes, and no transport
 *     (hono, @hono/*, http/**) imports in those layers;
 *  4. every pnpm workspace directory with a package.json is registered in PACKAGE_DIRS;
 *  5. packages/adapters stays below the server and the database, and the server reaches it only
 *     through its package index.
 * The scanner is regex based and only understands static string specifiers. Test files are not
 * production code and are skipped.
 */

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const serverSrc = join(repoRoot, "apps", "server", "src");

const PACKAGE_DIRS: Record<string, string> = {
  server: "apps/server",
  worker: "apps/worker",
  "model-gateway": "apps/model-gateway",
  web: "apps/web",
  mobile: "apps/mobile",
  desktop: "apps/desktop",
  contracts: "packages/contracts",
  "client-core": "packages/client-core",
  core: "packages/core",
  "adapter-kit": "packages/adapter-kit",
  adapters: "packages/adapters",
  db: "packages/db",
  runner: "packages/runner",
  testkit: "packages/testkit",
  supervisor: "apps/supervisor",
  "agent-computer": "apps/agent-computer",
};

/** The workspace packages each package may depend on. */
const ALLOWED_DEPS: Record<string, readonly string[]> = {
  contracts: [],
  "client-core": ["contracts"],
  core: ["contracts"],
  "adapter-kit": ["contracts"],
  adapters: ["adapter-kit"],
  db: ["contracts"],
  server: ["core", "contracts", "db", "adapter-kit", "adapters", "runner"],
  worker: ["contracts", "db", "adapter-kit", "adapters", "runner"],
  "model-gateway": ["contracts", "db", "runner"],
  runner: ["core", "contracts", "db", "adapter-kit", "adapters"],
  web: ["contracts", "client-core"],
  mobile: ["contracts", "client-core"],
  // The desktop shell is Rust plus a small local UI; it uses no workspace package.
  desktop: [],
  // The desktop e2e fixture drives a real run worker through the worker computer gateway.
  testkit: ["core", "contracts", "db", "adapter-kit", "adapters", "runner", "server", "web", "client-core", "worker"],
  // Sandbox deployables depend only on shared wire contracts.
  supervisor: ["contracts"],
  "agent-computer": ["contracts"],
};

/**
 * Per routes/** file, the exact set of forbidden specifiers (@ownbot/db, executor/**, gateway/**,
 * tools/**) it imports today. The baseline may only shrink: remove a specifier (and the file, once
 * empty) in the same change that moves the route onto a service. Adding one, or swapping one for
 * another, fails the test.
 */
const CURRENT_ROUTE_DB_IMPORTS: Readonly<Record<string, readonly string[]>> = {
};

/**
 * Same shape and rules as CURRENT_ROUTE_DB_IMPORTS, for services/**, executor/**, gateway/** and
 * tools/** files that import hono, @hono/* or http/** (transport concerns). Empty today.
 */
const CURRENT_LOWER_LAYER_TRANSPORT_IMPORTS: Readonly<Record<string, readonly string[]>> = {};

function clientCoreViolations(file: SourceFile): string[] {
  return file.specifiers.filter((specifier) => {
    const pkg = ownbotPackage(specifier);
    if (specifier.startsWith("node:") || specifier === "react-dom" || specifier.startsWith("react-dom/")) return true;
    if (pkg && (["db", "runner", "server", "adapters"].includes(pkg) || PACKAGE_DIRS[pkg]?.startsWith("apps/"))) return true;
    return specifier.startsWith(".") && posix(relative(repoRoot, resolve(dirname(file.abs), specifier))).startsWith("apps/");
  });
}

const ROUTE_FORBIDDEN_DIRS = ["executor", "gateway", "tools"];
const LOWER_LAYER_DIRS = ["services", "executor", "gateway", "tools"];

interface SourceFile {
  /** Repo-relative, forward slashes. */
  path: string;
  abs: string;
  pkg: string;
  specifiers: string[];
}

const SPECIFIER_PATTERNS = [
  /\bfrom\s*["']([^"']+)["']/g, // import ... from / export ... from
  /\bimport\s*["']([^"']+)["']/g, // side-effect import
  /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g, // dynamic import
];

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

function specifiersOf(text: string): string[] {
  const code = stripComments(text);
  return SPECIFIER_PATTERNS.flatMap((pattern) => Array.from(code.matchAll(pattern), (match) => match[1] as string));
}

function productionFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((abs) => !abs.includes(`${sep}node_modules${sep}`) && !abs.includes(`${sep}dist${sep}`));
}

function posix(path: string): string {
  return path.split(sep).join("/");
}

const sources: SourceFile[] = Object.entries(PACKAGE_DIRS).flatMap(([pkg, dir]) =>
  (pkg === "mobile" ? ["app", "components", "lib"] : ["src"]).flatMap((folder) => productionFiles(join(repoRoot, dir, folder))).map((abs) => ({
    path: posix(relative(repoRoot, abs)),
    abs,
    pkg,
    specifiers: specifiersOf(readFileSync(abs, "utf8")),
  })),
);

test("run persistence modules have no internal import cycle", () => {
  const dbSrc = join(repoRoot, "packages/db/src");
  const byPath = new Map(sources.filter((file) => file.pkg === "db").map((file) => [file.abs, file]));
  const visited = new Set<string>();
  const path: string[] = [];
  function visit(file: string): void {
    const cycleAt = path.indexOf(file);
    if (cycleAt >= 0) {
      const cycle = [...path.slice(cycleAt), file].map((entry) => posix(relative(dbSrc, entry)));
      throw new Error(`Run persistence import cycle: ${cycle.join(" -> ")}`);
    }
    if (visited.has(file)) return;
    path.push(file);
    for (const specifier of byPath.get(file)?.specifiers ?? []) {
      if (specifier.startsWith(".")) visit(resolve(dirname(file), specifier));
      else if (specifier === "@ownbot/db") visit(join(dbSrc, "index.ts"));
    }
    path.pop();
    visited.add(file);
  }
  for (const name of ["runs", "run-batch", "run-leases", "begin-run", "run-fence"]) {
    const file = join(dbSrc, "repos", `${name}.ts`);
    expect(byPath.has(file)).toBe(true);
    visit(file);
  }
});

function ownbotPackage(specifier: string): string | null {
  const match = /^@ownbot\/([^/]+)/.exec(specifier);
  return match ? (match[1] as string) : null;
}

/** The workspace package a relative specifier lands in, or null when it stays outside every package. */
function packageOfPath(abs: string): string | null {
  const rel = posix(relative(repoRoot, abs));
  for (const [pkg, dir] of Object.entries(PACKAGE_DIRS)) {
    if (rel === dir || rel.startsWith(`${dir}/`)) return pkg;
  }
  return null;
}

/** Packages a file imports, by `@ownbot/*` specifier or by a relative path crossing a package boundary. */
function importedPackages(file: SourceFile): Set<string> {
  const found = new Set<string>();
  for (const specifier of file.specifiers) {
    const named = ownbotPackage(specifier);
    if (named) {
      found.add(named);
    } else if (specifier.startsWith(".")) {
      const target = packageOfPath(resolve(dirname(file.abs), specifier));
      if (target && target !== file.pkg) found.add(target);
    }
  }
  return found;
}

/** Path under apps/server/src that a relative specifier points at, or null when it is not relative. */
function serverTarget(file: SourceFile, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  return posix(relative(serverSrc, resolve(dirname(file.abs), specifier)));
}

function inDir(target: string, dir: string): boolean {
  return target === dir || target.startsWith(`${dir}/`);
}

/** The sorted, de-duplicated forbidden specifiers a routes/** file imports. */
function routeViolations(file: SourceFile): string[] {
  const found = file.specifiers.filter((specifier) => {
    if (ownbotPackage(specifier) === "db") return true;
    if (specifier === "@ownbot/runner" || ROUTE_FORBIDDEN_DIRS.some((dir) => specifier.startsWith(`@ownbot/runner/${dir}/`))) return true;
    if (specifier.startsWith(".")) {
      const absolute = resolve(dirname(file.abs), specifier);
      if (packageOfPath(absolute) === "runner") {
        const target = posix(relative(join(repoRoot, "packages/runner/src"), absolute));
        if (target === "index.ts" || ROUTE_FORBIDDEN_DIRS.some((dir) => inDir(target, dir))) return true;
      }
    }
    // A relative path into packages/db is the same dependency as @ownbot/db.
    if (specifier.startsWith(".") && packageOfPath(resolve(dirname(file.abs), specifier)) === "db") return true;
    const target = serverTarget(file, specifier);
    return target !== null && ROUTE_FORBIDDEN_DIRS.some((dir) => inDir(target, dir));
  });
  return Array.from(new Set(found)).sort();
}

/** The sorted, de-duplicated transport specifiers (hono, @hono/*, http/**) a lower-layer file imports. */
function transportViolations(file: SourceFile): string[] {
  const found = file.specifiers.filter((specifier) => {
    if (specifier === "hono" || specifier.startsWith("hono/") || specifier.startsWith("@hono/")) return true;
    const target = serverTarget(file, specifier);
    return target !== null && inDir(target, "http");
  });
  return Array.from(new Set(found)).sort();
}

function isLowerLayerFile(file: SourceFile): boolean {
  return file.pkg === "server" && LOWER_LAYER_DIRS.some((dir) => inDir(posix(relative(serverSrc, file.abs)), dir));
}

/** Directories matched by the `packages:` globs of pnpm-workspace.yaml that hold a package.json. */
function workspacePackageDirs(): string[] {
  const lines = readFileSync(join(repoRoot, "pnpm-workspace.yaml"), "utf8").split("\n");
  const start = lines.findIndex((line) => /^packages:\s*$/.test(line));
  if (start === -1) throw new Error("pnpm-workspace.yaml has no packages: list");
  const globs: string[] = [];
  for (const line of lines.slice(start + 1)) {
    const item = /^\s+-\s+["']?([^"'\s]+)["']?\s*$/.exec(line);
    if (!item) {
      if (/^\S/.test(line)) break;
      continue;
    }
    globs.push(item[1] as string);
  }
  return globs
    .flatMap((glob) => {
      const parent = /^([^*]+)\/\*$/.exec(glob)?.[1];
      if (!parent) throw new Error(`Unsupported workspace glob ${glob}: extend workspacePackageDirs`);
      return readdirSync(join(repoRoot, parent), { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name !== "node_modules")
        .map((entry) => `${parent}/${entry.name}`)
        .filter((dir) => existsSync(join(repoRoot, dir, "package.json")));
    })
    .sort();
}

/** Workspace package directories missing from PACKAGE_DIRS, or registered without an ALLOWED_DEPS entry. */
function unregisteredWorkspaceDirs(
  discovered: readonly string[],
  packageDirs: Readonly<Record<string, string>>,
  allowedDeps: Readonly<Record<string, readonly string[]>>,
): string[] {
  const byDir = new Map(Object.entries(packageDirs).map(([pkg, dir]) => [dir, pkg] as const));
  return discovered
    .flatMap((dir) => {
      const pkg = byDir.get(dir);
      if (pkg === undefined) return [`${dir} is a workspace package but is not in PACKAGE_DIRS`];
      return pkg in allowedDeps ? [] : [`${dir} (${pkg}) has no ALLOWED_DEPS entry`];
    })
    .sort();
}

/** Differences between the forbidden specifiers found per file and the baseline; empty when equal. */
function baselineDrift(
  actual: Readonly<Record<string, readonly string[]>>,
  baseline: Readonly<Record<string, readonly string[]>>,
): string[] {
  const drift: string[] = [];
  for (const path of new Set([...Object.keys(actual), ...Object.keys(baseline)])) {
    const now = new Set(actual[path] ?? []);
    const expected = new Set(baseline[path] ?? []);
    for (const specifier of now) {
      if (!expected.has(specifier)) drift.push(`${path} newly imports ${specifier}`);
    }
    for (const specifier of expected) {
      if (!now.has(specifier)) drift.push(`${path} no longer imports ${specifier}: remove it from the baseline`);
    }
  }
  return drift.sort();
}

describe("workspace package direction", () => {
  test("production sources only import packages their package may depend on", () => {
    const violations = sources.flatMap((file) =>
      Array.from(importedPackages(file))
        .filter((dep) => dep !== file.pkg && !(ALLOWED_DEPS[file.pkg] as readonly string[]).includes(dep))
        .map((dep) => `${file.path}: ${file.pkg} must not import ${dep}`),
    );
    expect(violations).toEqual([]);
  });

  test("package.json manifests only declare allowed @ownbot dependencies", () => {
    const violations = Object.entries(PACKAGE_DIRS).flatMap(([pkg, dir]) => {
      const manifest = JSON.parse(readFileSync(join(repoRoot, dir, "package.json"), "utf8")) as Record<
        string,
        Record<string, string> | undefined
      >;
      const declared = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"].flatMap(
        (field) => Object.keys(manifest[field] ?? {}),
      );
      return declared
        .map(ownbotPackage)
        .filter((dep): dep is string => dep !== null)
        .filter((dep) => !(ALLOWED_DEPS[pkg] as readonly string[]).includes(dep))
        .map((dep) => `${dir}/package.json: ${pkg} must not depend on @ownbot/${dep}`);
    });
    expect(violations).toEqual([]);
  });

  test("every workspace package.json directory is registered in PACKAGE_DIRS and ALLOWED_DEPS", () => {
    const discovered = workspacePackageDirs();
    expect(unregisteredWorkspaceDirs(discovered, PACKAGE_DIRS, ALLOWED_DEPS)).toEqual([]);
    expect(Object.values(PACKAGE_DIRS).filter((dir) => !discovered.includes(dir))).toEqual([]);
    // Directories without a package.json (apps/agent-langgraph is Python) are not workspace packages.
    expect(discovered).not.toContain("apps/agent-langgraph");
  });

  test("an unregistered workspace package is caught", () => {
    const discovered = [...workspacePackageDirs(), "packages/new-thing"];
    expect(unregisteredWorkspaceDirs(discovered, PACKAGE_DIRS, ALLOWED_DEPS)).toEqual([
      "packages/new-thing is a workspace package but is not in PACKAGE_DIRS",
    ]);
    const registered = { ...PACKAGE_DIRS, "new-thing": "packages/new-thing" };
    expect(unregisteredWorkspaceDirs(discovered, registered, ALLOWED_DEPS)).toEqual([
      "packages/new-thing (new-thing) has no ALLOWED_DEPS entry",
    ]);
  });

  test("the scan sees the edges and packages it is meant to police (it is not looking at nothing)", () => {
    const edges = new Set(sources.flatMap((file) => Array.from(importedPackages(file), (dep) => `${file.pkg}->${dep}`)));
    expect(edges).toContain("server->db");
    expect(edges).toContain("core->contracts");
    expect(edges).toContain("testkit->server");
    expect(edges).toContain("server->adapters");
    expect(edges).toContain("mobile->client-core");
    expect(edges).toContain("adapters->adapter-kit");
    expect(sources.some((file) => file.pkg === "web")).toBe(true);
  });
});

describe("packages/runner boundary", () => {
  test("shared execution code never imports the API or Hono transport", () => {
    const runner = sources.filter((file) => file.pkg === "runner");
    expect(runner.length).toBeGreaterThan(0);
    expect(runner.flatMap((file) => file.specifiers
      .filter((specifier) => specifier === "hono" || specifier.startsWith("hono/") || specifier.startsWith("@hono/") || ownbotPackage(specifier) === "server")
      .map((specifier) => `${file.path}: ${specifier}`))).toEqual([]);
    expect(runner.flatMap((file) => Array.from(importedPackages(file)).filter((pkg) => pkg === "server" || pkg === "web"))).toEqual([]);
  });
});

describe("packages/adapters boundary", () => {
  const adapterFiles = sources.filter((file) => file.pkg === "adapters");

  test("packages/adapters imports neither apps/server nor packages/db, in code or in its manifest", () => {
    const imports = adapterFiles.flatMap((file) =>
      Array.from(importedPackages(file))
        .filter((dep) => dep === "server" || dep === "db")
        .map((dep) => `${file.path} imports ${dep}`),
    );
    expect(imports).toEqual([]);
    const manifest = JSON.parse(readFileSync(join(repoRoot, "packages/adapters/package.json"), "utf8")) as Record<
      string,
      Record<string, string> | undefined
    >;
    const declared = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"].flatMap((field) =>
      Object.keys(manifest[field] ?? {}),
    );
    expect(declared.filter((dep) => dep === "@ownbot/server" || dep === "@ownbot/db")).toEqual([]);
    expect(adapterFiles.length).toBeGreaterThan(0);
  });

  test("the server imports packages/adapters only through the package index", () => {
    const deep = sources
      .filter((file) => file.pkg === "server")
      .flatMap((file) =>
        file.specifiers
          .filter(
            (specifier) =>
              specifier.startsWith("@ownbot/adapters/") ||
              (specifier.startsWith(".") && packageOfPath(resolve(dirname(file.abs), specifier)) === "adapters"),
          )
          .map((specifier) => `${file.path} imports ${specifier}`),
      );
    expect(deep).toEqual([]);
  });
});

describe("server layering", () => {
  test("the API entrypoint does not re-export the runner or its former execution modules", () => {
    const source = stripComments(readFileSync(join(serverSrc, "index.ts"), "utf8"));
    const exports = Array.from(source.matchAll(/export\s+(?:type\s+)?(?:\*|\{[^}]*\})\s+from\s*["']([^"']+)["']/g), (match) => match[1]!);
    const runtimeExports = exports.filter((specifier) => specifier.startsWith("@ownbot/runner") || /^\.\/(?:agui|executor|gateway|tools|logging)\//.test(specifier) || specifier === "./env.ts");
    expect(runtimeExports).toEqual([]);
  });

  test("routes cannot bypass execution boundaries through the shared runner package", () => {
    const imports = ["@ownbot/runner", "@ownbot/runner/executor/run-executor.ts", "@ownbot/runner/tools/governed.ts", "../../../../packages/runner/src/gateway/gateway.ts"];
    const file: SourceFile = { path: "apps/server/src/routes/x.ts", abs: join(serverSrc, "routes", "x.ts"), pkg: "server", specifiers: imports };
    expect(routeViolations(file)).toEqual([...imports].sort());
  });
  const routeFiles = sources.filter((file) => file.path.startsWith("apps/server/src/routes/"));

  const actualRouteImports = Object.fromEntries(
    routeFiles.map((file) => [file.path, routeViolations(file)] as const).filter(([, found]) => found.length > 0),
  );

  test("routes/** forbidden imports match CURRENT_ROUTE_DB_IMPORTS exactly (no new specifier, none left stale)", () => {
    expect(baselineDrift(actualRouteImports, CURRENT_ROUTE_DB_IMPORTS)).toEqual([]);
  });

  test("a new forbidden import in an already-listed route is caught", () => {
    const listed = "apps/server/src/routes/fixture.ts";
    const baseline = { [listed]: ["@ownbot/db"] };
    const withNewImport = { [listed]: ["@ownbot/db", "../executor/run-executor.ts"] };
    expect(baselineDrift(withNewImport, baseline)).toEqual([
      `${listed} newly imports ../executor/run-executor.ts`,
    ]);
  });

  test("routeViolations counts a relative path into packages/db as a DB import", () => {
    const abs = join(serverSrc, "routes", "x.ts");
    const file = (specifiers: string[]): SourceFile => ({ path: "apps/server/src/routes/x.ts", abs, pkg: "server", specifiers });
    expect(routeViolations(file(["../../../../packages/db/src/index.ts", "../../../../packages/core/src/index.ts", "./bot-preview.ts"]))).toEqual([
      "../../../../packages/db/src/index.ts",
    ]);
    const unlisted = { ...actualRouteImports, "apps/server/src/routes/x.ts": routeViolations(file(["../../../../packages/db/src/index.ts"])) };
    expect(baselineDrift(unlisted, CURRENT_ROUTE_DB_IMPORTS)).toEqual([
      "apps/server/src/routes/x.ts newly imports ../../../../packages/db/src/index.ts",
    ]);
  });

  test("swapping a listed import for another forbidden one is caught in both directions", () => {
    const listed = "apps/server/src/routes/fixture.ts";
    const baseline = { [listed]: ["@ownbot/db"] };
    const swapped = { [listed]: ["../gateway/gateway.ts"] };
    expect(baselineDrift(swapped, baseline)).toEqual([
      `${listed} newly imports ../gateway/gateway.ts`,
      `${listed} no longer imports @ownbot/db: remove it from the baseline`,
    ]);
  });

  const lowerLayerFiles = sources.filter(isLowerLayerFile);
  const actualTransportImports = Object.fromEntries(
    lowerLayerFiles.map((file) => [file.path, transportViolations(file)] as const).filter(([, found]) => found.length > 0),
  );

  test("services/**, executor/**, gateway/** and tools/** transport imports match the baseline exactly", () => {
    expect(baselineDrift(actualTransportImports, CURRENT_LOWER_LAYER_TRANSPORT_IMPORTS)).toEqual([]);
  });

  test("a hono or http/** import in a lower layer is caught", () => {
    const withHono = { ...actualTransportImports, "apps/server/src/executor/run-executor.ts": ["hono"] };
    const withHttp = { ...actualTransportImports, "apps/server/src/tools/governed.ts": ["../http/errors.ts"] };
    expect(baselineDrift(withHono, CURRENT_LOWER_LAYER_TRANSPORT_IMPORTS)).toEqual([
      "apps/server/src/executor/run-executor.ts newly imports hono",
    ]);
    expect(baselineDrift(withHttp, CURRENT_LOWER_LAYER_TRANSPORT_IMPORTS)).toEqual([
      "apps/server/src/tools/governed.ts newly imports ../http/errors.ts",
    ]);
  });

  test("transportViolations recognises hono, @hono/* and http/** specifiers", () => {
    const abs = join(serverSrc, "executor", "x.ts");
    const file = (specifiers: string[]): SourceFile => ({ path: "apps/server/src/executor/x.ts", abs, pkg: "server", specifiers });
    expect(
      transportViolations(file(["hono", "hono/cors", "@hono/node-server", "../http/errors.ts", "../logging/logger.ts", "honolulu"])),
    ).toEqual(["../http/errors.ts", "@hono/node-server", "hono", "hono/cors"]);
  });

  test("services/**, executor/**, gateway/** and tools/** never import routes/**", () => {
    const violations = lowerLayerFiles
      .flatMap((file) =>
        file.specifiers
          .filter((specifier) => {
            const target = serverTarget(file, specifier);
            return target !== null && inDir(target, "routes");
          })
          .map((specifier) => `${file.path} imports ${specifier}`),
      );
    expect(violations).toEqual([]);
  });

  test("the scan sees the route and lower-layer files (it is not looking at nothing)", () => {
    const paths = sources.map((file) => file.path);
    expect(paths).toContain("apps/server/src/routes/threads.ts");
    expect(paths).toContain("apps/server/src/services/run-requests.ts");
    expect(paths).toContain("packages/runner/src/gateway/gateway.ts");
    expect(paths.some((path) => path.startsWith("packages/runner/src/tools/"))).toBe(true);
    expect(routeFiles.length).toBeGreaterThanOrEqual(Object.keys(CURRENT_ROUTE_DB_IMPORTS).length);
  });
});


describe("client-core and web boundaries", () => {
  test("client-core production imports stay independent of server and platform APIs", () => {
    const files = sources.filter((file) => file.pkg === "client-core");
    expect(files.length).toBeGreaterThan(0);
    expect(files.flatMap((file) => clientCoreViolations(file).map((specifier) => `${file.path}: ${specifier}`))).toEqual([]);
    const manifest = JSON.parse(readFileSync(join(repoRoot, "packages/client-core/package.json"), "utf8")) as { dependencies: Record<string, string> };
    expect(Object.keys(manifest.dependencies).sort()).toEqual([
      "@ag-ui/client", "@assistant-ui/core", "@assistant-ui/react-ag-ui", "@ownbot/contracts", "react",
    ]);
    const config = JSON.parse(readFileSync(join(repoRoot, "packages/client-core/tsconfig.json"), "utf8")) as { extends: string; compilerOptions?: { lib?: string[] } };
    expect(config.extends).toBe("../../tsconfig.base.json");
    expect(config.compilerOptions?.lib).toBeUndefined();
  });

  test("the client-core scanner catches forbidden named and relative imports", () => {
    const abs = join(repoRoot, "packages/client-core/src/fixture.ts");
    const file = (specifiers: string[]): SourceFile => ({ path: "packages/client-core/src/fixture.ts", abs, pkg: "client-core", specifiers });
    const forbidden = ["node:fs", "react-dom/client", "@ownbot/db", "@ownbot/runner", "@ownbot/server", "@ownbot/adapters", "@ownbot/web", "../../../apps/web/src/api/client.ts"];
    expect(clientCoreViolations(file(forbidden))).toEqual(forbidden);
    expect(clientCoreViolations(file(["@ownbot/contracts", "@assistant-ui/core", "./resume-fold.ts"]))).toEqual([]);
  });

  test("web reaches client-core only through its public index", () => {
    const deep = sources.filter((file) => file.pkg === "web").flatMap((file) => file.specifiers.filter((specifier) =>
      specifier.startsWith("@ownbot/client-core/") ||
      (specifier.startsWith(".") && packageOfPath(resolve(dirname(file.abs), specifier)) === "client-core"),
    ).map((specifier) => `${file.path}: ${specifier}`));
    expect(deep).toEqual([]);
  });

  test("web network calls stay in api or the AG-UI runtime transport", () => {
    const direct = sources.filter((file) => file.pkg === "web" && !file.path.startsWith("apps/web/src/api/") && file.path !== "apps/web/src/runtime/history-adapter.ts")
      .filter((file) => /(?<![.\w])(?:globalThis\.)?fetch\s*\(/.test(stripComments(readFileSync(file.abs, "utf8")).replace(/\basync\s+fetch\s*\(/g, "method(")))
      .map((file) => file.path);
    expect(direct).toEqual([]);
  });
});
