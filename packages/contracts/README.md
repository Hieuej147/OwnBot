# OwnBot contracts

This package defines wire schemas shared by the API, web client, and sandbox. Desktop and mobile clients can use the host's HTTP and AG-UI Server-Sent Events endpoints below. Use HTTPS for a deployed host. HTTP is supported for device keys on loopback during local development.

See the [contract rules](AGENTS.md) for compatibility and test requirements.

## Device authentication

### Browser sign-in from the mobile app

1. Send `POST /api/device-sign-in/begin` with the device name using `MobileSignInStartSchema`. The host returns `201` with `MobileSignInPendingSchema`. Save the verifier with the flow ID and the host origin in secure storage, then open `/mobile-sign-in#flow=<flowId>` on that origin in the system browser. The request expires in ten minutes.
2. The browser signs in with the host's identity provider if prompted. It reads the name with `POST /api/me/devices/sign-in/request` and `MobileSignInFlowSchema`. On **Allow** or **Cancel**, it sends `POST /api/me/devices/sign-in/decision` with `MobileSignInDecisionSchema`. Both endpoints require a current browser session and a trusted origin. The browser uses the `MobileSignInReturnSchema` response to open `ownbot://mobile-sign-in?code=<code>`.
3. If the code belongs to the saved flow, send it and the verifier to `POST /api/device-sign-in/exchange` on the saved host using `MobileSignInExchangeSchema`. A successful exchange consumes the code and returns `201` with `HostDeviceCreatedSchema` and `Cache-Control: no-store`. Expired, cancelled, already used, or otherwise invalid credentials return `404 {"error":"not_found"}`. A browser cancellation can return to the app through the same link, with a code that receives the same 404. The app can also cancel with `POST /api/device-sign-in/cancel` and `MobileSignInPendingSchema` (204).

### Manual key creation and key use

1. Sign in through the host's browser UI with the configured identity provider. Complete the invitation if the host requires one.
2. From that authenticated browser session, send `POST /api/me/devices` with `{"name":"My phone"}`, a trusted `Origin` and the session cookie. The request uses `HostDeviceBodySchema`. The response is `201` with `HostDeviceCreatedSchema` and `Cache-Control: no-store`.
3. Store the returned `key` in the device's credential store. It is returned only on creation and expires after 90 days. Use `Authorization: Bearer <key>` for JSON requests and SSE connections. For example, validate the key with `GET /api/me` and parse `MeResponseSchema`.
4. List your device keys with `GET /api/me/devices` and `HostSessionsResponseSchema`. Device entries include `lastUsedAt` when the host has recorded use. Delete a key with `DELETE /api/me/devices/:id` (204). Host managers can also list and revoke a person's browser sessions or device keys through `/api/admin/people/:personId/sessions`.
5. On device sign-out, call `DELETE /api/me/devices/current` using the key being revoked (204). An authenticated browser gets the hidden 404. Revoking a device also removes its push registration.
6. A device reads push availability and registration with `GET /api/me/devices/current/push-token` and `MobilePushStatusSchema`. When enabled, `PUT` at that URL accepts `MobilePushBodySchema` and returns `MobilePushRegistrationSchema`. `DELETE` at that URL removes the registration (204). Browser sessions and writes to a host with push disabled get the hidden 404.
7. A device reads `MobilePushSettingsSchema` with `GET /api/me/devices/current/push-token/:id/settings`, where `:id` is its registration ID. `PATCH` accepts `MobilePushSettingsPatchSchema` and returns the updated settings. All three types default to enabled. The settings routes return the hidden 404 for a disabled host, browser credentials, or an invalid, missing, or unowned registration.
8. After Android registers the background notification task and saves its registration ID on the phone, send `PATCH /api/me/devices/current/push-token/:id/delivery` with `MobilePushDeliverySchema`. A successful update returns 204. Registrations default to visible generic alerts. `androidHeadless: true` enables data-only delivery for that registration. The delivery endpoint uses the same hidden 404 rules as settings.

The server resolves the key's user and their current role and resource grants on every request. Bearer requests can write without a browser origin. Issuing a key requires an active browser session. If the host receives an Authorization header, it validates that credential directly. Expired or revoked credentials receive 401. Out-of-scope resources return 404.

### Desktop browser session

1. Send `POST /api/me/devices/web-session` with the device's bearer key and an empty body. The host returns `201` with `DesktopSessionCodeSchema`. Browser and single-user credentials get the hidden 404.
2. Navigate the desktop webview to `GET /api/desktop-session?code=<code>` on the same host. The code is valid for one use within 60 seconds. A successful response sets the standard browser session cookie and redirects to `/` with `303`. An unavailable code redirects to `/api/desktop-session/expired`, a plain sign-in expiry page.
3. Use the cookie for browser API requests. Retain the device key for native requests and future handoffs. Deleting the device key, including through `DELETE /api/me/devices/current`, revokes its linked browser sessions.

### Desktop computer connection

