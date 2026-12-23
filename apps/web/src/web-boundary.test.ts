import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const root = fileURLToPath(new URL("./", import.meta.url));
function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = `${directory}/${entry.name}`;
    return entry.isDirectory() ? sources(path) : /\.[tj]sx?$/.test(path) && !/\.test\.|test-dom\.ts|\.d\.ts/.test(path) ? [path] : [];
  });
}
const relativeTo = (path: string) => relative(root, path).split("\\").join("/");

test("web transport and URL interpretation stay at their boundaries", () => {
  const failures: string[] = [];
  for (const path of sources(root)) {
    const relative = relativeTo(path);
    if (relative.startsWith("api/")) continue;
    const source = readFileSync(path, "utf8");
    if (/\bfetch\s*\(/.test(source.replace(/async fetch\(threadId\)/g, "async adapterMethod(threadId)"))) failures.push(`${relative}: fetch`);
    // The desktop entry picks its bundled local screen from its own URL; it has no app routes.
    if (relative !== "app/routes.ts" && relative !== "desktop/main.tsx") {
      if (/window\.location/.test(source)) failures.push(`${relative}: window.location`);
      if (/new URLSearchParams|\buseSearchParams\b|\buseParams\b|\.searchParams\.(get|has|set|delete)/.test(source)) failures.push(`${relative}: URL parameters`);
      if (/["`\x27]\/api\//.test(source)) failures.push(`${relative}: API path`);
    }
  }
  expect(failures).toEqual([]);
});

// Folder import rules. Each violation is "<importer> -> <imported>", both relative to src.
function resolveImport(from: string, specifier: string): string | undefined {
  const base = resolve(dirname(from), specifier);
  const candidates = [base, base.replace(/\.js$/, ".ts"), base.replace(/\.js$/, ".tsx"), `${base}.ts`, `${base}.tsx`, `${base}/index.ts`];
  const found = candidates.find((candidate) => existsSync(candidate) && statSync(candidate).isFile());
  return found ? relativeTo(found) : undefined;
}
function relativeImports(path: string, source = readFileSync(path, "utf8")): string[] {
  const specifiers = [...source.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["'](\.\.?\/[^"']+)["']/g)].map((match) => match[1]!);
  return specifiers.flatMap((specifier) => resolveImport(path, specifier) ?? []);
}
const isDomainLib = (target: string) => /^lib\/[^/]+\//.test(target);
const isDomainComponent = (target: string) => target.startsWith("components/") && !/^components\/(ui|layout)\//.test(target);
function folderRuleViolations(importer: string, target: string): string[] {
  const rules: string[] = [];
  if (target.startsWith("api/") && !/^(api|lib|runtime|app)\//.test(importer)) rules.push("api is imported only from lib, runtime, app");
  if (importer.startsWith("components/ui/") && (isDomainComponent(target) || isDomainLib(target) || target.startsWith("api/")))
    rules.push("components/ui imports no domain code or api");
  if (importer.startsWith("components/") && (target.startsWith("pages/") || /^app\/router\.tsx?$/.test(target))) rules.push("components import no pages or router");
  if (importer.startsWith("pages/") && target.startsWith("api/")) rules.push("pages import no api");
  return rules;
}

// Existing violations at the 23a folder move. This list may only shrink.
const folderRuleBaseline = [
  "components/bots/avatar-studio.tsx -> api/bots.ts",
  "components/bots/bot-avatar.tsx -> api/bots.ts",
  "components/bots/bot-roster-menu.tsx -> api/bots.ts",
  "components/bots/connectors/apps-section.tsx -> api/connections.ts",
  "components/bots/connectors/connections-summary.tsx -> api/bots.ts",
  "components/bots/connectors/connections-summary.tsx -> api/connections.ts",
  "components/bots/connectors/connections-summary.tsx -> api/mcp-servers.ts",
  "components/bots/connectors/connectors-section.tsx -> api/bots.ts",
  "components/bots/connectors/connectors-section.tsx -> api/mcp-servers.ts",
  "components/bots/connectors/connectors-section.tsx -> api/secrets.ts",
  "components/bots/routines/notification-targets.tsx -> api/messaging.ts",
  "components/bots/routines/routine-form.tsx -> api/routines.ts",
  "components/bots/routines/routine-form.tsx -> api/threads.ts",
  "components/bots/routines/routines-section.tsx -> api/bots.ts",
  "components/bots/routines/routines-section.tsx -> api/routines.ts",
  "components/bots/routines/routines-section.tsx -> api/threads.ts",
  "components/bots/settings/sandbox-section.tsx -> api/sandbox-egress.ts",
  "components/chat/empty-chat.tsx -> api/bots.ts",
  "components/chat/thread-activity.tsx -> api/bots.ts",
  "components/chat/thread-activity.tsx -> api/notifications.ts",
  "components/chat/tool-card.tsx -> api/policy-rules.ts",
  "components/export/export-menu.tsx -> api/export.ts",
  "main.tsx -> api/client.ts",
  "main.tsx -> api/query-client.ts",
];

test("web imports follow the layer rules and existing exceptions can only shrink", () => {
  const violations = new Set<string>();
  for (const path of sources(root)) {
    const importer = relativeTo(path);
    for (const target of relativeImports(path)) if (folderRuleViolations(importer, target).length) violations.add(`${importer} -> ${target}`);
  }
  const found = [...violations].sort();
  expect(found.filter((violation) => !folderRuleBaseline.includes(violation))).toEqual([]);
  expect(folderRuleBaseline.filter((violation) => !violations.has(violation))).toEqual([]);
});

test("the folder rule checker flags violations of each import rule", () => {
  expect(folderRuleViolations("components/chat/chat.tsx", "api/bots.ts")).toEqual(["api is imported only from lib, runtime, app"]);
  expect(folderRuleViolations("components/ui/button.tsx", "lib/bots/roster.ts")).toEqual(["components/ui imports no domain code or api"]);
  expect(folderRuleViolations("components/ui/button.tsx", "components/chat/chat.tsx")).toEqual(["components/ui imports no domain code or api"]);
  expect(folderRuleViolations("components/ui/button.tsx", "lib/utils.ts")).toEqual([]);
  expect(folderRuleViolations("components/layout/app-shell.tsx", "pages/usage.tsx")).toEqual(["components import no pages or router"]);
  expect(folderRuleViolations("components/layout/app-shell.tsx", "app/router.tsx")).toEqual(["components import no pages or router"]);
  expect(folderRuleViolations("pages/usage.tsx", "api/usage.ts")).toEqual(["api is imported only from lib, runtime, app", "pages import no api"]);
  expect(folderRuleViolations("lib/bots/roster.ts", "api/bots.ts")).toEqual([]);
});

test("the web and desktop entries keep their runtime modules separate", () => {
  expect(readFileSync(resolve(root, "../index.html"), "utf8")).toContain('src="/src/main.tsx"');
  expect(readFileSync(resolve(root, "../desktop.html"), "utf8")).toContain('src="/src/desktop/main.tsx"');
  expect(readFileSync(resolve(root, "../vite.desktop.config.ts"), "utf8")).toMatch(/input:.*desktop\.html/);

  const failures: string[] = [];
  for (const path of sources(root)) {
    const importer = relativeTo(path);
    if (!importer.startsWith("desktop/")) {
      for (const target of relativeImports(path)) {
        if (target.startsWith("desktop/")) failures.push(`${importer} -> ${target}`);
      }
    }
  }
  const visited = new Set<string>();
  function visit(target: string) {
    if (visited.has(target)) return;
    visited.add(target);
    if (/^(?:api\/|pages\/|components\/chat\/|lib\/chat\/|app\/(?!auth-screen\.tsx$)|main\.tsx$)/.test(target)) {
      failures.push(`desktop entry -> ${target}`);
      return;
    }
    const path = resolve(root, target);
    const source = readFileSync(path, "utf8").replace(/^import type\b[^;]*;/gm, "");
    for (const imported of relativeImports(path, source)) {
      if (/\.tsx?$/.test(imported)) visit(imported);
    }
  }

  visit("desktop/main.tsx");
  expect(visited).toContain("app/auth-screen.tsx");
  expect(visited).toContain("desktop/bridge.ts");
  expect(failures).toEqual([]);
});
