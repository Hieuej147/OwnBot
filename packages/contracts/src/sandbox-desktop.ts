import { z } from "zod";
import desktopApps from "./desktop-apps.json" with { type: "json" };
import { SANDBOX_WORKSPACE, SandboxAuthoritySchema, SandboxPathSchema } from "./sandbox.ts";

export const DESKTOP_ROUTES = ["browser", "observe", "actions"] as const;
export const DESKTOP_BODY_LIMIT = 32 * 1024;
export const DESKTOP_RESPONSE_LIMIT = 64 * 1024;
export const DESKTOP_TIMEOUT_MS = 20_000;
/** The most a first desktop operation can wait for the supervisor to start the desktop. */
export const DESKTOP_START_TIMEOUT_MS = 45_000;
export const TAKEOVER_TIMEOUT_MS = 120_000;

export const DesktopNavigateSchema = z.object({ url: z.string().max(2048).url().refine((value) => {
  const url = new URL(value);
  return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.port;
}).describe("Full HTTP or HTTPS page URL without credentials or a custom port.") }).strict();
export const DesktopSnapshotSchema = z.object({
  query: z.string().max(200).optional().describe("Text to look for in the current page. Omit for a general snapshot."),
}).strict();
const ref = z.string().regex(/^e[1-9][0-9]{0,15}$/).describe("Element reference from the latest browser snapshot, such as e1.");
const text = z.string().max(2000).refine((value) => !value.includes("\0"));
export const DESKTOP_MAX_UPLOAD_FILES = 4;
export const DESKTOP_MAX_DOWNLOADS = 4;
export const workspaceUploadPath = (path: string) => path.startsWith(`${SANDBOX_WORKSPACE}/`)
  ? path.slice(SANDBOX_WORKSPACE.length + 1) : path;
const uploadPath = z.string().refine((path) => SandboxPathSchema.safeParse(workspaceUploadPath(path)).success)
  .describe("File path relative to /workspace, or an absolute path within /workspace.");
const browserActions = [
  z.object({ kind: z.literal("click"), ref }).strict(),
  z.object({ kind: z.literal("fill"), ref, text: text.describe("Text to enter in the referenced field.") }).strict(),
  z.object({ kind: z.literal("type"), ref, text: text.describe("Text to insert at the caret using browser keyboard input.") }).strict(),
  z.object({ kind: z.literal("upload"), ref, paths: z.array(uploadPath).min(1).max(DESKTOP_MAX_UPLOAD_FILES) }).strict(),
] as const;
export const WebsiteLoginNameSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
export const WebsiteLoginFieldLabelSchema = z.string().trim().min(1).max(64);
export const WebsiteLoginValueSchema = z.string().min(1).max(1024).refine((value) => !/[\u0000\r\n]/.test(value));
export const WebsiteLoginOriginSchema = z.string().max(2048).url().refine((value) => {
  const url = new URL(value);
  return url.protocol === "https:" && (value === url.origin || value === `${url.origin}/`);
}).transform((value) => new URL(value).origin);
const fillSecret = z.object({
  kind: z.literal("fill_secret"), ref,
  secret: WebsiteLoginNameSchema.describe("Name of the saved website login."),
  field: WebsiteLoginFieldLabelSchema.describe("Label of the saved field to fill."),
}).strict();
export const DesktopBrowserActSchema = z.object({
  actions: z.array(z.discriminatedUnion("kind", [...browserActions, fillSecret])).min(1).max(8)
    .describe("Browser actions to perform in order, using references from the current page snapshot."),
}).strict();
export const DesktopFillOnlySchema = z.object({ actions: z.array(fillSecret).min(1).max(8) }).strict();
const protectedFill = z.object({
  kind: z.literal("fill_secret"), ref,
  sealed: z.string().regex(/^[a-zA-Z0-9_-]+$/).max(24 * 1024),
}).strict();
export const WebsiteLoginFillSchema = z.object({ origin: WebsiteLoginOriginSchema, hidden: z.boolean(), value: WebsiteLoginValueSchema }).strict();

type DesktopApp = keyof typeof desktopApps;
const desktopApp = z.enum(Object.keys(desktopApps) as [DesktopApp, ...DesktopApp[]]);
const openApp = z.object({ kind: z.literal("open_app"), app: desktopApp, path: uploadPath.optional() }).strict();

export function desktopDocumentPath(action: z.infer<typeof openApp>) {
  return action.path === undefined ? undefined : workspaceUploadPath(action.path);
}

const point = {
  x: z.number().int().min(0).max(1279).describe("Horizontal pixel position from the left of the screenshot."),
  y: z.number().int().min(0).max(799).describe("Vertical pixel position from the top of the screenshot."),
};
const desktopActions = z.object({ actions: z.array(z.discriminatedUnion("kind", [
  openApp,
  z.object({ kind: z.literal("pointer"), ...point, button: z.enum(["left", "right"]).optional(), type: z.enum(["move", "down", "up", "click"]) }).strict(),
  z.object({ kind: z.literal("key"), key: z.string().regex(/^(?:[a-zA-Z0-9]|F(?:[1-9]|1[0-2])|Return|Tab|Escape|space|BackSpace|Delete|Home|End|Page_Up|Page_Down|Left|Right|Up|Down)$/), modifiers: z.array(z.enum(["Control", "Shift", "Alt", "Super"])).max(4).optional() }).strict(),
  z.object({ kind: z.literal("type"), text }).strict(),
  z.object({ kind: z.literal("scroll"), ...point, direction: z.enum(["up", "down", "left", "right"]), amount: z.number().int().min(1).max(10).optional() }).strict(),
])).min(1).max(8).describe("Desktop actions to perform in order. Use the current screenshot to choose coordinates.") }).strict();
const pathsForDocumentApps = ({ actions }: z.infer<typeof desktopActions>) =>
  actions.every((action) => action.kind !== "open_app" || action.path === undefined || desktopApps[action.app].acceptsDocument);