A native desktop app uses `GET /api/me/computers/connect` to upgrade with the same device bearer key. Send no cookie. Omit `Origin` or send the deployment's public origin. Use `UserComputerToServerSchema` and `UserComputerFromServerSchema` for text frames. Send `hello` first and wait for `hello-ack`. A ping result has `ok: true` and an `at` timestamp in Unix milliseconds. Messages are limited to 1 MiB. A fresh connection replaces an older socket for the same computer.

Linux desktops can include `systemInfo` in `hello` with OS and session labels, home directory, shell, login name, and configured XDG user directories. The server saves these facts on the authenticated device's computer row. When the computer is connected, the owner's eligible bot turns receive these facts and can resolve localized names such as Downloads to the configured path.

- `GET /api/me/computers` returns `UserComputerListSchema` for the current user.
- `DELETE /api/me/computers/:id` removes a computer and revokes its linked device key (204). Invalid, missing, and unowned IDs use the hidden 404.
- `GET /api/bots/:id/user-computer-grant` returns `UserComputerGrantSchema` for the current user. `PUT` accepts `{ enabled }` and returns the current grant. The grant defaults to off and is available to bot owners and members with access to an eligible bot.
- `PUT /api/bots/:id/user-computer-grant/commands` accepts `{ runWithoutAsking }` for the current user's own granted bot and returns the current grant. This preference defaults to false and resets when the grant is removed. Ineligible bots use the hidden 404.

Desktops that support commands send `commands: true` in `hello`. The host sends `command.run` with its confirmation decision and the bot name. Approval state and stdout/stderr share a single sequence and are acknowledged in order. The terminal frame is `exit`, `denied`, `cancelled`, or `error`. The desktop stops foreground commands on `cancel` or disconnect.

Desktop clients advertise `parity: true` for numbered reads, additional file tools, and background commands. Older clients continue to use byte reads and foreground commands. Numbered `files.read` responses carry the whole-file SHA-256 and line paging information. Find and search return bounded pages and continuation cursors. A successful background launch ends with `command.background`. The host adds the owning person and bot to background launch, output, and stop requests. An already launched background process can survive a dropped connection.


Both handoff routes use `Cache-Control: no-store` and `Referrer-Policy: no-referrer` and share the device sign-in request budget.

## Client endpoints and contracts

Use `GET /api/artifacts/uploads/config?limits=2` for the authenticated actor’s upload limit. A return value of `Number.MAX_SAFE_INTEGER` indicates that no configured byte cap applies, and `0` indicates that uploads are unavailable. The original config URL returns a limit compatible with older clients. Attachment sizes remain JSON numbers in the safe integer range. Downloads return a stream, and storage reserve failures for uploads return HTTP 507.


Run streams may include a `CUSTOM` event named `ownbot.provider_retry` with a value matching
`ProviderRetrySchema`. The optional attempt counts describe the provider's retry. Subsequent
text, reasoning, tool, or terminal frames clear the status for that run.

Current thread history can include `routineThread: true` for a chat used by a routine.
An active run can include `activeRun.source` of `routine` or `handoff` for its chat status, and `activeRun.startedAt`, the ISO time the host created the run, so a status timer keeps its count when the chat is shown again.

