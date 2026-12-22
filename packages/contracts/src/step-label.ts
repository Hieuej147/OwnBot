import { ProviderToolQualifierSchema, RUN_AGENT_TOOL } from "./policy.ts";
import { USER_COMPUTER_FILE_TOOLS } from "./user-computer.ts";
import { PROVIDER_NAMES } from "./providers.ts";

/** Reserved display tool sent by the CLI runner and persisted with its tool results. */
export const PROVIDER_ACTIVITY_TOOL = "ownbot_provider_activity";

export const STEP_LABEL_TOOLS: ReadonlySet<string> = new Set([
  PROVIDER_ACTIVITY_TOOL, RUN_AGENT_TOOL, "run_command", "read_file", "list_files", "write_file", "fetch_url", "web_search",
  ...USER_COMPUTER_FILE_TOOLS,
  "ui_show", "ui_update", "ui_close", "html_render", "ask_user", "ask_ui", "task_continue",
]);

/**
 * Whether bot-written page text holds something that reads as a real credential: a known token
 * shape, URL credentials, or a secret-named key set to a literal of 8+ characters with no spaces.
 * Code such as `password = input.value` and prose such as `error = 'Password too short'` pass.
 */
export function holdsCredential(value: string): boolean {
  return redactKnownShapes(value) !== value
    || /[\w-]*(?:token|password|secret|api[_-]?key|authorization)["']?\s*[:=]\s*(?:"[^"\s]{8,}"|'[^'\s]{8,}')/i.test(value);
}

function redactKnownShapes(value: string): string {
  return value.replace(/\b(?:sk-(?:ant-|proj-)?|gh[opurs]_|github_pat_|xox[baprs]-|ya29\.|AIza)[A-Za-z0-9_-]{16,}\b/g, "[redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[redacted]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/g, "Bearer [redacted]")
    .replace(/(https?:\/\/)[^\s/"'@:]+:[^\s/"'@]+@/gi, "$1[redacted]@");
}

export function redactCliOutput(value: string): string {
  return value.replace(/\b(?:sk-(?:ant-|proj-)?|gh[opurs]_|github_pat_|xox[baprs]-|ya29\.|AIza)[A-Za-z0-9_-]{16,}\b/g, "[redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[redacted]")
    .replace(/\bBearer\s+[\w.~+/=-]+/gi, "Bearer [redacted]")
    .replace(/(https?:\/\/)[^\s/"'@]+@/gi, "$1[redacted]@")
    .replace(/((?:"|')?(?:[\w-]*(?:token|password|secret|api[_-]?key|authorization))(?:"|')?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'[^']*'|[^\s,;}'"&]+)/gi,
      (_match, key: string, value: string) => key + (value.startsWith('"') ? '"[redacted]"' : value.startsWith("'") ? "'[redacted]'" : "[redacted]"));
}

function field(input: unknown, key: string): unknown {
  return input && typeof input === "object" ? (input as Record<string, unknown>)[key] : undefined;
}

function firstText(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === "string" && value.trim() !== "");
}

function short(value: string): string {
  const cleaned = redactCliOutput(value).replace(/\s+/g, " ").trim();
  const points = Array.from(cleaned);
  return points.length > 48 ? points.slice(0, 47).join("") + "…" : cleaned;
}

function fileName(path: string): string {
  return short(path.split("/").at(-1) || path);
}

function visiting(value: string | undefined): string | undefined {
  if (!value) return;
  try {
    const url = new URL(value);
    if (url.protocol === "http:" || url.protocol === "https:") return `Visiting ${short(url.hostname)}…`;
  } catch { /* Invalid URL. */ }
}

function commandLabel(command: string): string | undefined {
  const line = redactCliOutput(command.trim()).replace(/^(?:\S*\/)?(?:ba|z|da)?sh\s+-l?c\s+/, "");
  const unwrapped = /^(['"])(.*)\1$/s.exec(line)?.[2] ?? line;
  const words = (unwrapped.match(/"[^"]*"|'[^']*'|[^\s;|&]+|[;|&]/g) ?? [])
    .map((word) => word.replace(/^['"]|['"]$/g, ""));
  const program = words.shift()?.split("/").at(-1);
  if (!program || !/^[\w.+-]+$/.test(program)) return;
  const separator = words.findIndex((word) => /^[;|&]$/.test(word));
  const args = words.slice(0, separator < 0 ? undefined : separator).filter((word) => !word.startsWith("-"));
  if (["find", "fd", "tree"].includes(program) || (program === "ls" && args.length)) return `Looking through the folder ${short(args[0] ?? ".")}…`;
  if (["cat", "head", "tail", "sed", "bat"].includes(program) && args.length) return `Reading the file ${fileName(args.at(-1)!)}…`;
  if (["rg", "grep"].includes(program) && args.length) return `Searching for "${short(args[0]!)}"…`;
  const visit = ["curl", "wget"].includes(program) ? args.map(visiting).find(Boolean) : undefined;
  return visit ?? `Running the ${short(program)} command…`;
}

/** The same display label for the live step and its card. */
export function stepLabel(tool: string, args: unknown): string {
  switch (tool) {
    case "my_computer_list_files": return "List files";
    case "my_computer_read_file": return "Read file";
    case "my_computer_write_file": return "Write file";
    case "my_computer_send_file": return "Copy file to OwnBot";
    case "my_computer_receive_file": return "Copy file to your computer";
  }
  if (tool === "task_continue") return "Schedule task continuation";
  if (tool === RUN_AGENT_TOOL) {
    const qualifier = ProviderToolQualifierSchema.safeParse(args).data;
    if (qualifier) {
      const providerName = qualifier.provider === "claude" ? "Claude" : PROVIDER_NAMES[qualifier.provider];
      return `${providerName} · ${redactCliOutput(qualifier.providerTool)}`;
    }
  }
  const details = field(args, "input") ?? args;
  const input = field(details, "rawInput") ?? details;
  const name = (firstText(field(args, "tool")) ?? tool).toLowerCase();
  const kind = firstText(field(details, "kind"))?.toLowerCase();
  const command = firstText(field(input, "command"), field(input, "cmd"), field(input, "CommandLine"));
  if (command) return commandLabel(command) ?? "Working…";
  const query = firstText(field(input, "query"), field(input, "pattern"), field(field(input, "action"), "query"));
  if (name === "websearch" || name === "web_search") return query ? `Searching the web for "${short(query)}"…` : "Searching the web…";
  const visit = visiting(firstText(field(input, "url")));
  if (visit) return visit;
  const path = firstText(field(input, "file_path"), field(input, "filePath"), field(input, "path"), field(details, "path"));
  if (path && (["read", "read_file"].includes(name) || kind === "read")) return `Reading the file ${fileName(path)}…`;
  if (path && (["write", "edit", "write_file"].includes(name) || kind === "edit")) return `Writing the file ${fileName(path)}…`;
  if (query && (["grep", "search", "list_files"].includes(name) || kind === "search")) return `Searching for "${short(query)}"…`;
  if (["ls", "find", "glob", "grep", "search", "list_files"].includes(name)) return `Looking through the folder ${short(path ?? ".")}…`;
  if (tool === RUN_AGENT_TOOL) {
    const title = firstText(field(args, "title"));
    return title ? short(title) : "Provider tool";
  }
  switch (name) {
    case "run_command": return "Run command";
    case "read_file": return "Read file";
    case "write_file": return "Write file";
    case "fetch_url": return "Fetch web page";
    case "ui_show": return "Show visual";
    case "ui_update": return "Update visual";
    case "ui_close": return "Close visual";
    case "html_render": return "Render page";
    case "ask_user": return "Ask a question";
    case "ask_ui": return "Ask for confirmation";
  }
  return "Working…";
}
