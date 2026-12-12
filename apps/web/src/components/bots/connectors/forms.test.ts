import { afterEach, describe, expect, test, vi } from "vitest";
import { alerts, button, click, field, mount, submit, type, type Mounted } from "./test-dom.ts";
import { createElement } from "react";
import type { BotMcpGrant, McpServer, Secret } from "@ownbot/contracts";
import { ApiError } from "../../../api/client.ts";
import { CONNECTION_FAILED, CONNECTOR_ERROR } from "../../../lib/bots/connector-text.ts";
import BotGrants from "./bot-grants.tsx";
import McpServerForm from "./mcp-server-form.tsx";
import SecretForm from "./secret-form.tsx";

const refused = (status: number, body: unknown) => new ApiError("refused", status, body);
const SENTINEL = "sk-sentinel-value-12345";

const secret: Secret = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "docs key",
  configured: true,
  createdAt: "2026-11-05T00:00:00.000Z",
  updatedAt: "2026-11-05T00:00:00.000Z",
};
const server: McpServer = {
  id: "22222222-2222-4222-8222-222222222222",
  slug: "docs",
  name: "Tài liệu",
  transport: "streamable_http",
  endpoint: "https://mcp.example.com/mcp",
  enabled: true,
  revision: 1,
  secretId: null,
  secretHeader: null,
  createdAt: "2026-11-05T00:00:00.000Z",
  updatedAt: "2026-11-05T00:00:00.000Z",
};

let mounted: Mounted | undefined;
const render = async (element: Parameters<typeof mount>[0]) => {
  mounted = await mount(element);
  return mounted.container;
};
afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
});

describe("SecretForm", () => {
  const create = async (onCreate = vi.fn(async () => undefined), onCancel = vi.fn()) => ({
    onCreate,
    onCancel,
    container: await render(createElement(SecretForm, { secret: null, onCreate, onCancel })),
  });

  test("the value starts empty, is a password field and is not autocompleted", async () => {
    const { container } = await create();
    const value = field(container, "Value");
    expect(value.value).toBe("");
    expect(value.type).toBe("password");
    expect(value.autocomplete).toBe("new-password");
  });

  test("rotating an existing secret also starts empty and asks for no name", async () => {
    const container = await render(createElement(SecretForm, { secret, onRotate: vi.fn(async () => undefined), onCancel: vi.fn() }));
    expect(field(container, "New value").value).toBe("");
    expect(field(container, "New value").type).toBe("password");
    expect(() => field(container, "Secret name")).toThrow();
    expect(container.innerHTML).not.toContain("value=\"");
  });

  test("a save sends the typed values, clears the value and closes", async () => {
    const { container, onCreate, onCancel } = await create();
    await type(field(container, "Secret name"), "docs key");
    await type(field(container, "Value"), SENTINEL);
    await submit(container);
    expect(onCreate).toHaveBeenCalledWith({ name: "docs key", value: SENTINEL });
    expect(field(container, "Value").value).toBe("");
    expect(onCancel).toHaveBeenCalledOnce();
  });

  test("a value the contract refuses is not sent, and the message does not echo it", async () => {
    const { container, onCreate, onCancel } = await create();
    await type(field(container, "Secret name"), "docs key");
    await type(field(container, "Value"), "short");
    await submit(container);
    expect(onCreate).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
    expect(alerts(container)).toEqual([expect.stringContaining("at least 8 characters")]);
    expect(alerts(container).join()).not.toContain("short");
  });

  test("the value is never rendered as text, also when the server refuses", async () => {
    const onCreate = vi.fn(async () => {
      throw refused(409, { error: "secret_name_taken" });
    });
    const { container, onCancel } = await create(onCreate);
    await type(field(container, "Secret name"), "docs key");
    await type(field(container, "Value"), SENTINEL);
    await submit(container);
    expect(alerts(container)).toEqual(["This secret name is already in use. Choose another name."]);
    expect(onCancel).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain(SENTINEL);
    expect(container.innerHTML).not.toContain(SENTINEL);
  });

  test("secrets turned off on the server shows only the fixed text", async () => {
    const onCreate = vi.fn(async () => {
      throw refused(503, { error: "secrets_unavailable" });
    });
    const { container } = await create(onCreate);
    await type(field(container, "Secret name"), "docs key");
    await type(field(container, "Value"), SENTINEL);
    await submit(container);
    expect(alerts(container)).toEqual([CONNECTOR_ERROR]);
    expect(container.textContent).not.toContain("OWNBOT_SECRETS_KEY");
  });
});