| Method and path | Contract |
| --- | --- |
| `GET /api/auth-config` | `AuthConfigResponseSchema` describes the host's auth mode, providers, and optional desktop capabilities. Desktop clients check for `desktop.webSession` and `desktop.computers` before sign-in. |
| `GET /api/me` | `MeResponseSchema` contains the authenticated user, role and time zone. |
| `GET /api/me/providers` | `WorkspaceProvidersSchema` lists the CLI catalog and the authenticated workspace’s provider access. The catalog includes providers that can be selected on a bot while access is unavailable. |
| `POST /api/me/devices/web-session` | Device bearer key and no body. Returns `DesktopSessionCodeSchema` (201). |
| `GET /api/desktop-session?code=<code>` | Query uses `DesktopSessionCodeSchema`. Sets the browser session cookie and redirects to `/` on success (303). |
| `GET /api/desktop-session/expired` | Plain-text sign-in expiry page (410). |
| `GET /api/bots`, `GET /api/bots/:id` | `BotsResponseSchema`, `BotResponseSchema`. `workspaceOwned` identifies bots owned by the signed-in person. The overview includes their `unreadChats` count for each bot. Its `activity.chats` lists each of the caller's chats with an open run or a run from the last minute (`ThreadRunActivitySchema`): the open run's `queued`, `retry`, `hasParts`, `handoff` and `source`, a pending question or approval, a failure, or `completedAt`. Feed each entry to client-core `chatMotionState` and the bot's entries to `botMotionState`. `running` and `lastFailure` remain for older clients. |
| `GET /api/connections/catalog?botId=<bot-id>` | `BotConnectionCatalogSchema` lists catalog logos for the actor's active connections granted to that bot. |
| `POST /api/remote-agents/test` | Send `RemoteAgentTestBodySchema` and parse `RemoteAgentTestResultSchema`. A successful response includes observed event types and may include the agent's `identity`: a plain-text `name` (at most 100 characters) and `description` (at most 1,000), with no control or bidirectional characters. To create an external agent bot, send that name and description in `POST /api/bots`, or use `remoteAgentProfile` from `@ownbot/client-core` for the `Agent at <host>` name when none is reported. |
| `GET /api/bots/:botId/threads`, `POST /api/bots/:botId/threads` | `ThreadsResponseSchema`, or `CreateThreadBodySchema` and `ThreadResponseSchema`. |
| `GET /api/threads`, `GET /api/threads/:id`, `GET /api/threads/:id/messages` | `ThreadPageSchema`, `ThreadResponseSchema`, and the history contracts in [thread-history.ts](src/thread-history.ts). |
| `GET /api/threads/:id/task-reports` | `ThreadTaskReportPageSchema`. History includes up to 100 reports in sequence order. If `taskReportsNextCursor` is present, pass it as `cursor` with the same `scope` to fetch older reports. Prepend each page and continue with `nextCursor` until it is `null`. |
| `POST /api/threads/:id/read-state` | Send `ThreadReadStateBodySchema` and parse `ThreadReadPositionSchema`. |
| `GET /api/channels/:id/read-state`, `POST /api/channels/:id/read-state` | Parse `ChannelReadPositionSchema`. POST uses `ReadThroughBodySchema` and advances through the latest message sequence the client displayed. A persisted change emits the existing `channel` hint to the owner. |
| `GET /api/channels/unread-count` | `UnreadChannelCountSchema` counts active groups with bot messages beyond their read position. |
| `GET /api/channels/:id/messages/:messageId` | `ChannelMessageSchema` for one message scoped to the signed-in person's group. |
| `GET /api/channels/:id/tasks?state=open\|stopped` | `ChannelTaskListSchema`. A running task can include `runStartedAt`, the ISO time the host created its run, so a live reply timer keeps its count when the group is shown again. |
| `GET /api/tasks?scope=active\|up_next\|resolved\|archived` | `TaskListSchema` includes the server-derived status, next step preview, and routine name when available. Each task can include `fileSummary` with up to three `files` in newest-first order and `total`, the number of distinct visible files produced by that task. Each file uses `AttachmentSchema` for its newest version from that task. Resolved and archived each return at most 50 tasks. |
| `POST /api/tasks`, `GET /api/tasks/:id` | Create with `{ text, botId, start }` from `CreateTaskInputSchema`. Set `start` to false to save the task for later. Both endpoints return `TaskDetailSchema`, including the execution thread ID and `originThreadId` when a bot delegated in response to a person in a private chat. |
| `POST /api/tasks/:id/actions` | Send `TaskActionInputSchema`. A successful action returns 204 and a conflicting action returns `409 task_conflict`. Pass the displayed `latestRunId` as `runId` on retry to target the failed run. The seen action records the latest activity timestamp the client displayed. |
| `POST /api/agents/:botId/runs` | `RunSubmissionSchema`. The response is AG-UI SSE. |
| `GET /api/threads/:id/events?runId=…` | AG-UI SSE. Reconnect with the thread, optional run ID and optional sequence cursor in `after` or `Last-Event-ID`, validated by `RunCursorSchema`. For a named run, send `Last-Event-ID` without `after` to continue an existing reducer from its applied sequence. Use `after` when rebuilding the run from its start. |
| `GET /api/events` | Authenticated SSE change hints. On `ready`, refresh loaded views. Parse `changed` with `ChangeEventSchema`. A thread hint carries `{"topic":"thread","id":"<thread UUID>"}` to its owner for durable history changes. Refresh the thread history, chat lists, and bot counts. A read or unread mark sends only `{"topic":"thread-read","id":"<thread UUID>","position":{...}}` (or `channel-read` for a group) to the reader: set the unread state from `position` and refresh unread counts, not content. Ignore topics you do not know; older clients drop read hints and catch up on the next `ready`. On `{"topic":"tasks"}`, refresh task lists and details. |
| `POST /api/threads/:threadId/runs/:runId/stop` | `StopRunResponseSchema`. |
| `GET /api/approvals/inbox`, `POST /api/approvals/inbox/:interruptId/answer` | `ApprovalInboxSchema`, `AnswerApprovalBodySchema`, and an answer acknowledgement with `threadId` and `runId`. Pending named provider tools include `provider` and `providerTool`. |
| `GET /api/bots/:botId/policy-rules`, `POST /api/bots/:botId/policy-rules`, `DELETE /api/bots/:botId/policy-rules/:ruleId` | Use `AllowRulesResponseSchema` to list rules and `AllowToolBodySchema` to save one. For `run_agent_tool`, send the pending `interruptId` and the `providerTool` qualifier object. Saved rules expose the qualifier in `match.providerTool`. Deletion returns 204. |
| `GET /api/vault/requests`, `POST /api/vault/requests/:interruptId/answer` | `SecretRequestsResponseSchema` lists protected chat requests. Send `AnswerSecretBodySchema` in a dedicated HTTPS request. A successful answer returns 204. An unavailable request returns 404. Clients without protected input can omit these endpoints. |
| `GET /api/vault`, `PATCH /api/vault/keys/:id`, `DELETE /api/vault/keys/:id` | `VaultResponseSchema` contains credential metadata only. `VaultApiKeyUpdateSchema` replaces a key value or changes its bot grants. Updates and deletion return 204. |
| `GET /api/usage` | `UsageQuerySchema` and `UsageResponseSchema`. Pass `provider` to limit the authenticated user's summary to calls recorded for that CLI. |
| `GET /api/provider-settings`, `PATCH /api/provider-settings/:id/native-tools` | Only the host owner receives the `nativeTools` map of saved overrides in `ProviderSettingsSchema` or can change a provider with `ProviderNativeToolPreferenceSchema`. An absent override means `native_on` for Claude and `ownbot_only` for other providers. |
| `POST /api/provider-settings/:id`, `GET /api/provider-settings/:id/models` | Send `{ "action": "refresh_models" }` using `ProviderCommandSchema` as the owner to invalidate the saved model list. The command returns `ProviderSettingSchema`. Read the list again with `ProviderModelsSchema`. |
| `GET /api/bots/:botId/sandbox/activity` | `ComputerActivitySchema`. Each recent shell activity includes the command when recorded, its status and the end of its recorded output. |
| `GET /api/bots/:botId/sandbox/screen/status?desktop=1` | `ComputerScreenStatusSchema` includes `desktopAttached`. Omit the query parameter to receive `ComputerPanelStatusSchema`. |
| `POST /api/bots/:botId/sandbox/screen/view?ifAttached=1` | `ConditionalScreenSessionSchema` returns a view session when the desktop is attached and `null` when it is off or unreachable. Use this form for automatic viewing, refreshes, and reconnects. An explicit `POST` to `/view` without the query parameter can start the desktop and returns `ScreenSessionSchema`. |
| `GET /api/routines`, `POST /api/routines/:id/run` | Routine contracts in [schedules.ts](src/schedules.ts). |
| `POST /api/me/leave` | A signed-in member or administrator leaves the host. A 204 revokes their browser sessions and device keys, stops their automations and retains their data. The owner is protected. |
| `POST /api/admin/people/:personId/revoke`, `POST /api/admin/people/:personId/restore` | Host management operations return 204. Restore permits a new sign-in. Prior keys, sessions, approvals and automation remain revoked. |

