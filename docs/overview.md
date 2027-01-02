# Architecture

One owner runs an OwnBot deployment and can invite members. The web app talks to an API and a separate worker. Postgres holds the host’s durable records. Docker computers and remote agents run outside the API process.

## Components

```text
Browser
  | HTTPS and SSE
  v
Edge / web build  ---> API --------------------> Postgres
                        |                           ^
                        | admit work                | leases, events, projections
                        +-------------------------->|
                                                    |
                         Worker + runner <----------+
                           |       |       |
                           |       |       +--> MCP, Composio, and other host tools
                           |       +----------> Remote AG-UI endpoint
                           |
                           +--> Supervisor --> Docker computer --> provider CLI
                                                   |
                                                   +--> restricted egress proxy

Browser screen session --> API screen relay --> supervisor --> computer
```

| Component | Responsibility |
| --- | --- |
| [Web](../apps/web/README.md) | Renders chats, groups, settings, approvals, screens, and other host state. Sends user intent and consumes live events. |
| [Mobile](../apps/mobile/README.md) | Streams replies and reconnects in the foreground. Supports chats, groups, tasks, routines, approvals, voice, computers, message search, settings, and push alerts. |
| [API](../apps/server/README.md) | Authenticates requests, validates resources and contracts, admits runs, and serves HTTP and SSE. |
| [Worker](../apps/worker/README.md) | Claims jobs, drives admitted runs, dispatches routines, and reconciles interrupted work. |
| [Runner](../packages/runner/README.md) | Owns run execution, runtime adaptation, tools, and event persistence. |
| [Database](../packages/db/README.md) | Defines tables, repositories, transactions, migrations, and scoped reads. |
| [Contracts](../packages/contracts/README.md) | Defines schemas for HTTP, AG-UI extensions, events, sandbox calls, and screens. |
| [Model gateway](../apps/model-gateway/README.md) | Relays owner-authorized provider inference using host-only credentials and scoped run capabilities. |
| [Supervisor](../apps/supervisor/README.md) | Controls Docker, prepares provider runtimes, and mediates computer and screen operations. |
| [Agent computer](../apps/agent-computer/README.md) | Runs the bot workspace, browser, shell, and desktop in a container. |
| [Egress proxy](../apps/egress-proxy/README.md) | Enforces destination policy for computers in restricted mode. |
| [Agent Kit](../packages/agent-kit/README.md) | Helps external Python agents accept requests and serve AG-UI streams. |

