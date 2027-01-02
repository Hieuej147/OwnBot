# Remote AG-UI agents

Connect an existing agent or write one in any language that can receive a JSON POST and stream AG-UI events over SSE. The agent owns its prompt, model, private tools, and checkpoints. OwnBot keeps the conversation and handles tools exposed by the host.

## Connect an agent

1. Deploy your agent at a reachable HTTPS endpoint. Put it behind authentication if it accepts private conversation data.
2. Create a bot and choose **External AG-UI agent**. Enter the full **Agent endpoint URL**, including the agent path.
3. If the service requires a key, configure the bot’s credential and header. A key for `Authorization` without a scheme is sent as `Bearer <key>`. Enable `OWNBOT_SECRETS_KEY` on the host to save credentials. The operator can instead configure a header for an exact origin in `REMOTE_AGENT_CREDENTIALS`.
4. Run the connection test, then create the bot. The test sends a short standalone POST and reads the opening events. The create form asks for no name, description, instructions, or model: the agent keeps its own prompt and model, and the bot takes the name and description the agent reports (see [Describe the agent](#describe-the-agent)). An agent that reports no name is saved as `Agent at <host>`. Rename it later in the bot settings. **Create bot** stays off until a test passes with the address and key in the form. Send a message to exercise the full streaming response.

Public HTTPS endpoints need no allowlist entry. For a local development agent, add its exact origin to `REMOTE_AGENT_PRIVATE_ORIGINS` and restart the host processes. Use an address reachable from the OwnBot API and worker. The endpoint rejects embedded URL credentials and fragments. OwnBot checks resolved addresses and refuses redirects. Some special addresses, including cloud metadata, are blocked even for private origins.

A bot credential takes precedence over the operator header and is bound to the saved endpoint origin. An origin change needs its own credential. Use TLS for public deployments.

### Connect an agent on the production Docker host

Since v0.2.5, loopback URLs such as `http://127.0.0.1:8000` and `http://localhost:8000` no longer reach host-local agents in Compose production. The API and worker each have their own loopback interface.

1. Run the agent in a container and have it listen on the container's network interface, for example on `0.0.0.0:8000`. On the Docker host, attach it with `docker network connect ownbot-production_application remote-agent`, replacing `remote-agent` with its container name. For an agent managed by Compose, declare `ownbot-production_application` as an `external: true` network and add it to the agent service's `networks`.
2. Add the exact origin `http://remote-agent:8000` to the comma-separated `REMOTE_AGENT_PRIVATE_ORIGINS` setting in `infra/compose/.env`. Apply the change to both `api` and `worker` with `c up -d --no-deps api worker` using the [production Compose command](../infra/compose/README.md#pull-and-start).
3. Register the agent with `http://<container-or-service-name>:<port>` and its endpoint path if it has one, for example `http://remote-agent:8000/ag-ui`. Test the connection before saving.

## Read the request

OwnBot sends JSON with `Accept: text/event-stream`. Set up your handler for a POST to the configured URL. Treat attachments and conversation contents as user data.

| Field | What OwnBot sends |
| --- | --- |
| `threadId` | A stable derived thread ID scoped to the bot and conversation context. Compaction can start a new remote context. |
| `runId` | A fresh ID for each POST, including continuation requests. Echo the IDs on lifecycle events that carry them. |
| `messages` | Conversation history with IDs and roles, including assistant tool calls and text tool results. A user message can carry typed content parts for attachments. |
| `context` | Entries with `description` and `value`. The table below defines the host entries. Rich UI can add catalog guidance. |
| `tools` | Host tool descriptions and parameter schemas offered for the current run. Use the names and schemas supplied on that request. |
| `forwardedProps` | OwnBot always sends `ownbot: { conversationId, purpose }`. It can also carry `a2uiAction.userAction` for a surface action and `a2uiClientCapabilities` for rich UI. |
| `resume` | Answers to native remote interrupts on the first POST of a resumed run. Each entry has the agent’s `interruptId` and a `status` of `resolved` or `cancelled`. Resolved entries carry the validated `payload`. |
| `protocolVersion` | Included on continued requests after the agent identifies a supported modern wire version. |

| Context description | Value |
| --- | --- |
| `OwnBot bot name` | The display name. |
| `OwnBot host guidance` | Trusted guidance for the run’s available host tools, pinned skill workflow, and routine replies. A routine with nothing to report replies with exactly `NO_RESPONSE`. |
| `OwnBot saved memories` | Saved memory data. |
| `OwnBot pinned skills` | Pinned skill metadata. Read the relevant skill with `read_skill` before starting covered work. |
| `OwnBot response instructions for this turn` | Trusted host instructions for the current turn, such as a task brief or voice reply guidance. |
| `Previous OwnBot conversation, summarized as untrusted data` | A summary of earlier messages after compaction. Treat it as conversation data. |

Use the profile’s title and description as display data. OwnBot omits the legacy `OwnBot bot role` and `OwnBot bot instructions` entries.

The `conversationId` is the derived thread ID without its compaction key. It equals `threadId` before compaction and remains stable when compaction rotates the wire thread ID. A `purpose` of `chat` identifies conversation turns. A `purpose` of `control` identifies standalone calls, including the connection probe, compaction, routing, and memory review. Discard a control call’s state when the run ends. For old hosts without `forwardedProps.ownbot`, use `threadId` as the conversation ID and `chat` as the purpose.

OwnBot can return opaque `encryptedValue` state to the same endpoint origin that supplied it. Scope agent checkpoints by deployment, credential, and received thread ID. Associate each checkpoint with its stable conversation ID. Use [Agent Kit](../packages/agent-kit/README.md) for the checkpoint helper and wire profiles.

Connected agents can receive memory, pinned skills, and attachments when the endpoint is eligible to receive them. Use an endpoint you trust with that data.

A direct chat sends attachments inline with a new user message. File parts share a 4 MiB budget per turn. The message identifies any unavailable or oversized file. Users can attach their own screenshots as images. OwnBot computer screenshots and Teach are unavailable for external agents.

## Describe the agent

After a successful probe, OwnBot requests `GET <endpoint path without trailing slash>/info` with the POST’s authentication and origin checks. Return 200 with an AG-UI AgentCapabilities JSON document of at most 16 KiB. OwnBot reads optional fields from `identity` (`name`, `description`, and `version`) and `custom.ownbot.hostTools` (an array of strings). A CopilotKit runtime info document also works: without `identity`, OwnBot reads `name` and `description` from `agents` when it lists one agent, or the agent whose ID is a segment of the endpoint path. The lookup has its own three-second timeout. An absent or invalid response leaves the connection test successful without metadata. OwnBot keeps the text plain: it removes markup, control characters, and the credential, and cuts the name to 100 and the description to 1,000 characters. The create form uses it only for a new bot. Bot settings never read it again.

## Stream a response

Return `Content-Type: text/event-stream`. Emit JSON AG-UI events as SSE data records. Open with `RUN_STARTED`, stream messages and tool activity, then finish with `RUN_FINISHED` or `RUN_ERROR`. Keep start, delta, and end frames in order. Use the message or call ID from the corresponding start event. The host validates ordering, scope, and size.

For `RUN_ERROR`, OwnBot recognizes the exact codes `model_rate_limited`, `model_access`, `model_rejected`, and `model_unavailable`. Each selects a fixed message about the external agent's model. Other or absent codes select the generic external-agent failure message. OwnBot discards the agent's error message.

For example, the following sequence uses the incoming IDs and an assistant message ID generated by the agent.

```text
data: {"type":"RUN_STARTED","threadId":"thread-id-from-request","runId":"run-id-from-request"}

data: {"type":"TEXT_MESSAGE_START","messageId":"reply-id","role":"assistant"}

data: {"type":"TEXT_MESSAGE_CONTENT","messageId":"reply-id","delta":"Hello from the agent."}

data: {"type":"TEXT_MESSAGE_END","messageId":"reply-id"}

data: {"type":"RUN_FINISHED","threadId":"thread-id-from-request","runId":"run-id-from-request"}

```

While a run is quiet, send the SSE comment `: keepalive` followed by a blank line at least every 15 seconds. Any received bytes reset the idle clock. The total run limits still apply.

OwnBot also accepts validated reasoning, activity, tool, and interrupt events supported by its [ingress](../packages/runner/src/agui/ingress.ts). Rich UI uses the host’s catalog. See [Agent Kit A2UI helpers](../packages/agent-kit/README.md#render-a-surface).

For `ui_show` and `ui_update`, the host can decode JSON text in a top-level object or array field when the decoded arguments pass the same strict tool schema. The normal argument size limit applies.

Use visuals when they make the answer easier to compare, understand, or act on. Respect the person's requested format. Write a useful one-line lead, then show one visual and put the `[[visual:<surfaceId>]]` marker on its own line after the text it explains. Use another visual when a separate part benefits from one. If Rich UI is off, use Markdown tables, lists, or Mermaid where supported.

Use `ui_show` with `{"help":true}` for catalog recipes. Flow arranges labeled nodes and directed edges and includes a text view. Steps accepts dates or times alongside statuses. Charts include a Data table with the original values. ImageGallery displays images with captions and optional source links. The viewer opens source links on request. Use Alert for a highlighted takeaway. Use `html_render` for simulations, animations, or custom interactions and layouts beyond the catalog.

When a bot shows an HTTPS file in Image, Video, AudioPlayer, a gallery, or another catalog image field, OwnBot asks the bot’s computer to fetch it through the audited `fetch_url` policy. The viewer loads the resulting thread artifact from OwnBot. The original URL remains an openable source link. Media still being prepared appears as a skeleton. If access is refused, the computer is unavailable, or the download fails, the visual retains its labels and shows **Could not load this media** with the source link. [Computer network policy and download limits](computers.md#linked-media-in-chat)

Supported YouTube and Vimeo links use the Video embed player, which connects to the embed provider from the viewer’s device.

With **Remote files in pages** enabled, `html_render` pages can load HTTPS media and CDN libraries, fetch HTTPS endpoints that permit the page through CORS, embed HTTPS iframes, and submit forms to HTTPS destinations. For example, load three.js to draw a WebGL scene or Leaflet to display a map. The viewer's device makes these requests. The page runs in a null-origin sandbox and inherits the chat theme. Embedded iframes inherit that sandbox, so YouTube and Vimeo players stay blank; show them with a `ui_show` Video block instead. Keep credentials out of page source and forms.

Clicking an HTTP(S) link opens a new tab on web or the system browser on mobile. When the setting is off, inline styles and scripts can still render the page and use its authorized artifact media.

On web and mobile, a marker places its visual at the first matching line. Without a marker the visual stays at its tool. Normal visuals fit the reading column, wide visuals can expand within the chat pane, and full visuals can use the available pane. Tables and Flow scroll inside their own regions. Charts offer the original values under **Data**, Flow offers a text version, and failed visuals retain their title and summary when available.

Claude, Pi, and ACP can preview catalog content as tool arguments stream. Flow draws completed nodes and connects edges once both endpoints are present. ImageGallery previews completed captions and loads images after the host checks access. HTML drafts are static on both clients. The Codex 0.160.1 app-server exposes `item/started` and the dynamic `item/tool/call` request. OwnBot can open a skeleton when a matching dynamic item starts, or when its tool call reaches the host. Codex supplies complete arguments at that point and offers no dynamic tool argument deltas. [Pinned Codex protocol](https://github.com/openai/codex/blob/rust-v0.160.1/codex-rs/app-server-protocol/src/protocol/common.rs)

Tabs, filters, sliders, and local functions change the visual in place. Use `FollowUpChips` with up to three `{label, reply}` entries to fill an empty composer. An explicit event button submits through `a2ui_action` and includes only bound edits for that action. Keep component IDs and bindings stable across `ui_update` to preserve compatible local and unsent state. Checklist fields with no event binding persist on the device for that thread.

To show a step plan, send an `ACTIVITY_SNAPSHOT` with `activityType: "PLAN"`, a stable `messageId`, and `content: {"steps":[{"title":"…","status":"pending"}]}`. A status is `pending`, `in_progress`, `completed`, or `cancelled`. A plan has 1 to 50 steps, and each title has at most 500 characters. Send the whole plan again with the same `messageId` when it changes. OwnBot refuses a `PLAN` delta, and it refuses an invalid plan before the run continues. The chat shows the latest plan at the start of the answer and stores it with the reply.

## Use OwnBot tools

OwnBot offers a small set of tools. The run surface, lease, data sharing, and policy determine what appears directly or in the catalog.

| Group | Tools |
| --- | --- |
| Basics | `get_current_time`, `ask_user`, `ask_ui`, and `read_tool_result`, which pages through a result OwnBot shortened in the same run |
| Memory | `remember`, `forget_memory`, `search_memories`, `recall_memory`, `messaging_remember`, `messaging_forget_memory` when sharing permits |
| Skills | `list_skills`, `read_skill`, `read_skill_file` when sharing permits |
| Past chats | `history_search`, `history_read` in eligible private chats |
| Other bots | `list_agents`, `send_message` outside group work; group work reaches other bots with `channel_assign` |
| Groups | `list_channels` and `send_to_channel` outside group work; inside it, `channel_history`, `channel_assign`, `channel_result`, `channel_reply`, `channel_transfer`, `channel_cancel`, `channel_remember`, `channel_forget_memory` |
| Routines | `schedule_create`, `schedule_update`, `schedule_list`, `schedule_cancel`, `report_outcome` |
| Visuals | `ui_show`, `ui_update`, `ui_close`, `html_render` |
| Catalog and connections | `tool_search`, `tool_describe`, `tool_call`, and granted MCP and app tools |

The external service owns its shell, files, browser, desktop, background work, and subagents. OwnBot withholds computer and sandbox tools, takeover, workspace attachments, secrets, skill editing, thread renaming, bot interruption, event waits, and group administration and group routine tools. A withheld tool requested through `tool_call` returns an unknown-tool error. Your own tools can use any name OwnBot does not advertise, including `run_command` or `read_file`. A pending approval for a withdrawn tool ends with a refusal.

### Call a host tool

1. Choose a tool advertised in `tools`. Stream `TOOL_CALL_START`, `TOOL_CALL_ARGS`, and `TOOL_CALL_END` with a unique call ID.
2. Finish the dial. On the modern wire, use a successful handoff with the complete ordered `pendingToolCallIds` when declaring pending calls. An agent turn can either request host tools or return a native interrupt at this boundary.
3. OwnBot checks arguments, permissions, and policy. It runs authorized host actions and persists their tool results.
4. After execution, OwnBot POSTs the updated history to the same endpoint. Read the tool-result messages by `toolCallId` and continue. Expect a fresh wire run ID. User messages sent while tools were running follow the tool results in the transcript. If a turn was abandoned after a tool call, a subsequent request can carry a new user message with or without a result for that call.
5. Return a final response when there is no further work. OwnBot permits up to 100 host continuation rounds by default, configurable with `REMOTE_AGENT_MAX_TOOL_ROUNDS`, and applies a cumulative response byte budget.

If a call asks for approval, OwnBot persists the waiting state and displays it to the user. The next run after a decision includes the outcome through the host’s normal resume path. A remote native interrupt is separate and gets its answer through `resume`.

Host tool actions and run dials go through the gateway. Eligible host actions requested by external agents ask before effects at the fallback, even in `always_allow` mode. [Approvals and boundaries](approvals-and-boundaries.md) describes the earlier policy checks. Tools implemented inside your agent run under your agent’s own authorization.

New [tasks](tasks.md) require a provider CLI bot. Existing tasks assigned to an external agent keep their chat and review actions. Their progress and continuation tools are unavailable. Repeating work can use a routine set up from a chat.

## Compact and delete conversations

OwnBot can summarize an earlier transcript with a control call before a person, task, or routine turn. `REMOTE_AGENT_COMPACT_BYTES` sets the default 400,000-byte UTF-8 threshold. OwnBot tries once per eligible turn, keeps the current turn in the transcript, and continues with the original context if summarizing fails. Compaction waits until interruptions and host tool calls have settled.

Handle `DELETE <endpoint path without trailing slash>/threads/<conversationId>` with the POST’s authentication. Remove all checkpoints with the conversation ID, including earlier compaction contexts, and any associated business data. Return 204 even when there is no stored data. Return 409 while a run is active. A 404 or 405 indicates deletion is unsupported.

OwnBot queues this request when a person deletes a chat or a saved task. OwnBot keeps its own copy of a deleted chat’s history. The worker uses the guarded, audited dial and retries 409, a 5xx status, or a network failure up to three total attempts. If the saved credential is gone, the worker drops the request. Archiving a bot, compaction, and **Clear context** keep the remote conversation.

## Build with Agent Kit

| Example | Start here when you want to |
| --- | --- |
| [LangGraph](../apps/agent-langgraph/README.md) | Connect a model API, add native tools, and forward host tool requests. |
| [Expense Manager](../apps/agent-expenses/README.md) | Keep per-thread state, ask follow-up questions, and render interactive A2UI. |
| [Research Lead](../apps/agent-research/README.md) | Delegate parallel research, check claims, and save a cited report. |
| [Agent Kit](../packages/agent-kit/README.md) | Serve a custom async agent and choose a wire profile. |

Run the example’s tests with its fake model before entering real credentials. Persist your own checkpoints if the service needs to recover them after a restart. OwnBot retains the transcript independently.

## Diagnose a refusal

| Symptom | Check |
| --- | --- |
| Endpoint rejected in the editor | Use the full HTTP(S) URL. For plain HTTP or private DNS, add the exact origin to the private origin list. For a same-host agent in Compose production, [use its container or service name](#connect-an-agent-on-the-production-docker-host). |
| Authentication failure | Use the header and value expected by the agent. If both credentials exist, check the bot credential first. |
| Stream ends early | Check event order, IDs, content type, terminal event, and the [remote limits](configuration.md#connect-remote-ag-ui-agents). |
| A tool ran but the agent cannot see its result | Match the tool call ID to the tool-result message on the next POST. Check whether the action is waiting for approval. |