describe("McpServerForm", () => {
  const create = async (onCreate = vi.fn(async () => undefined)) => {
    const onCancel = vi.fn();
    const container = await render(createElement(McpServerForm, { server: null, secrets: [secret], onCreate, onCancel }));
    return { container, onCreate, onCancel };
  };
  const fill = async (container: HTMLElement, slug = "docs") => {
    await type(field(container, "Slug"), slug);
    await type(field(container, "Server name"), "Tài liệu");
    await type(field(container, "Endpoint URL"), " https://mcp.example.com/mcp ");
  };

  test.each(["Docs", "a__b", "a_", "-a", "a".repeat(25)])("the slug %s is refused with its rules, before any request", async (slug) => {
    const { container, onCreate } = await create();
    await fill(container, slug);
    await submit(container);
    expect(onCreate).not.toHaveBeenCalled();
    expect(alerts(container)).toEqual([expect.stringContaining("lower-case")]);
  });

  test("a new server without a secret sends no secret fields", async () => {
    const { container, onCreate, onCancel } = await create();
    await fill(container);
    await submit(container);
    expect(onCreate).toHaveBeenCalledWith({ slug: "docs", name: "Tài liệu", transport: "streamable_http", endpoint: "https://mcp.example.com/mcp" });
    expect(onCancel).toHaveBeenCalledOnce();
  });

  test("a chosen secret goes with its header; a reserved header is refused", async () => {
    const { container, onCreate } = await create();
    await fill(container);
    await type(field<HTMLSelectElement>(container, "Secret"), secret.id);
    await type(field(container, "Secret header"), "Cookie");
    await submit(container);
    expect(onCreate).not.toHaveBeenCalled();
    expect(alerts(container)).toEqual([expect.stringContaining("cannot carry a secret")]);

    await type(field(container, "Secret header"), "X-Key");
    await submit(container);
    expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ secretId: secret.id, secretHeader: "X-Key" }));
  });

  test.each([
    [400, { error: "invalid_endpoint_url", reason: "origin_not_allowed" }, "This address is not allowed. Ask the server operator to allow its origin."],
    [400, { error: "invalid_endpoint_url", reason: "address_not_allowed" }, "This address cannot be used. Choose another server address."],
    [409, { error: "mcp_slug_taken" }, "This server slug is already in use. Choose another slug."],
    [409, { error: "mcp_server_limit" }, "Server limit reached. Remove a server before adding another."],
  ])("a server refusal (%s %j) shows a safe message", async (status, body, message) => {
    const { container, onCancel } = await create(
      vi.fn(async () => {
        throw refused(status, body);
      }),
    );
    await fill(container);
    await submit(container);
    expect(alerts(container)).toEqual([message]);
    expect(onCancel).not.toHaveBeenCalled();
  });

  test.each(["https://mcp.example.com/mcp?api_key=abc", "https://u:p@mcp.example.com/mcp"])("the endpoint %s is refused before any request, without repeating it", async (endpoint) => {
    const { container, onCreate } = await create();
    await fill(container);
    await type(field(container, "Endpoint URL"), endpoint);
    await submit(container);
    expect(onCreate).not.toHaveBeenCalled();
    expect(alerts(container)).toEqual([expect.stringContaining("pick a secret instead")]);
    expect(alerts(container).join()).not.toContain("abc");
  });


  describe("editing", () => {
    const edit = async (saved: McpServer = server, onUpdate = vi.fn(async () => undefined)) => {
      const container = await render(createElement(McpServerForm, { server: saved, secrets: [secret], onUpdate, onCancel: vi.fn() }));
      return { container, onUpdate };
    };

    test("the slug cannot change, and nothing can be saved until something did", async () => {
      const { container } = await edit();
      expect(field(container, "Slug").disabled).toBe(true);
      expect(button(container, "Save server").disabled).toBe(true);
      await type(field(container, "Server name"), "Mới");
      expect(button(container, "Save server").disabled).toBe(false);
    });

    test("only what changed is sent", async () => {
      const { container, onUpdate } = await edit();
      await type(field(container, "Server name"), "Mới");
      await submit(container);
      expect(onUpdate).toHaveBeenCalledWith({ name: "Mới" });
    });

    test("removing the secret sends both fields as null", async () => {
      const { container, onUpdate } = await edit({ ...server, secretId: secret.id, secretHeader: "X-Key" });
      await type(field<HTMLSelectElement>(container, "Secret"), "");
      await submit(container);
      expect(onUpdate).toHaveBeenCalledWith({ secretId: null, secretHeader: null });
    });
  });
});