When revoke or leave returns 503 with `OffboardingCleanupPendingSchema`, the deny has committed. A host manager can retry revoke to finish local cleanup. Restore returns the same response if it cannot complete that cleanup.

Both chat lists include `unread` on each thread. Current chat history supplies `readPosition`. Send `{"action":"read","seq":<displayed sequence>}` once that position is visible. The server advances the read position monotonically and returns 400 for a sequence beyond the latest available position. To leave a reminder, send `{"action":"unread"}`. A later open can acknowledge that marker. Either action preserves the chat's list order.

The all-chats list at `GET /api/threads` returns a server `syncedAt` timestamp. Pass it as `changedSince` to receive threads whose last activity is strictly newer. Follow `nextCursor` with the same `changedSince` until the final page, then retain the first delta page's `syncedAt` for the next sync. A delta can include an archived thread so the inbox can remove it. Older hosts omit `syncedAt`.

Thread history can include `taskReports`. Render these host-written events at their `afterMessageId` anchor and link to the task by `taskId`. The reported status is the state at the time of the report. Fetch task detail for live status and actions.

Each entry in `skillLearning.questions` includes an ISO creation timestamp in `createdAt`. Like mailbox deliveries, skill questions appear in the history scope that contains their creation time.

An assistant history entry can list `subagents` anchored to its tool calls by `parentToolCallId`. The optional `description` and textual `result` carry the subagent's assignment and result when available. For external model failures, live and replayed `RUN_ERROR` events still use the host code `remote` and carry a fixed host message.

A scheduled task continuation shows `working` while idle unless a pending request gives it `needs_input` status. `TaskSchema` includes optional nullable `continueAt` and `continueNote` fields for the scheduled time and next-step note. Send the `continue` task action to make a pending wake-up due immediately or `stop` to cancel it when no run is live. The governed `task_continue` tool uses `TaskContinueInputSchema` and a `task.continue` background job admits the next turn.

## Chat files

| Method and path | Contract |
| --- | --- |
| `GET /api/artifacts` | `ArtifactListQuerySchema` accepts `limit` (1–100, default 60), `cursor` (UUID), `botId` (UUID), and `madeByBots` (`true` to exclude chat uploads, default `false`). Parse `ArtifactListSchema` and pass `nextCursor` as `cursor` for the next page. A null cursor marks the last page. Results contain the newest version of each file, newest first, and exclude chat HTML pages and pending uploads. Members see their own files for bots they can access. |
| `GET /api/artifacts/uploads/config` | `ChatUploadConfigSchema` gives the allowed bytes per file. Zero means upload storage is unavailable. |
| `PUT /api/artifacts/uploads/:botId/:uploadId` | Send one raw file with a percent-encoded name in `X-OwnBot-File-Name`. The server assigns the media type and stores unrecognized formats as `application/octet-stream`. Parse the response with `AttachmentSchema`. Choose a UUID for each upload and reuse it for retries. |
| `DELETE /api/artifacts/uploads/:botId/:uploadId` | Remove an upload that is still unused. A successful removal returns 204. |
| `GET /api/artifacts/:id/content` | Download an owned file. Use `?inline=1` to display supported media inline. |
| `GET /api/artifacts/:id/content?preview=1` | Read a bounded preview stream with metadata validated by `FilePreviewHeadersSchema`. ZIP-based `.xlsx`, `.xlsm`, `.docx`, and `.pptx` files have a 16 MiB cap and use their Office MIME types. Recognized `.svg` images stream as `image/svg+xml` with the media cap. HTML source uses `text/plain`. |

