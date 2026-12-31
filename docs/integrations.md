# Integrations

Use connections to expose selected tools to a provider CLI bot or a remote agent. OwnBot makes each call, so a remote agent never receives the connection's credentials. It finds these tools through `tool_search`. The connection decides which credentials and calls are available. OwnBot policy decides whether each call can run. When an MCP server or Composio rejects a call, the bot receives the provider's own error text with its status or protocol code, up to 8,192 characters, so it can correct the call. OwnBot masks the connection's credential and the Composio key and account ID in that text.

## Add an MCP server

1. Have the operator add the exact server origin to `MCP_ORIGINS` on the API and worker. If it uses HTTP or resolves locally, also add it to `MCP_PRIVATE_ORIGINS`.
2. In the connection settings, open **MCP servers → Add server**. Enter a slug, a display name, the endpoint URL, and the transport. Choose **Streamable HTTP** or **SSE** according to your server.
3. For authentication, create a secret in **Secrets**, select it in the form, and enter the header name. For bearer auth, the secret value includes the `Bearer ` prefix. You can configure a personal credential header for members who connect their own credentials.
4. Select **Test connection**. This checks the transport and lists tools the server exposes. Review tools the host dropped and fix validation or endpoint errors before granting access.
5. In the bot’s **Connectors** settings, enable the server and grant all compatible tools or select individual tools. Send a test request for one read operation.

Try both transports with the [sample MCP server](../apps/mcp/README.md). An empty host allowlist permits no origins.

## Set connection scope

| Setting | Effect |
| --- | --- |
| Account connection | Saved against the person who configured it. |
| Bot grant | Selects which tools that bot can discover and use through the connection. |
| Personal MCP credential | A member can supply their own credential when the server exposes a personal header. |
| Owner-account fallback | An explicit option allows eligible people using the bot to fall back to the owner’s account when they lack a personal connection. Leave it off to require personal access. |

Credentials are stored using `OWNBOT_SECRETS_KEY`. Re-test after rotating a credential or changing a server URL. Remove the bot grant to withdraw that tool surface.

## Connect Composio

The operator enables it with a project key and a list of allowed toolkit slugs. See [Configuration](configuration.md#allow-integrations). Open **Apps** in account connections, select **Add** on a toolkit, and finish the connection on Composio. Then enable it for the bot and use **All tools** or **Pick tools**. **List tools** shows the available tool slugs.

| Mode | How the account is linked | Trade-off |
| --- | --- | --- |
| `reconcile` | Return to OwnBot and select **Check connection**. OwnBot links the one new active account listed for the current user and toolkit since the attempt began. Leave the callback identity verifier off in the Composio dashboard. | Works without a public OwnBot callback. The link expires after 10 minutes. Whoever holds the link during that time could attach their own account. Keep it private. |
| `verifier` | Composio calls back to `https://bot.example.com/api/connections/composio/callback`. Configure that verifier and set `COMPOSIO_PUBLIC_ORIGIN` to the HTTPS origin. | Requires a reachable HTTPS origin. The host redeems the request for the signed-in OwnBot user, then the tab closes itself or says the connection failed. |

When reconciliation finds multiple new active accounts, it reports ambiguity instead of choosing one. Use the connection’s **Remove** action to withdraw it. Account and bot grants are checked again when a tool is used.

## Find and call a tool

| Tool | Use |
| --- | --- |
| `tool_search` | Search the tools the bot is eligible to use. |
| `tool_describe` | Retrieve a tool’s argument schema and usage guidance. |
| `tool_call` | Invoke a named tool with arguments that match its schema. |

The catalog exposes permitted tools without putting every integration schema in the prompt upfront. Calls still use the same [approval and boundary pipeline](approvals-and-boundaries.md).

External agents ask before eligible host tools make changes at the policy fallback. A CLI bot runs the call unless approval settings or a permission rule stop it.