describe("BotGrants", () => {
  const grant = (fields: Partial<BotMcpGrant> = {}): BotMcpGrant => ({
    serverId: server.id,
    allowAllTools: true,
    allowedTools: [],
    createdAt: server.createdAt,
    updatedAt: server.updatedAt,
    ...fields,
  });
  const show = async (grants: BotMcpGrant[], servers: McpServer[] = [server]) => {
    const actions = {
      onGrant: vi.fn(async () => undefined),
      onRevoke: vi.fn(async () => undefined),
      onListTools: vi.fn(async () => ({
        failure: null,
        tools: [
          { name: "search", description: "Finds", readOnly: true },
          { name: "write", description: "Writes", readOnly: false },
        ],
        dropped: [],
      })),
    };
    const container = await render(createElement(BotGrants, { servers, grants, ...actions }));
    return { container, ...actions };
  };

  test("assigning a server grants all its tools; unassigning revokes", async () => {
    const off = await show([]);
    await click(field(off.container, `Use ${server.name}${server.slug}`));
    expect(off.onGrant).toHaveBeenCalledWith(server.id, { allowAllTools: true, allowedTools: [] });
    mounted?.unmount();

    const on = await show([grant()]);
    await click(field(on.container, `Use ${server.name}${server.slug}`));
    expect(on.onRevoke).toHaveBeenCalledWith(server.id);
  });

  test("choosing Pick tools changes nothing until saved, then saves exactly what is picked", async () => {
    const { container, onGrant, onListTools } = await show([grant()]);
    await click(field(container, "Pick tools"));
    expect(onGrant).not.toHaveBeenCalled();

    await click(button(container, "List tools"));
    expect(onListTools).toHaveBeenCalledWith(server.id);
    await click(field(container, "search"));
    await click(button(container, "Save tools"));
    expect(onGrant).toHaveBeenCalledWith(server.id, { allowAllTools: false, allowedTools: ["search"] });
  });

  test("a picked tool the server no longer lists stays visible, so it can be taken out", async () => {
    const { container, onGrant } = await show([grant({ allowAllTools: false, allowedTools: ["gone"] })]);
    expect(field(container, "gone").checked).toBe(true);
    await click(field(container, "gone"));
    await click(button(container, "Save tools"));
    expect(onGrant).toHaveBeenCalledWith(server.id, { allowAllTools: false, allowedTools: [] });
  });

  test("a failed listing says why and keeps the picks", async () => {
    const { container, onListTools } = await show([grant({ allowAllTools: false, allowedTools: ["search"] })]);
    onListTools.mockResolvedValueOnce({ failure: "connect_failed", tools: [], dropped: [] } as never);
    await click(button(container, "List tools"));
    expect(alerts(container)).toEqual([CONNECTION_FAILED]);
    expect(field(container, "search").checked).toBe(true);
  });

  test("the choice follows the server when its grant changes", async () => {
    const actions = { onGrant: vi.fn(async () => undefined), onRevoke: vi.fn(async () => undefined), onListTools: vi.fn() };
    const grants = (value: BotMcpGrant[]) => createElement(BotGrants, { servers: [server], grants: value, ...actions });
    const container = await render(grants([grant()]));
    expect(field(container, "All tools").checked).toBe(true);
    await mounted!.rerender(grants([grant({ allowAllTools: false, allowedTools: ["search"] })]));
    expect(field(container, "Pick tools").checked).toBe(true);
    await mounted!.rerender(grants([grant()]));
    expect(field(container, "All tools").checked).toBe(true);
  });

  test("a disabled server says the bot gets nothing from it", async () => {
    const { container } = await show([grant()], [{ ...server, enabled: false }]);
    expect(container.textContent).toContain("turned off");
  });

  test("with no server there is a hint and nothing to assign", async () => {
    const { container } = await show([], []);
    expect(container.textContent).toContain("Add an MCP server");
    expect(container.querySelector("input")).toBeNull();
  });
});