Send up to ten artifact IDs in `forwardedProps.runConfig.artifactIds` on a run submission. They apply to the latest user message, which may have empty text. Submit the same list in `artifactIds` with `EnqueueChatMessageSchema` when queueing a follow-up. The host checks that the files belong to the sender and are scoped to the bot. History returns the name, media type, and size recorded at upload. Queued messages carrying files start a fresh turn.

An invalid filename or invalid content for a recognized format receives 400. A file over the byte limit receives 413. The host returns 404 for unknown IDs or files outside the caller’s scope. It returns 429 when the account already has four uploads in progress.

## Protected API keys

With `OWNBOT_SECRETS_KEY` configured, ask a bot to connect an API. The chat card names the HTTPS origin and stores the supplied key for that bot. In **Settings → Vault**, replace the value, grant other bots access, or delete it. Saved values are never returned. Origin strings use canonical host spelling with the non-default port when present.

The bot calls `secret_request` by reference name with an HTTPS URL at the saved origin. Every method asks for approval by default. **Always allow this key** applies to that bot, name, and origin. Replacing a key or changing its bots invalidates pending approvals. Requests reject redirects and private network destinations. The destination receives the key in the configured authentication header. OwnBot masks supported echoes in the response before returning it to the bot.

## Rich UI

The [A2UI contracts](src/a2ui.ts) validate stored surfaces, previews, and Button actions. Use `ui_show` with `{"help":true}` for catalog fields and examples. The optional `width` is `normal`, `wide` for the chat column, or `full` for the available chat pane.

Set `theme: {"primaryColor":"#336699"}` on a template or composition. Native surfaces put the same object on `createSurface.theme`. Colors use six-digit hex. Text, Icon, Badge, Button, Link, Progress, and new components with accents accept `color`. Card accepts `background`.

| Components | Fields and behavior |
| --- | --- |
| Toggle | Bind a boolean `value`. Choose `switch`, `pill`, `square`, `button`, or `checkbox` and size `sm`, `md`, or `lg`. Add an optional label and on/off icons. |
| SegmentedControl | Bind a string `value` to one of 2–6 options with a label and optional icon. Variants are `pill`, `underline`, and `boxed`. |
| Rating | Choose `star`, `heart`, `circle`, or `thumb`. Bind a numeric `value` from zero to `max` (1–10, default 5). Use `allowHalf` for half steps or `readOnly` for display ratings that can also use a literal number. |
| RadioCards | Choose 1–4 columns for 1–12 options. Options have a value and label, with optional description, icon, and `imageUrl` or `artifactId`. Bind a string or a string array when `multiSelect` is true. |
| ColorPicker | Bind a hex `value`, supply up to 16 hex `swatches`, and set `allowCustom` to enable custom colors. |
| Modal and Popover | Reference `trigger` and `content` component IDs. A Text or Icon trigger supplies the launcher label or icon. |
| Accordion, Carousel, Tooltip | Accordion takes 1–20 `{title, child}` items and optional `allowMultiple` and zero-based `defaultOpen` indices. Carousel pages through `children` with 1–4 `itemsPerView` and optional dots. Tooltip adds short text to a child. |
| Avatar and AvatarGroup | Avatar takes a name, size `sm`, `md`, or `lg`, and shape `circle`, `rounded`, or `square`. It can show an image URL or artifact and an optional online, away, busy, or offline status. AvatarGroup shows up to `max` of its 20 avatar items. |
| Timeline, ProgressRing, Countdown | Timeline lays out up to 50 titled items with optional times, text, icons and colors. ProgressRing accepts a bound or literal 0–100 value, a label, size preset or 32–320, and optional thickness (1–16). Countdown uses a timezone-qualified ISO datetime and format `dhms`, `hms`, or `compact`, with optional label and finished text. |
| Quote, Callout, TagGroup | Quote can add an author and source link to text. Callout adds an optional title and icon. TagGroup wraps up to 30 labeled tags with optional per-tag colors. |
| Breadcrumb and Menu | Breadcrumb shows up to 8 items. Menu shows up to 20 items and accepts descriptions and icons. Each item has a label and can open a URL or send a Button-shaped `action.event`. Action names must be distinct within the component. |
| Model3D | Show a binary glTF 2.0 (`.glb`) model from an HTTPS `url` or an authorized `artifactId`, with `alt` text. Optional `autoRotate` (off for reduced motion), `cameraControls` (default true), `background` hex color, and `height` `small`, `medium`, or `large`. The host downloads URLs like other media (50 MiB). Compressed meshes (Draco, meshopt, KTX2) are not supported. The web client renders the model; the mobile app shows its description and source link. |
| Table and List | Set `pageSize` (1–1000) for client-side page controls. |