Caddy serves the production web build and proxies the API and screen routes. Vite serves the development app and proxies the API. The [deployment port map](../infra/compose/README.md#service-and-port-map) shows the production listeners.

### Voice in chat

The browser detects speech and sends a short recording to the API. The API checks bot access and, for a stored chat, thread ownership before forwarding it to the host's configured speech server through guarded HTTP. A voice turn submits the returned text as a normal chat message. Its durable run intent carries the voice flag so the CLI or remote agent receives turn-specific guidance. The browser reads the same reply stream as chat and requests sentence audio from the speech server through the API. Approval and question answers use the existing on-screen actions. See [Voice](voice.md) for setup and what data goes to the speech server.

## Authenticate a request

The API resolves the actor from a browser session or an authorized device key. Browser writes use a trusted origin. A request must also satisfy the current role, bot grants, and resource ownership.

| Resource | Scope |
| --- | --- |
| Deployment settings | Host role. The bootstrap owner is protected. |
| Thread and messages | Current user and the requested thread. |
| Run or interrupt | Current user, thread, and run or interrupt identity. |
| Bot operation | Workspace ownership or active access to a host bot. |
| Computer | Verified owner key, bot or workspace, operation scope, and generation. |

Routes parse IDs and input before transferring work into a service. Resources that use a hidden 404 return the same `404 {"error":"not_found"}` for malformed, missing, and unauthorized IDs. Domain failures go through [HTTP error mapping](../apps/server/src/http/errors.ts). Once run SSE has opened, the terminal failure is represented as `RUN_ERROR`.

Public ingress such as routine webhooks and messaging accepts provider-signed deliveries through dedicated routes. Each ingress verifies its own credential and authorization before admitting work.

### Separate membership from bot access

Provider sign-in establishes the user’s identity. Host membership decides whether that identity may use the deployment. The first configured owner email bootstraps the owner. Other people join through invitations. Accepting an invitation admits the person to their workspace under their existing user ID. Host managers can manage host bots and membership. A person’s private workspace stays scoped to that person.

A host manager can revoke member access or credentials through the API. The authorization checks read current membership and grants, including when resuming a run or streaming changes. The offboarding path cancels or blocks work that depends on revoked access.

| Boundary | Main code |
| --- | --- |
| Provider sign-in and session settings | [auth](../apps/server/src/auth) |
| Invitations, devices, and bot grants | [host-membership.ts](../apps/server/src/services/host-membership.ts) |
| Request and stream limits | [request-limits.ts](../apps/server/src/http/request-limits.ts), [stream-limits.ts](../apps/server/src/http/stream-limits.ts) |
| Member revocation and restore | [people.ts](../apps/server/src/services/people.ts) |

Use [Members](members.md) for the UI and the [device key contract](../packages/contracts/README.md#device-authentication) when building a client.

## Admit and execute a run

1. The browser submits a chat turn to `POST /api/agents/:botId/runs`. The API validates the request, resolves the thread and bot, and prepares the run input.
2. Admission commits the run and durable execution intent. The API then nudges workers through PostgreSQL and tails stored events for the client. Background routines and other background work use the Graphile outbox.
3. A worker claims the run with a fenced lease. Interactive claims have a separate concurrency limit and require worker memory headroom. The runner rebuilds input from the execution intent and authorized state, including conversation history and applicable attachments.
4. The runner opens the selected runtime, registers eligible host tools, and processes frames. The event pipeline persists checkpoints and boundary events in order.
5. The run records a terminal outcome. Usage, waiting state, and messages are available to the API and web app through their respective read paths.
6. If the client disconnects, it can reconnect and resume reading the stored stream. To stop execution, use the stop operation for that thread and run.

| Code | Where to start |
| --- | --- |
| Run route | [agents.ts](../apps/server/src/routes/agents.ts) |
| Request handling | [run-requests.ts](../apps/server/src/services/run-requests.ts) |
| Admission | [admit-run.ts](../packages/runner/src/executor/admit-run.ts) |
| Worker entry | [index.ts](../apps/worker/src/index.ts) |
| Execution | [run-executor.ts](../packages/runner/src/executor/run-executor.ts) |
| Event persistence | [event-pipeline.ts](../packages/runner/src/executor/event-pipeline.ts) and [run-persistence.ts](../packages/runner/src/executor/run-persistence.ts) |

### Recover abandoned work

Run and job leases constrain who can write progress or perform fenced work. A stop or lost lease invalidates stale execution. Recovery reconciles abandoned work according to the stored run state and recorded effects. The worker can distinguish work that is safe to retry from a run that already emitted output or began an effect.

Workers scan bounded batches at startup and every five seconds. A missed interactive notification leaves the intent queued. If a worker dies before entering execution, an expired lease can be replaced and the original turn started. Once execution may have contacted a provider or performed an effect, recovery settles the run without replaying it.

The event tail reads durable data even after the worker exits. If a process shuts down while running work, it attempts to stop its runs and persist terminal state during the grace period. See [run limits](configuration.md#set-run-and-routine-limits).

### Handle questions and approvals

A CLI can wait for a question or approval in a live run. The API persists the answer where the worker can consume it. When a run has paused, answering can admit a new run carrying the approved, rejected, or resolved input. The service checks that the interrupt is pending for the current thread and bot.

The runtime only receives inputs intended for it. A remote native interrupt resumes with the agent’s interrupt ID. Host tool approval replays the stored call through host policy. In both cases, the user’s current access still applies.

### Admit other sources of work

| Source | How it reaches the worker |
| --- | --- |
| Group message | Channel services persist the message and a routing decision or task. A selected bot works in its channel execution thread. |
| Routine schedule | The scheduler advances the next occurrence and writes a fire record. The worker dispatches eligible work using current access. |
| Signed webhook or messaging | The ingress validates the sender and request. Authorized deliveries can enqueue a run or routine work. |
| Rich UI action | The API resolves the surface and validates the action against the stored contract before admitting the next turn. |
| Background housekeeping | The worker can handle queued work such as title generation, maintenance, and memory or skill jobs. |

[Tasks](tasks.md#review-the-work) report results to their private origin chat when they have one. The short bot update uses the task's existing review notification.

A saved group task can be waiting for a person, stopped, or resumed. A routine’s scheduled occurrence and resulting chat run have separate identities. The durable fire record lets the API show skipped or coalesced occurrences even when no bot turn was started.

CLI turns from tasks, routines, and bot deliveries share the background capacity of the computer. With two or more CLI slots, background work can use all but one slot. Interactive turns wait up to 130 seconds for a slot. Background turns can wait until Stop, shutdown, or the total run deadline. The idle clock pauses during admission. The worker keeps capacity available for chat and reoffers excess background jobs through the queue.

## Read run events and change notifications

OwnBot uses SSE for both run output and change notifications. The two streams carry different contracts.

| Stream | Purpose | Resume behavior |
| --- | --- | --- |
| Run submission response | AG-UI frames for the admitted run. | Reconnect through the thread’s event endpoint. |
| `GET /api/threads/:id/events` | Event tail for a scoped thread. An optional `runId` selects a run. | Use the `after` cursor or `Last-Event-ID` to read remaining events. |
| `GET /api/events` | Authenticated change hints for the viewer. | Refresh authorized resources on readiness or invalidation. |

### Follow the run stream

Run frames include lifecycle, text, reasoning, tool, and other supported AG-UI events. The runner validates what it can store and forwards a normalized stream. The pipeline can coalesce adjacent deltas before persisting. Frames are replayed in the order of `events.seq` within the thread.

On a new connection, the event tail can provide a history snapshot and current state. A client reconnecting with a cursor reads rows after that sequence, in pages. Use persisted sequence order when verifying a replay. A live tail wakes on Postgres notifications and still reads back on a short interval in case a notification was missed. Notifications are hints only. The stored rows remain the source of truth. Timestamps and message IDs can support display and lookup.

The [client contracts](../packages/contracts/README.md#client-endpoints-and-contracts) list submission, reconnect, stop, approval, and history routes. The [client-core package](../packages/client-core/README.md) provides common history and resume folding.

### Refresh resource views

The [change feed](../apps/server/src/services/change-feed.ts) listens for typed Postgres notifications and delivers events only to the relevant users. The SSE route emits `ready`, `changed`, and `ping`. The browser uses the messages to refresh the appropriate queries.

The change stream carries invalidation hints. Fetch the authoritative record through its normal API. On a new connection or database re-listen, refresh views to account for missed changes.

## Store durable state

| Store | Role |
| --- | --- |
| Threads and messages | Conversation ownership, current head, branches, materialized message content, and private-chat read position. |
| Events | Run frame log ordered by per-thread sequence. |
| Runs and execution intents | Admission inputs, progress, stop requests, and durable terminal state. |
| Interrupts | Questions and approvals, their identity, and their answers. |
| Background jobs and outbox | Dispatch durable work between API and worker. |
| Schedules and fires | Routine definitions, next occurrences, and dispatch history. |
| Audit events | Policy decisions, their sources and targets, and failures. |
| External effects | Claim, fingerprint, and durable outcome tracking for eligible effectful calls. |
| Artifact records | Metadata, association, versions, and access scope. The artifact bytes live in shared storage. |

Repository operations use typed scopes and transactions to keep related writes together. Tests read persisted frames by sequence. See the [database schema](../packages/db/src/schema.ts) and [repository guide](../packages/db/README.md).

Container workspace and browser state live in Docker volumes. Provider CLI installations and login state use separate volumes. A remote agent supplies its own checkpoint storage. Back up the database, applicable volumes, and deployment keys together. See [Self-hosting](self-hosting.md#back-up-data).

### Scope files and surfaces

Artifact IDs identify stored versions. Postgres records file identity, its SHA-256, content type, size, and ownership. Bytes live in the shared artifact directory by default or in a configured private S3-compatible bucket. The API resolves user, bot, and thread access before opening the server-issued storage key. The [artifact contracts](../packages/contracts/src/artifacts.ts) list supported media and enforce the count and size limits.

| Input or output | How it crosses the boundary |
| --- | --- |
| File from a person | Upload it to the host from a direct chat and attach it to the message. The runner copies it to a local bot's workspace through the governed attachment path when a computer is available. |
| File from a bot computer | Read it from the scoped workspace and use the governed attachment path to publish it into the conversation. |
| Remote runtime input | Build attachment content and context on the host. Send eligible attachments inline within the turn's transfer budget. |
| A2UI surface | Validate the component catalog and data. Persist the rendered surface and validate user actions against it. |
| HTML page | Serve the page in a sandboxed viewer. Check file references and the bot’s access before loading artifact media. |

The browser gets separate actions for previewing and downloading files. A file on a computer stays scoped to that computer until an allowed transfer makes it available in chat. The server resolves each attachment using the sender’s account and bot. The queue keeps file references until dispatch and delivers them at the start of a turn. The worker removes unsent uploads after 24 hours.

### Preserve conversation context

Threads keep the current message head and context boundaries. A reset starts fresh working context. A compaction can preserve a summary of earlier work for a supported runtime. The history and export endpoints use the thread’s authorized state, including when the user asks for earlier messages.

Bot memory and pinned skills come from their repositories. Skills are revisioned so a change to the library can be reviewed before switching a bot’s revision. The runner gathers the context usable by the current runtime. A remote endpoint can receive the display name, host guidance, memory, skills, and attachment data.

## Runtimes

| Runtime | Turn flow |
| --- | --- |
| Provider CLI | The runner uses a provider adapter and the supervisor’s isolated process. It translates provider output into host run events and routes host tool work back through the gateway. |
| Remote AG-UI | The runner POSTs a host-built transcript, context, tool definitions, and any resume data, then reads AG-UI SSE. The host validates the endpoint, response, and tool calls. |
| Model API through an agent | A remote agent owns the model client and calls its configured endpoint. The included Python examples use an OpenAI-compatible model API. OwnBot connects to the agent’s AG-UI endpoint. |

### Run a provider session

The supervisor installs pinned binaries into runtime volumes. It manages login flows and provider routing. Run-time credentials stay with the scoped provider state. Provider-specific adapters translate the CLI’s events and tool permissions. The host exposes permitted OwnBot tools through the provider integration.

The gateway governs the tools exposed by OwnBot. Native tool enforcement varies by provider. The [provider contract](../packages/contracts/src/providers.ts) distinguishes providers with enforced native approval from CLI-controlled providers and lists which CLIs support shared access with a host-saved API key and the governed tool bridge.

Use [Providers](providers.md) to find the approved versions and sign-in paths. The [Adapters package](../packages/adapters/README.md) is the entry point for the concrete provider interfaces.

### Call a remote endpoint

OwnBot derives a stable wire thread ID for the bot and context. Each POST gets a fresh run ID. The guarded HTTP client validates the origin and resolved address, rejects redirects, and bounds connection time, response silence, event size, and cumulative response bytes.

A remote agent can request a host tool by name and emit its arguments in tool frames. The host waits for the handoff, checks the call, and records its result. It POSTs the transcript back with the tool result and continues until the remote finishes or the host stops the run. Pending approval can defer execution to a later resume. The host bounds continuation rounds.

Remote agents provide their own computers, browser tools, and background work. OwnBot applies its policy to remote dials, calls into its limited host tool set, and exposure of host data. New personal tasks require a provider CLI bot. Full wire details are in [Remote agents](remote-agents.md).

## Runs, tools, and approvals

Every OwnBot tool execution goes through `govern()`. An adapter can execute a host action only after the gateway authorizes it. The gateway uses server-derived context for the actor, bot, initiator, tool, and target.

| Stage | What happens |
| --- | --- |
| Resolve | Find the registered or granted tool and validate its call arguments. |
| Evaluate | Check boundaries, safety requirements, computer command preferences, team and personal rules, and applicable review. |
| Decide | Allow, deny, ask, or hand off. If no earlier layer decides, apply the runtime-specific or deployment fallback. |
| Audit | Commit the decision, including source and matching rule when present, before sending an effect downstream. |
| Execute | For allowed calls, issue a permit. Use the effect ledger where applicable before performing the action. |
| Resume or finish | Persist results, pending approval, handoff, or failure. Check the current policy on replay. |

Chat and history keep the first 64 KiB of a tool result. A provider session receives the whole result, up to the agent relay limit. A remote agent receives the stored copy. When the copy an agent receives is shortened, OwnBot keeps the full masked text in memory for the run, up to 64 MiB per result and 128 MiB per run. A notice at the start of the shortened copy names an ID. The agent reads the rest in pages with `read_tool_result`. The kept text is gone when the run execution ends.

When a provider reports a retry, chat shows **Reconnecting to the provider…**, with an attempt number when available, until the next text, reasoning, tool, or terminal event.
Retry notices reset the idle timer. The [total run limit](configuration.md#set-run-and-routine-limits) still applies. Terminal failures use fixed `RUN_ERROR` messages,
including separate messages for a busy computer, a lost computer connection, and an unreachable or interrupted external agent.
A retry notice never makes OwnBot send the turn again. OwnBot repeats a turn only when nothing of it was shown or run.

### Apply policy

`TOOL_POLICY_MODE=always_allow` is the default and allows calls reaching the final fallback. `rules` denies those calls. The modes share the earlier layers. Explicit rules, a computer-command cap, or an enforced boundary can still decide a call. Eligible remote host tool effects ask before executing at their fallback.

The policy layer can hide an ineligible tool from the catalog before it reaches a model. It checks the actual arguments again before execution. Boundary rules see the resolved action context. Trial matches are recorded. Enforced matches block the action.

### Audit and deduplicate effects

The audit row records the decision and target metadata before an allowed tool runs. Execution failures can be recorded in a separate row. Keep credentials, full command lines, and raw private arguments out of audit and log output.

The effect ledger gives an effectful operation a stable recorded identity and arguments fingerprint. It can reuse the stored outcome when the same call arrives again and reject a call that reuses an identity with incompatible arguments. When the outcome is uncertain after interruption, avoid automatic repeat execution. The ledger and leases work together to reduce duplicate external effects.

Approval records preserve the call being approved. A reply can authorize the stored call only under the current scope and policy. See [Approvals and boundaries](approvals-and-boundaries.md).

## Computer and network boundaries

### Divide host and computer responsibilities

The API and worker talk to the supervisor over loopback. Production Compose relays those connections over a private Unix socket to the supervisor on the host. The supervisor owns access to the Docker socket. The computer receives only its operation credentials and scoped mounts. The runtime has a read-only root filesystem, resource ceilings, and writable workspace and profile volumes.

A screen capability binds a computer generation, scope, and expiry. The API checks authorization for the current computer. The relay and supervisor validate the capability and connection target. Control sessions support input. A view session only renders the live screen. A replacement invalidates older-generation capabilities.

See [desktop startup and screen controls](computers.md#view-or-take-over-a-screen). The web and mobile Computer panels ask the supervisor whether the desktop is attached through their regular status refresh. View refreshes, reconnects, and the relay only use an attached desktop. Older clients can still request the original status and view responses.

Exclusive lifecycle holds cover boot, replacement, stop, maintenance, and idle removal. The lifecycle hold advances the computer’s fence. Each admitted CLI or tool operation has a separate leased session on the current generation and fence. The booting caller trades its hold for a session in one database transaction. Tool operations have their own bounded capacity. Older computer images advertise no session capacity and get one slot shared by CLI launches and tools.

Each CLI renews its signed session authority against the run lease and current bot access. When the CLI exits or is cancelled, the runtime closes its relays and session authority and stops its process group and session. Processes that started a separate session can stay running while another CLI uses the same computer. They do not extend the computer's idle lifetime. Tracked shell jobs count as active while they run.

When the desktop is lost, the computer stops accepting new sessions, closes viewers, and retires after live sessions drain. The supervisor can replace an unhealthy computer and waits for active work to drain before applying a computer image, spec, or configuration change. The last session also checkpoints pending workspace metadata. Sessions share `/workspace`, so a bot should avoid overwriting files it did not create for its current request. Web access changes and actor revocation can stop the affected generation while sessions are live.

To [share the desktop between conversations](computers.md#work-in-the-browser-shell-and-desktop), browser and desktop tools hold the same resource for a run across calls. A different run can take it when the holder ends, its worker lease expires, or the desktop has been idle for two minutes. An operation in progress keeps its own lease. Chat tools wait up to five seconds for the resource and background tools wait up to a minute. If it stays held, the tool returns `in_use` and the run can continue. Website logins stay shared on each computer, and a person's screen controls remain available through the screen relay.

### Limit network reach

| Boundary | Enforcement |
| --- | --- |
| Computer outside the model gateway profile with Web access off | Internal bridge and egress proxy. Allow provider destinations and the intersection of operator and bot allowlists for additional hosts. |
| Computer on the model gateway profile | Internal bridge. The CLI reaches the host gateway through the authenticated worker stdio channel. The validating proxy uses a firewalled routed bridge for Web access or a non-empty effective allowlist. The proxy denies direct requests to provider model and sign-in hosts. |
| Owner computer outside the model gateway profile with Web access on | Routed bridge and host firewall. The supervisor verifies the host boundary before starting. |
| Member computer with Web access on | Internal bridge to a public HTTP/HTTPS proxy. The supervisor verifies the host firewall on the proxy’s outbound bridge. The host owner grants permission and can revoke the running generation. |
| Remote agent | Guarded HTTP with per-endpoint validation, public HTTPS by default, and explicit private origin opt-in. |
| MCP server | Guarded HTTP with exact origin allowlists and an explicit private subset. |
| Screen and terminal | Separate relay under the app origin. Access is scoped to the computer and operation. |

Computer network modes keep private network and host destinations out of reach. Host integrations and agents have their own network policies. See [Computers](computers.md#install-the-host-firewall) for the required firewall setup.

### Configure independently reachable services

| Service | Configuration boundary |
| --- | --- |
| Postgres | App DSN and migration target. In Compose, the host port is loopback. |
| Supervisor | Separate independent service credential, master key, and explicit image pins. |
| Screen relay | Distinct signing key and same-origin HTTPS routing in production. |
| App integrations | Set exact endpoints and the required credentials for each service. |
| Agent or model endpoint | Use the remote agent credential for the agent connection. The agent supplies its own model credentials. |

Public deployment keeps the browser at the edge and the internal listeners on private bridges, private sockets, or loopback. Production uses a configured identity provider. The development single-user mode is intended for a trusted machine.

## Package dependency direction

| Package | Allowed workspace dependencies |
| --- | --- |
| `contracts` | None |
| `client-core`, `core`, `adapter-kit`, `db` | `contracts` |
| `adapters` | `adapter-kit` |
| `runner` | `contracts`, `core`, `db`, `adapter-kit`, `adapters` |
| `server` | `contracts`, `core`, `db`, `adapter-kit`, `adapters`, `runner` |
| `worker` | `contracts`, `db`, `adapter-kit`, `adapters`, `runner` |
| `web`, `mobile` | `contracts`, `client-core` |
| `supervisor`, `agent-computer` | `contracts` |
| `model-gateway` | `contracts`, `db`, `runner` |

`testkit` can compose the server, web, runner, and lower-level packages for tests. Python Agent Kit and the egress proxy integrate through wire protocols and containers.

Keep Hono in the HTTP layer. Routes call services and avoid direct database or runner-internal imports. The [architecture boundary test](../apps/server/src/architecture-boundary.test.ts) enforces package direction and server layers. The [web boundary test](../apps/web/src/web-boundary.test.ts) keeps client layers and imports in order.

## Trace a failure

| What the user sees | Where to trace it |
| --- | --- |
| Request rejected before output | Start at authentication, the route schema, and the service ownership check. Use the request correlation ID. |
| A chat submits but does not begin | Check worker readiness, the interactive limit, and available memory. Use the thread and run IDs. |
| A streamed run ends with an error | Check the stored terminal event and correlated runner metadata. |
| Tool refusal or pending action | Inspect the audit decision and the interrupt for the run. |
| Screen stops after a computer restart | Check the active generation and issue a fresh scoped session. |

The shared logger redacts fields and uses structured records. Public reports should use sample data and scoped diagnostics. See [Troubleshooting](troubleshooting.md) for operator-facing steps.

## Verify a boundary change

| Change | Where to verify it |
| --- | --- |
| Resource scope or pre-stream failure | Server route and Postgres tests. |
| Run projection and reconnect | Runner and Client Core tests, plus a real API or browser caller. |
| Tool decision or retry | Core policy tests and persisted tool call or approval tests. |
| Computer isolation | Supervisor and computer tests plus the focused Docker suite. |
| A public endpoint | Contracts and the API consumer that parses the response. |

Start with the [test guide](development.md#test-changes). Use the [documentation index](README.md) to find the public guide for each boundary.
