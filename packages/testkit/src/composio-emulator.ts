import { type IncomingHttpHeaders, type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A loopback stand-in for the Composio API endpoints the connector uses, in
 * the wire shape of `@composio/client` 2.0.0-rc.19. Connect links and verifier redirects are not served:
 * a test reads the link and calls `verifierSession` for what the redirect would carry.
 */
export interface ComposioEmulatorTool {
  slug: string;
  toolkit: string;
  description?: string;
  tags?: string[];
  inputParameters?: Record<string, unknown>;
}

export interface ComposioEmulatorRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingHttpHeaders;
  body: Record<string, any> | null;
}

export interface ComposioEmulatorExecution {
  slug: string;
  userId: unknown;
  connectedAccountId: unknown;
  args: unknown;
}

export interface ComposioEmulator {
  url: string;
  origin: string;
  requests: ComposioEmulatorRequest[];
  executions: ComposioEmulatorExecution[];
  /** Account ids deleted through the API. */
  deleted: string[];
  /** Session URIs redeemed, in order, whatever came of it. */
  redeemed: string[];
  setTools(tools: ComposioEmulatorTool[]): void;
  /** The connect link it answers with; null: its own https one. */
  setLinkUrl(url: string | null): void;
  /** What the verifier redirect would carry for a connection this user started on this toolkit. */
  verifierSession(input: { userId: string; toolkit: string; answerToolkit?: string; hiddenFromUser?: boolean }): { sessionUri: string; accountId: string };
  /**
   * A person finishing at Composio with no verifier: the account exists at once. `createdAt` defaults to
   * now; `status` to ACTIVE.
   */
  finishConnect(input: { userId: string; toolkit: string; createdAt?: Date; status?: string }): string;
  /** The bodies of the connect-link requests, in order. */
  linkRequests: Array<Record<string, any> | null>;
  /** Answers requests whose path matches with this status, until cleared. */
  failPath(path: RegExp | null, status?: number, error?: { message?: string; code?: string | number; slug?: string }, toolkit?: string): void;
  /** From now on every request is answered with this redirect. */
  redirectAll(location: string | null): void;
  close(): Promise<void>;
}

interface PendingSession {
  userId: string;
  toolkit: string;
  answerToolkit: string;
  accountId: string;
  hiddenFromUser: boolean;
}

interface Account {
  id: string;
  userId: string;
  toolkit: string;
  createdAt: Date;
  status: string;
}

const DEFAULT_SCHEMA = { type: "object", properties: { q: { type: "string" } }, required: ["q"], additionalProperties: false };

const rawTool = (tool: ComposioEmulatorTool) => ({
  slug: tool.slug,
  name: tool.slug,
  description: tool.description ?? `Does ${tool.slug}`,
  input_parameters: tool.inputParameters ?? DEFAULT_SCHEMA,
  output_parameters: { type: "object", properties: {} },
  tags: tool.tags ?? [],
  toolkit: { slug: tool.toolkit, name: tool.toolkit, logo: "" },
  available_versions: ["20260101_00"],
  version: "20260101_00",
  no_auth: false,
  deprecated: { is_deprecated: false },
});

const rawAccount = (account: Account) => ({
  id: account.id,
  user_id: account.userId,
  status: account.status,
  status_reason: null,
  is_disabled: false,
  created_at: account.createdAt.toISOString(),
  updated_at: account.createdAt.toISOString(),
  test_request_endpoint: "",
  toolkit: { slug: account.toolkit },
  auth_config: { id: "ac_1", auth_scheme: "OAUTH2", is_composio_managed: true, is_disabled: false },
});