The `flow` template and the composed `Flow` block take a title, unique node IDs, and directed edges between existing nodes. Use `top-down` (the default) or `left-to-right` for the layout. Steps items can include a display-ready `time` alongside their status. The composed `ImageGallery` block takes a title and up to ten items with an authorized image `artifactId` or an HTTPS `url`, alt text, and a caption. Each may have a `source` link, which is a citation the viewer can open. File URLs in the A2UI catalog are resolved by the bot’s computer. For bound and repeated components, the committed surface carries a host-generated `resolvedMedia` list of `{kind, url, artifactId}` entries alongside the model. Render the authorized artifact after resolving the media binding and keep the declared URL as an openable source link. See the [download limits](../../docs/computers.md#linked-media-in-chat).

### Device-local interactivity

Set a Button's action to `{"functionCall":{"call":"toggle","args":{"path":"/showDetails"}}}` to update the visual on the viewer's device. Use `action.event` for an explicit submission to the bot. Event context takes the committed defaults and any selected, valid form values shown at submission.

Pass a function call directly as a display value. For example, set Text's `text` to `{"call":"formatNumber","args":{"value":{"path":"/total"},"digits":2}}`. The viewer's locale controls formatting. Computed values are supported on Text and Code text, Progress labels and values, Badge labels, Alert titles and text, Collapsible titles, Code language, Image alt text, Link labels, and AudioPlayer descriptions.

| Functions | Named arguments |
| --- | --- |
| `setValue`, `appendValue` | `path`, `value` |
| `toggle` | `path` to a boolean |
| `increment` | `path` to a number, `by`, optional `min` and `max` |
| `removeIndex` | `path` to an array, zero-based `index` |
| `add`, `subtract`, `multiply`, `divide`, `min`, `max`, `equals`, `greaterThan`, `lessThan`, `and`, `or` | `a`, `b` |
| `round`, `formatNumber` | `value`, `digits` (optional for `formatNumber`, 0–20) |
| `formatCurrency` | `value`, three-letter uppercase ISO currency code in `currency` |
| `concat` | `values` array of scalar inputs |
| `if` | `condition` boolean, `then`, `else` |
| `not` | `value` boolean |
| `length`, `sum` | `path` to an array, optional `field` key for summing array records |

Use JSON literals, `{"path":"/field"}` bindings, or nested value calls as inputs. Model paths use safe JSON Pointers, with absolute action targets and relative read bindings available in repeated items. A call may include the v0.9 `returnType` metadata. A surface accepts up to six function levels and 200 calls. Invalid or missing inputs and division by zero yield empty output. Numeric functions accept numeric TextField drafts.

Local actions only change the device's model. Display-only repeated lists can read that model for filtering and revealing more items. Launched links, media sources, and Custom block data use the committed model. Compatible local action changes and unsent form edits survive when their component IDs and bindings stay stable. See `ui_show` help under `local` for a tip calculator and filter example.

### Update a visual

Use `ui_update` with the latest `surfaceId` and `expectedRevision`. In a composition, `componentUpdates` applies `{ "op": "set", "component": { … } }` or `{ "op": "remove", "id": "…" }` in order. `dataUpdates` takes an absolute JSON Pointer in `path` and an optional `op`. Set is the default and takes a `value`. Append takes an array of items in `value` and targets an existing array. Remove takes just `path` and `op` and deletes an existing key or array item. Template paths start with `/data`. Full `components` or `data` replacements apply before their patches. The host validates the complete result before publishing a revision.

A `Custom` component takes a `title` and up to 64 KiB of `html` with inline CSS and scripts. Up to eight instances can appear in a surface. The page runs in the `html_render` sandbox with the same Remote files in pages setting. Give repeated instances different `data` using a relative binding such as `{"path":"label"}` inside a collection.

In the document, `window.ownbot.getData()` and `getValue()` return the latest values. Subscribe with `window.ownbot.onChange((data, value, editable) => { … })` to receive the initial state and subsequent updates. It returns an unsubscribe function. With `editable` true, call `window.ownbot.setValue(value)` to propose up to 8 KiB of safe JSON for the optional absolute `value` binding. The helper returns whether it posted the edit. The subscription receives the value once the host accepts it. Place a catalog Button outside the frame and reference that binding in its action context to submit the value.

`html_render` pages and Custom blocks inherit the live chat theme, and their own CSS can override the defaults. Call `window.ownbot.suggestReply(text)` inside a click handler to offer 1 to 2000 characters of plain text once per second. An empty composer receives focus and the draft. The person can edit and send it. To replace your `html_render` page in the same thread, pass `replace: { surfaceId, expectedRevision }` from the latest receipt along with the new page content.

`FollowUpChips` is a catalog component with one to three `items`. Each item has a short `label` for the button and plain-text `reply` for the composer. Selecting a chip fills an empty draft for the person to edit and send. A `Button` with a `functionCall` updates local view state. A `Button` with an `event` submits a scoped `a2ui_action`. Only the edits bound by that event are included. Stable component IDs and bindings keep compatible unsent edits through revisions.

Providers that stream tool arguments can send transient `ownbot.surface-preview` building snapshots with a `page` containing partial `html` and optional `title` and `summary`. Web and mobile previews use the bot's Remote files in pages setting and display the HTML with scripts disabled. The saved page takes over the same chat slot when it loads.

## Plans

A bot's step plan travels as an AG-UI `ACTIVITY_SNAPSHOT` with `activityType: "PLAN"`. The [plan contract](src/plan.ts) validates `{ steps: [{ title, status }] }`. Each snapshot replaces the last one with the same `messageId`. Codex, ACP, and Muse plan updates and Claude's `TodoWrite` list become this activity. Thread history returns the latest plan of a run as `plan` on its first assistant message. Clients render it from the `agui-activity/PLAN` data part.

## Work on contracts

[src/index.ts](src/index.ts) exports the shared schemas and types. The [events](src/events.ts), [bots](src/bots.ts), [sandbox](src/sandbox.ts), and [policy](src/policy.ts) modules are starting points for their wire surfaces. The package has no runtime configuration or pnpm scripts.

```bash
pnpm exec vitest run packages/contracts/src apps/server/src/architecture-boundary.test.ts
pnpm typecheck
```

Test the producer and consumer when changing a contract. See [Architecture](../../docs/overview.md#read-run-events-and-change-notifications) for the two SSE streams.
## Voice

Signed-in members can read `GET /api/voice/status`. To transcribe, send `POST /api/voice/:botId/transcribe` with `Content-Type: audio/wav` and canonical 44-byte-header PCM WAV (16-bit mono, 16 kHz, at most 30 seconds). The response is `{ text }`. To synthesize one utterance of up to 2,000 characters, send `{ text }` as JSON to `POST /api/voice/:botId/speak`. A successful response contains audio. Both routes accept an optional `threadId` query parameter for a stored chat and check access to the bot and supplied thread.

A run submission can set `forwardedProps.runConfig.voice` to `true`. The flag applies to its latest user message. The thread queue accepts the same flag as an optional `voice` field and dispatches the message in a fresh turn. Stored voice messages can carry `voice: true` in thread history.

## Worker status

`GET /api/worker-status` can include `draining: "backup" | "update"` while the host is waiting for active runs to finish or performing maintenance. Clients can use it to explain why a submitted message is waiting. The response omits `draining` when the host drain is absent or expired.


## Desktop app actions

The `computer_act` action `{ "kind": "open_app", "app": "writer", "path": "/workspace/report.docx" }` opens a viewing copy in Writer. The [catalog](src/desktop-apps.json) also provides `browser`, `files`, `editor`, `calc`, and `impress`. Only document apps accept the optional workspace path. The broker transfers that file within the signed action's size, storage, and time limits.

## Paired computer screen access

The desktop screen relay advertises `screen: true` in its hello. The host supplies the authorized run ID for `screen.capture` and `screen.input` and includes local approval metadata with input and capture, so a multi-monitor capture can start control. Captures send acknowledged `screen.image.chunk` frames followed by `screen.image` with the PNG byte count and both screenshot and screen dimensions. Input may send acknowledged `screen.session` waiting and active frames before its terminal result. The run can observe the session ending with `screen.watch` and close it with `screen.end`.

Desktops that implement the window protocol also advertise `windows: true`. The host sends `windows.list` or `windows.activate` with the same run ID and approval metadata as screen input. Both use the acknowledged `screen.session` handshake. The terminal `windows.list` frame contains up to 100 windows, and `windows.activate` echoes the activated window ID.

`screen.capture` accepts an optional integer `maxSize` from 640 to 1568 pixels. The desktop defaults to 1280 and preserves the aspect ratio without upscaling. An optional `region` with integer `x`, `y`, `width`, and `height` must fit within the latest full screenshot for the run. The desktop crops the native-resolution capture before resizing it. The `screen.image` reply for a crop adds `region.bounds` with the requested rectangle and `region.fullWidth` and `region.fullHeight` with the reference dimensions.

Coordinate input uses integer pixels in the latest full screenshot. A crop leaves that reference in place. For crop pixel `(u, v)`, use `x = bounds.x + floor(u * bounds.width / width)` and `y = bounds.y + floor(v * bounds.height / height)`, where `width` and `height` are the crop image dimensions. Capture a new full screenshot before cropping again if the display resolution changes.

Desktops that implement app controls advertise `uiTree: true`. The host supplies the authorized run ID with `screen.ui_tree`. The request takes an optional window `id` or an opaque `cursor`. With both omitted the desktop reads the active window. The terminal frame carries `snapshot`, up to 200 `nodes`, `nextCursor` (null at the end), and `truncated` when the desktop reached a traversal limit. Bounds are in desktop screen coordinates and may be null. The request requires the desktop's local opt-in and can return `ui_tree_off`.

The `screen.input` kinds `click_element` and `set_value` take opaque `element` and `snapshot` IDs. The latter also takes `text`. Both use the screen grant and acknowledged session handshake. A `ui_stale` error calls for a fresh tree. A `password_entry` error ends control when a text action targets an exposed password field.

A session can report `user_takeover_unavailable` when the compositor lacks idle notifications. Portal refusal and unavailability report `portal_denied` and `portal_unavailable`. Pending input reports `user_took_over` when the person takes control.

## Personal provider accounts

`GET /api/me/providers` includes the current actor's personal connection status when the provider supports personal sign-in on the host. Send `POST /api/me/providers/:provider/login` to begin or resume sign-in, and poll `GET /api/me/providers/:provider/login/:flowId` for the provider challenge. Send `{ nonce, code }` for a paste-code challenge or `{ nonce, key }` for a key challenge by posting to the flow's `/answer` endpoint. A key challenge with `named: true` expects `NAME=value`. A flow belongs to one browser session or device and expires after ten minutes. Use `POST` on the flow's `/cancel` endpoint or the provider's `/disconnect` endpoint to end access. Responses in this API use `Cache-Control: private, no-store`.

Read `GET /api/me/providers/:provider/models` for the personal account's model catalog and `GET /api/me/providers/:provider/usage` for the usage windows reported by that account's CLI. Both require a ready personal account.
### Gateway subscription sign-in

For supported providers, `GET /api/me/providers` includes `gatewaySignIn` with `canConnect` and a state of `connecting`, `ready`, or `needs_reconnect`. The owner and members can manage their own accounts.

Send `POST /api/me/providers/:provider/gateway/login` to start or resume sign-in. Codex and Kimi device challenges include a verification URL, user code, expiry, and `pollAfterMs`. Send `POST` to the flow's `/login/:flowId/poll` path after that delay. For a Claude setup-token or Mistral API key challenge, use the returned RSA-OAEP SHA-256 public key to wrap a fresh AES-GCM key, encrypt the credential with a fresh 12-byte IV and `gatewaySignInAnswerContext(flowId, nonce)` as additional data, and post the base64 fields and nonce in `GatewaySignInAnswerSchema` to `/login/:flowId/answer`. Each nonce can be used once.

Use `POST` on the gateway flow's `/login/:flowId/cancel` or the gateway account's `/disconnect` path to end access. Both return 204. Invalid, unknown, or unauthorized flow IDs return `404 {"error":"not_found"}`. Responses use `Cache-Control: private, no-store`.

### Owner-shared provider access

With the model gateway enabled, `GET /api/admin/people` includes `ownerProviders` for the owner. The owner can set access with `PUT /api/admin/people/:personId/owner-providers/:provider` using `OwnerProviderGrantBodySchema`, or revoke it with `DELETE` on the same path. Both operations return 204. `GET /api/me/providers` reports the member's access mode and `ownerUsage` when granted. Usage includes the daily and concurrent run counts, optional limits, and the daily reset time. The grant body, `ownerProviders` and `ownerUsage` carry a `model` ID or `null` for the provider default. On grant updates, omitting `model` keeps its previous value. A run that uses the grant takes its model from the grant. The server ignores member model overrides for bots and routines that use the grant.

Copilot and Antigravity owner grants accept `owner_api_key`. Their Team-key access uses the existing shared-provider settings and quota endpoints. Both kinds of quota accept `dailyTokenLimit` (1–2,147,483,647 tokens) and `dailyCostLimitUsd` ($0.01–$10,000). Pass `null` for unlimited. Omitting either field on a write keeps its current setting, which defaults to unlimited. Usage responses include `dailyTokens`, the sum of reported input and output tokens, and `dailyCostUsd`, the sum of known USD costs or `null` when none were reported. Daily usage resets at midnight UTC.

The owner reads or sets the default member Web access permission with `GET` or `PUT /api/admin/host/member-web-access`. For one member, use `GET` or `PUT /api/admin/people/:personId/web-access`. The setting shape is `{ allowed: boolean }` and writes return 204. A global write replaces per-member settings. The owner reads recent host and time records with `GET /api/admin/people/:personId/web-visits`. A granted member uses `PATCH /api/bots/:botId/sandbox/egress` with `{ webAccess: boolean }` for their own bot. The sandbox egress response includes `maySetWebAccess` for private member bots.


### Team provider quotas

Members receive `access: "shared"` for a Team-key provider in `GET /api/me/providers`, with `sharedUsage` when a quota is set. Owners can include shared usage in the People response with `GET /api/admin/people?teamQuotas=1`. To set limits, send `PUT /api/admin/people/:personId/team-providers/:provider/quota` with `dailyRunLimit` and `concurrentRunLimit` and optional `dailyTokenLimit` and `dailyCostLimitUsd`. Each field accepts `null` for unlimited use.