const documentAppPathError = { path: ["actions"], message: "Only document apps accept a workspace path." };
export const DesktopActSchema = desktopActions.refine(pathsForDocumentApps, documentAppPathError);
export const DesktopEmptySchema = z.object({}).strict();

export const DesktopOperationSchema = z.discriminatedUnion("command", [
  DesktopNavigateSchema.extend({ command: z.literal("navigate") }),
  DesktopSnapshotSchema.extend({ command: z.literal("snapshot") }),
  z.object({ command: z.literal("act"), actions: z.array(z.discriminatedUnion("kind", [...browserActions, protectedFill])).min(1).max(8) }).strict(),
  desktopActions.extend({ command: z.literal("actions") }),
  DesktopEmptySchema.extend({ command: z.literal("observe"), save: z.literal(true).optional() }),
  DesktopEmptySchema.extend({ command: z.literal("takeover") }),
]).refine((operation) => operation.command !== "actions" || pathsForDocumentApps(operation), documentAppPathError);
export type DesktopOperation = z.infer<typeof DesktopOperationSchema>;
export type WebsiteLoginFill = z.infer<typeof WebsiteLoginFillSchema>;
type BrowserOperation = Extract<DesktopOperation, { command: "act" }>;
export type DesktopDispatch = Exclude<DesktopOperation, BrowserOperation> | {
  command: "act";
  actions: (Exclude<BrowserOperation["actions"][number], { kind: "fill_secret" }> | {
    kind: "fill_secret";
    ref: string;
    fill: WebsiteLoginFill;
  })[];
};
export const desktopRoute = (operation: DesktopOperation): (typeof DESKTOP_ROUTES)[number] => {
  if (operation.command === "observe" || operation.command === "actions") return operation.command;
  return "browser";
};

export const DesktopEnvelopeSchema = z.object({
  authority: SandboxAuthoritySchema,
  operation: DesktopOperationSchema,
  fileMaxBytes: z.number().int().positive().safe().optional(),
  signature: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();
export type DesktopEnvelope = z.infer<typeof DesktopEnvelopeSchema>;

export const DESKTOP_PAGE_MAX_CONTROLS = 80;
const pageLocation = { url: z.string().max(2048), title: z.string().max(200) };
const pageSnapshot = {
  tree: z.string().max(10_000),
  elements: z.array(z.object({
    ref, role: z.string().max(80), name: z.string().max(200), value: z.string().max(2000).optional(),
    frameOrigin: z.string().max(300).optional(),
  }).strict()).max(DESKTOP_PAGE_MAX_CONTROLS),
  loading: z.literal(true).optional(),
};
const pageSuccess = { ok: z.literal(true), ...pageLocation, note: z.string().max(4096).optional() };
const completed = z.number().int().min(0).max(8);
const fallback = z.literal("computer_act");
const message = z.string().max(1024);

export const DesktopDownloadSchema = z.union([
  z.object({ path: z.string().max(200), size: z.number().int().nonnegative() }).strict(),
  z.object({ error: z.enum(["interrupted", "too_large", "insufficient_space", "failed"]) }).strict(),
]);
const downloads = z.array(DesktopDownloadSchema).max(DESKTOP_MAX_DOWNLOADS).optional();
export type DesktopDownload = z.infer<typeof DesktopDownloadSchema>;

export const DesktopResultSchema = z.union([
  z.object({ ok: z.literal(true) }).strict(),
  z.object({ ok: z.literal(true), path: z.string().regex(/^screenshot-[0-9a-f-]{36}\.jpg$/) }).strict(),
  z.object({ takeover: z.enum(["done", "skipped", "expired"]) }).strict(),
  z.object({
    error: z.enum(["busy", "unavailable", "action_refused", "navigation_refused", "stale_ref"]),
    message: message.optional(),
    fallback: fallback.optional(),
    downloads,
  }).strict(),
  z.object({ ...pageSuccess, downloads }).strict(),
  z.object({ ...pageSuccess, ...pageSnapshot, downloads }).strict(),
  z.object({ ...pageSuccess, ...pageSnapshot, completed, downloads }).strict(),
  z.object({ ok: z.literal(false), completed, uncertain: z.literal(false), error: message, ...pageLocation, downloads }).strict(),
  z.object({ ok: z.literal(false), completed, uncertain: z.literal(true), error: message, fallback, downloads }).strict(),
  z.object({ image: z.string().max(DESKTOP_RESPONSE_LIMIT - 1024), mimeType: z.literal("image/jpeg"), width: z.literal(1280), height: z.literal(800) }).strict(),
]);
export type DesktopResult = z.infer<typeof DesktopResultSchema>;