export async function startComposioEmulator(options: { tools?: ComposioEmulatorTool[]; onExecute?: (execution: ComposioEmulatorExecution) => unknown } = {}): Promise<ComposioEmulator> {
  let tools = options.tools ?? [];
  let nextId = 1;
  let failure: { path: RegExp; status: number; toolkit?: string | undefined; error: { message?: string; code?: string | number; slug?: string } } | null = null;
  let redirect: string | null = null;
  let linkUrl: string | null = null;
  const requests: ComposioEmulatorRequest[] = [];
  const executions: ComposioEmulatorExecution[] = [];
  const deleted: string[] = [];
  const redeemed: string[] = [];
  const pending = new Map<string, PendingSession>();
  const accounts = new Map<string, Account>();
  const linkRequests: Array<Record<string, any> | null> = [];
  /** A query list as the SDK may send it: repeated, with [], or comma-separated. */
  const listParam = (url: URL, name: string) =>
    url.searchParams.getAll(name).concat(url.searchParams.getAll(`${name}[]`)).flatMap((value) => value.split(",")).filter(Boolean);

  const server: Server = createServer((incoming, response) => {
    const chunks: Buffer[] = [];
    incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
    incoming.on("end", () => {
      const url = new URL(incoming.url ?? "/", "http://emulator");
      const text = Buffer.concat(chunks).toString("utf8");
      const body = text ? (JSON.parse(text) as Record<string, any>) : null;
      requests.push({ method: incoming.method ?? "", path: url.pathname, query: url.searchParams, headers: incoming.headers, body });
      const send = (status: number, payload: unknown) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(payload));
      };
      const notFound = () => send(404, { error: { message: "not found", code: 404, slug: "not_found", status: 404 } });
      if (redirect) {
        response.writeHead(307, { location: redirect });
        response.end();
        return;
      }
      if (failure?.path.test(url.pathname) && (!failure.toolkit || listParam(url, "toolkit_slug").includes(failure.toolkit))) return send(failure.status, { error: { message: "emulated failure", code: failure.status, slug: "failure", status: failure.status, ...failure.error } });
      const route = `${incoming.method} ${url.pathname.replace("/api/v3.1", "")}`;

      if (route === "POST /tool_router/session") {
        return send(201, {
          session_id: `trs_${nextId++}`,
          config: { user_id: body?.user_id, toolkits: { enable: [] }, manage_connections: { enable: false } },
          config_version: 1,
          mcp: { type: "http", url: `http://${incoming.headers.host}/mcp` },
          tool_router_tools: [],
        });
      }
      let match = /^POST \/tool_router\/session\/([^/]+)\/link$/.exec(route);
      if (match) {
        linkRequests.push(body);
        return send(201, {
          link_token: `lt_${nextId}`,
          redirect_url: linkUrl ?? `https://connect.composio.example/link/lt_${nextId}`,
          connected_account_id: `ca_pending_${nextId++}`,
        });
      }
      if (route === "POST /connected_accounts/complete_auth") {
        const uri = String(body?.session_uri);
        redeemed.push(uri);
        const session = pending.get(uri);
        pending.delete(uri);
        if (!session) return notFound();
        if (session.userId !== body?.user_id) return send(400, { error: { message: "Callback identity verification failed", code: 400, slug: "failed", status: 400 } });
        accounts.set(session.accountId, {
          id: session.accountId,
          userId: session.hiddenFromUser ? "someone-else" : session.userId,
          toolkit: session.toolkit,
          createdAt: new Date(),
          status: "ACTIVE",
        });
        return send(200, { connected_account_id: session.accountId, toolkit_slug: session.answerToolkit });
      }
      if (route === "GET /connected_accounts") {
        const users = listParam(url, "user_ids");
        const toolkits = listParam(url, "toolkit_slugs");
        const statuses = listParam(url, "statuses");
        const matching = [...accounts.values()]
          .filter((account) => users.includes(account.userId))
          .filter((account) => toolkits.length === 0 || toolkits.includes(account.toolkit))
          .filter((account) => statuses.length === 0 || statuses.includes(account.status))
          .sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime());
        const start = Number(url.searchParams.get("cursor") ?? 0);
        const limit = Number(url.searchParams.get("limit") ?? matching.length) || matching.length;
        const items = matching.slice(start, start + limit).map(rawAccount);
        const next = start + limit < matching.length ? String(start + limit) : null;
        return send(200, { items, next_cursor: next, total_pages: 1, current_page: 1, total_items: matching.length });
      }
      match = /^DELETE \/connected_accounts\/([^/]+)$/.exec(route);
      if (match) {
        if (!accounts.delete(match[1]!)) return notFound();
        deleted.push(match[1]!);
        return send(200, { success: true });
      }
      if (route === "GET /tools") {
        const toolkit = url.searchParams.get("toolkit_slug");
        const matching = tools.filter((tool) => tool.slug.startsWith("COMPOSIO_") || tool.toolkit === toolkit || tool.toolkit === "other").map(rawTool);
        // Paged like the API: limit, and an opaque cursor (here an offset) while more remain.
        const start = Number(url.searchParams.get("cursor") ?? 0);
        const limit = Number(url.searchParams.get("limit") ?? matching.length) || matching.length;
        const items = matching.slice(start, start + limit);
        const next = start + limit < matching.length ? String(start + limit) : null;
        return send(200, { items, next_cursor: next, total_pages: 1, current_page: 1, total_items: matching.length });
      }
      match = /^GET \/tools\/([^/]+)$/.exec(route);
      if (match) {
        const tool = tools.find((candidate) => candidate.slug === match![1]);
        return tool ? send(200, rawTool(tool)) : notFound();
      }
      match = /^POST \/tools\/execute\/([^/]+)$/.exec(route);
      if (match) {
        const execution = { slug: match[1]!, userId: body?.user_id, connectedAccountId: body?.connected_account_id, args: body?.arguments };
        executions.push(execution);
        const data = options.onExecute ? options.onExecute(execution) : { echoed: body?.arguments };
        return send(200, { data, error: null, successful: true, log_id: "log_1" });
      }
      notFound();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    url: origin,
    origin,
    requests,
    executions,
    deleted,
    redeemed,
    linkRequests,
    finishConnect({ userId, toolkit, createdAt, status }) {
      const id = `ca_account_${nextId++}`;
      accounts.set(id, { id, userId, toolkit, createdAt: createdAt ?? new Date(), status: status ?? "ACTIVE" });
      return id;
    },
    setTools(next) {
      tools = next;
    },
    setLinkUrl(url) {
      linkUrl = url;
    },
    verifierSession({ userId, toolkit, answerToolkit, hiddenFromUser }) {
      const accountId = `ca_account_${nextId++}`;
      const sessionUri = `https://backend.composio.example/session/${crypto.randomUUID()}`;
      pending.set(sessionUri, { userId, toolkit, answerToolkit: answerToolkit ?? toolkit, accountId, hiddenFromUser: hiddenFromUser ?? false });
      return { sessionUri, accountId };
    },
    failPath(path, status = 500, error = {}, toolkit) {
      failure = path ? { path, status, error, toolkit } : null;
    },
    redirectAll(location) {
      redirect = location;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
