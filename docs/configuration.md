# Configuration

Copy the [development template](../.env.example) to `.env` at the checkout root. Exported environment variables take precedence. The API, worker, and Drizzle fall back to `apps/server/.env` when the root file is absent. Vite reads `PORT` to find the API. The supervisor reads `SUPERVISOR_*` and `SANDBOX_SCREEN_KEY` from the root, then fills missing settings from `apps/supervisor/.env`.

The tables distinguish values supplied by the template from fallbacks in code. Restart affected processes after making changes. Keep `.env` private. Use the [Compose template](../infra/compose/.env.example) for production and check which optional settings the Compose files forward to each service.

## Connect Postgres and store files

| Variable | Default | Accepted values and effect |
| --- | --- | --- |
| `DATABASE_URL` | Required. Development template uses `postgres://postgres:postgres@localhost:5432/ownbot_dev`. | Postgres connection URL. Give the API, worker, and migration command the same database. See [development setup](development.md#start-the-stack) for database creation. |
| `DB_POOL_MAX` | `10` | Positive integer. DML connections per API, worker, or model gateway process. |
| `DB_POOL_CHECKOUT_TIMEOUT_MS` | `10000` | Milliseconds a DML query or transaction may wait for a pool slot. Use a whole number from 1 to 2147483647. |
| `REALTIME_DATABASE_URL` | `DATABASE_URL` | Direct or session-capable Postgres URL for LISTEN. It must point to the same database. |
| `PORT` | `3000` | API listener port. Vite uses the same value to proxy `/api`. |
| `OWNBOT_COMPUTER_API_URL` | `http://127.0.0.1:<PORT>` | Worker address for the API that handles desktop computer requests. Production Compose uses the private Caddy listener at `http://caddy:8080`. Keep the internal route off the public proxy. Both processes use the same `OWNBOT_SECRETS_KEY` to authenticate requests. |
| `LIMIT_STORE` | `postgres` | Shares authenticated member request counters and SSE leases across APIs using the same database. Supports `postgres`. |
| `USER_DEVICE_FORWARD_ORIGIN` | Unset | Per-API HTTP(S) origin with a loopback or private IP literal and an optional port. It must lead directly to this API instance over the private network. |
| `USER_DEVICE_FORWARD_SECRET` | Unset | Shared forwarding secret of at least 32 characters. Set the same value on every API when using forwarding. |
| `ARTIFACT_STORE` | `local` | `local` uses a writable directory. `s3` uses a shared S3-compatible bucket and permits concurrent APIs. Use the same backend and bucket across the deployment. |
| `ARTIFACTS_DIR` | `data/artifacts` relative to the checkout | Directory shared by API and worker in local mode. Compose mounts a shared volume. |
| `S3_ENDPOINT` | Required in S3 mode | HTTP(S) endpoint URL without credentials, query string, or fragment. Use HTTPS or an encrypted private network across hosts. |
| `S3_BUCKET` | Required in S3 mode | Existing private bucket. The key needs read, write, list, and delete access, including multipart uploads. |
| `S3_REGION` | `us-east-1` | Signing region. Use `garage` with the bundled Garage profile. |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | Required in S3 mode | Key credentials from the protected process environment. |
| `S3_PATH_STYLE` | `false` | Set to `true` with the bundled Garage profile to address the bucket in the request path. |
| `ARTIFACT_MAX_BYTES` | Unset | Optional positive byte limit for each artifact upload or bot attachment. Unset leaves the operator cap disabled. |
| `MEMBER_FILE_MAX_BYTES` | `26214400` | Byte limit per artifact for invited members and runs on their behalf. Use `0` to disable the member limit. The owner uses the operator cap if configured. |
| `FILE_FREE_SPACE_RESERVE_BYTES` | `5368709120` | Minimum free bytes to retain on local artifact and computer storage. Apply the same setting to the API, worker, and supervisor. Use `0` to disable the reserve. Manage S3 capacity and quotas at the bucket. |
| `OWNBOT_SECRETS_KEY` | Unset | Stable passphrase with at least 32 characters after trimming. Protects stored secrets. Generate with `openssl rand -base64 32`. Keep the original with your backups. A missing or different key can prevent startup once secrets have been stored. |
| `AUDIT_RETENTION_DAYS` | Unset or blank keeps audit events indefinitely. | Set a whole number from 1 to 36500 in the worker environment. Each day is 24 hours. The worker removes expired events in bounded batches. See [Audit retention](self-hosting.md#retain-audit-events). |
| `EVENT_DELTA_RETENTION_DAYS` | Unset or blank disables text delta compaction. | Set a whole number from 1 to 36500 in the worker environment to combine adjacent text deltas from completed runs older than that many days. Full message text and replay cursor positions are preserved. |
| `ROUTINE_DIGEST_UTC_HOUR` | `8` (08:00 UTC). | Set a whole hour from 0 to 23 in the worker environment. Routines that report a digest appear in a single daily notification per bot. |
| `LOG_COLOR` | Auto | `on` forces colored level names and `off` disables colors. Otherwise colors depend on whether stdout is a terminal. Compose sets `off`. |

A checkout that waits at least one second can emit a `db.pool.saturated` warning with the pool limit, active slots, and queued checkouts. The pool reports at most once every 10 seconds while there is contention. Provider transactions that can hold a connection during external work share at most half the pool, rounded down, with a minimum of one slot. Their admission queue waits up to 60 seconds.

Production Compose derives each API's forwarding origin from its address on `OWNBOT_APP_SUBNET`. It uses `USER_DEVICE_FORWARD_SECRET` if set, otherwise `OWNBOT_SECRETS_KEY`. For other deployments, leave forwarding unset for one API or supply both forwarding settings to each API replica. Configure each origin to reach its instance directly. If the API binds to loopback, a private reverse proxy can expose its forwarding endpoint to peers while keeping `/internal/computers/forward` off the public proxy. Use HTTPS or an encrypted private network when forwarding across hosts. Desktops advertise a route when they connect. If a command times out during forwarding, verify its result before issuing it again.

The shared limits allow 30 sends per member per minute, eight concurrent run streams per member, and four concurrent change-feed streams per member. An API that stops renewing its SSE leases releases its slots within 75 seconds.

S3 artifacts use `artifacts/<user UUID>/<server-issued UUID>` object keys. Postgres holds the bot and thread associations, byte count, and SHA-256. The S3 backend streams multipart uploads in 16 MiB parts up to the service limit of 10,000 parts. See [Run Garage for artifact storage](../infra/compose/README.md#run-garage-for-artifact-storage) for provisioning.

## Size the production Compose stack

| Variable | Default | Effect |
| --- | --- | --- |
| `OWNBOT_API_REPLICAS` | `1` | API replica count. Counts above one require `ARTIFACT_STORE=s3`. |
| `OWNBOT_WORKER_REPLICAS` | `1` | Worker replica count. |
| `OWNBOT_API_MEMORY_LIMIT`, `OWNBOT_WORKER_MEMORY_LIMIT` | `0` | Per-container Compose memory limits. Zero leaves the limit unset. |
| `OWNBOT_POSTGRES_MEMORY_LIMIT` | `1g` | Memory limit for bundled Postgres. |
| `OWNBOT_POSTGRES_MAX_CONNECTIONS` | `100` | Bundled Postgres `max_connections`. |
| `OWNBOT_APP_SUBNET`, `OWNBOT_EDGE_IP`, `OWNBOT_EDGE_GATEWAY` | `172.30.92.0/24`, `172.30.92.10`, `172.30.92.1` | Private IPv4 subnet, trusted Caddy address, and bridge gateway. Use an unused private subnet and change the three values together. |

Keep the replica count times `DB_POOL_MAX` within Postgres `max_connections`, with room for LISTEN, Graphile, health probes, migrations, administrative access, and the rolling-update surge. See the [capacity budget in the Compose runbook](../infra/compose/README.md#scale-api-and-worker-replicas).

## Configure sign-in

| Variable | Default | Accepted values and effect |
| --- | --- | --- |
| `OWNBOT_SINGLE_USER` | Unset. Development template sets `true`. | Exact `true` allows one fixed development user when no identity provider is configured. Public origins and production reject it as a sign-in mode. |
| `BETTER_AUTH_SECRET` | Unset | Secret of at least 32 characters, required with provider sign-in. Signs sessions and protects provider tokens. |
| `BETTER_AUTH_URL` | Unset | Browser-facing HTTP(S) URL for sign-in. Production requires an HTTPS origin. |
| `INITIAL_ADMIN_EMAILS` | Unset | Comma-separated list. The first address bootstraps the owner after verified sign-in. Other entries do not replace invitations. |
| `SIGNIN_ALLOWED_EMAIL_DOMAINS` | Unset | Optional comma-separated list of exact email domains. With Microsoft sign-in, use a tenant tied to your directory when this restriction is enabled. |
| `TRUSTED_ORIGINS` | Derived | Comma-separated HTTP(S) origins. Overrides the default for browser writes. Provider mode defaults to the auth origin and adds the Vite origins for local development. Single-user mode defaults to the Vite origins and the public app origin when set. |
| `OWNBOT_PUBLIC_URL` | Unset. Development template sets `http://localhost:5173/`. | Browser-facing HTTP(S) URL for notification links, device transport checks, and single-user origin checks. Device transport falls back to `BETTER_AUTH_URL`. Omit credentials, query, and fragment. |
| `TRUSTED_PROXIES` | `127.0.0.1,::1` | IP addresses or CIDR ranges, separated by commas, of proxies that may report the visitor’s address. Set `none` to use the connecting address. Production Compose defaults to the bundled Caddy bridge address. List only proxies you control, because a trusted peer can choose the address used for request limits. |
| `CLIENT_IP_HEADER` | `x-forwarded-for` | Header the trusted proxies use for the visitor’s address. |
| `AUTH_RATE_LIMIT_ENABLED` | On in production, otherwise off | `true` or `false`. Limits repeated sign-in requests. The production Compose file always uses the default. |
| `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET` | Unset | Set both to enable Google sign-in. |
| `MICROSOFT_OAUTH_CLIENT_ID`, `MICROSOFT_OAUTH_CLIENT_SECRET` | Unset | Set both to enable Microsoft sign-in. |
| `MICROSOFT_OAUTH_TENANT_ID` | `common` | Microsoft tenant identifier. Use your organization’s directory GUID to restrict sign-in to that directory. |
| `OKTA_OAUTH_CLIENT_ID`, `OKTA_OAUTH_CLIENT_SECRET` | Unset | Set both with the Okta issuer to enable Okta sign-in. |
| `OKTA_OAUTH_ISSUER` | Unset | HTTP(S) issuer URL, such as `https://identity.example.com/oauth2/default`. |
| `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | Unset | Set both with the issuer to enable generic OpenID Connect. |
| `OIDC_ISSUER` | Unset | HTTP(S) issuer URL used for discovery. |
| `OIDC_NAME` | `Single sign-on` | Display label for the generic OpenID Connect provider. |

See [identity provider setup](self-hosting.md#configure-sign-in) for callback paths and [Members](members.md) for invitations.

## Enable mobile push

| Variable | Default | Accepted values and effect |
| --- | --- | --- |
| `OWNBOT_MOBILE_PUSH_ENABLED` | `false` | Set to `true` in the API and worker environment to enable device registration and delivery through Expo Push. |
| `OWNBOT_EXPO_ACCESS_TOKEN` | Unset | Set in the worker environment if the Expo project requires enhanced push security. |

Each person turns on push from the mobile app. Expo receives the installation push token and routing data. Deliveries without an Android background task include generic alert text. The app loads the alert target using its signed-in device key. Disabling a device in **Settings → Devices** removes its registration. Follow the [mobile build and push setup](../apps/mobile/README.md#set-up-optional-push-notifications) and [recreate the host services](troubleshooting.md#mobile-alerts-do-not-arrive) after changing their push settings.

## Set run and routine limits

| Variable | Default | Accepted values and effect |
| --- | --- | --- |
| `TOOL_POLICY_MODE` | `always_allow` | `always_allow` allows calls that reach the final fallback. `rules` denies them. Both modes apply [boundaries and approval checks](approvals-and-boundaries.md). |
| `APPROVAL_TTL_HOURS` | `24` | Integer ≥ `1`. A waiting approval expires on a later answer or message in its thread once this age is reached. |
| `EVENT_CHECKPOINT_MS` | Template `25`. Parser fallback `2000`. | Integer ≥ `0`. The worker caps the effective checkpoint at 25 ms and treats `0` as 25 ms. |
| `EVENT_BATCH_MAX_BYTES` | `65536` | Integer ≥ `1`. Flush pending event deltas at this byte threshold. |
| `EVENT_BATCH_MAX_FRAMES` | `512` | Integer ≥ `1`. Flush pending event deltas at this frame threshold. |
| `RUN_MAX_DURATION_MS` | `14400000` (4 hours) | Integer ≥ `1000`. Total run time, including waits for a person. |
| `RUN_MAX_INTERACTIVE` | `64` | Integer ≥ `1`. Live interactive runs across all workers. Set the same value on each worker. Workers also check available memory and CLI turns use the computer's session capacity. |
| `RUN_IDLE_TIMEOUT_MS` | `1800000` (30 minutes) | Integer ≥ `1000`. Maximum time without a run event. Approval, question, and desktop takeover waits suspend the idle timer. |
| `SHUTDOWN_GRACE_MS` | `10000` | Integer ≥ `0`. Grace period for interrupted runs to persist their terminal events during shutdown. |
| `RUN_MAX_MESSAGES` | `2000` | Integer ≥ `1`. Caps messages emitted by one run. |
| `RUN_MAX_TOOL_CALLS` | `1000` | Integer ≥ `1`. Caps tool calls emitted by one run. |
| `RUN_MAX_SUBAGENTS` | `64` | Integer ≥ `1`. Caps subagents opened by one run. |
| `TOOL_RESULT_KEEP_MAX_BYTES` | `16777216` (16 MiB) | Integer ≥ `1`. Largest shortened tool result a run keeps in memory so the bot can read it with `read_tool_result`. A larger result keeps only its visible head and tail. A CLI bot receives results up to about 8 MiB whole, so keep this above that. |
| `TOOL_RESULT_RUN_MAX_BYTES` | `33554432` (32 MiB) | Integer ≥ `1`, at least `TOOL_RESULT_KEEP_MAX_BYTES`. Kept text for one run. |
| `TOOL_RESULT_PROCESS_MAX_BYTES` | `268435456` (256 MiB) | Integer ≥ `1`, at least `TOOL_RESULT_RUN_MAX_BYTES`. Kept text for all runs of one API or worker process. When full, the oldest results of other runs are dropped first, and the bot is told they are unavailable. Nothing is written to disk. |
| `ROUTINE_MIN_INTERVAL_MINUTES` | `1` | Integer ≥ `1`. Minimum interval for recurring schedules. |
| `ROUTINE_MAX_CONCURRENT` | `8` | Integer ≥ `1`. Global concurrent routine-run cap and the number of Graphile slots per worker. |
| `THREAD_TITLES` | `on` | `on` or `off`. Generate a title after the first run when supported. `off` keeps the first-message title. |
| `THREAD_TITLE_MODEL` | Bot model | Optional model ID override for title generation. |

Both run limits end the run with a timeout error. An existing `.env` with `RUN_MAX_DURATION_MS=600000` keeps the ten-minute total limit until you change or remove the setting. CLI runs on older computer images still have a ten-minute session authority and need a computer image that supports renewal to run longer.

Owners can also configure per-member provider quotas in **People** for runs, tokens, and reported USD cost. See [Set provider quotas](members.md#set-provider-quotas).

## Enable semantic memory and skill imports

| Variable | Default | Accepted values and effect |
| --- | --- | --- |
| `SEMANTIC_MEMORY_EMBEDDINGS_URL` | Unset | HTTP(S) base URL. OwnBot appends `/embeddings`. Supply a model and dimension to enable embedding jobs and recall. The service receives memory text and recall queries. |
| `SEMANTIC_MEMORY_EMBEDDINGS_API_KEY` | Unset | Optional bearer token for the embeddings endpoint. |
| `SEMANTIC_MEMORY_EMBEDDINGS_MODEL` | Unset | Model ID at the configured endpoint. |
| `SEMANTIC_MEMORY_EMBEDDINGS_DIMENSION` | Unset | Integer from `1` to `2000`. Must match the returned vector size. |
| `SKILLS_GITHUB_IMPORT` | `0` in the template | Exact `1` enables skill import from public GitHub repositories. |
| `SKILLS_GITHUB_TOKEN` | Unset | Optional GitHub token for the skill import API calls. |

Use matching semantic memory settings on the API and worker. See [Memory and skills](memory-and-skills.md).

## Connect remote AG-UI agents

| Variable | Default | Accepted values and effect |
| --- | --- | --- |
| `REMOTE_AGENT_PRIVATE_ORIGINS` | Empty | Comma-separated exact origins allowed to use HTTP or resolve to private or loopback addresses. Public HTTPS endpoints work without an entry. Some address classes remain blocked for all origins. |
| `REMOTE_AGENT_CREDENTIALS` | Empty | JSON map from exact origin to `{ "header": "Authorization", "value": "Bearer …" }`. Use a header OwnBot does not reserve. A bot’s saved credential for that origin takes precedence. |
| `REMOTE_AGENT_CONNECT_TIMEOUT_MS` | `10000` | Integer ≥ `1`. Time to connect and receive response headers. |
| `REMOTE_AGENT_IDLE_TIMEOUT_MS` | `120000` | Integer ≥ `1`. Maximum response silence. |
| `REMOTE_AGENT_MAX_EVENT_BYTES` | `1048576` | Integer ≥ `1024`. Maximum bytes per SSE event. |
| `REMOTE_AGENT_MAX_RUN_BYTES` | `16777216` | Integer ≥ `REMOTE_AGENT_MAX_EVENT_BYTES`. Response byte budget across a run’s dials. |
| `REMOTE_AGENT_MAX_TOOL_ROUNDS` | `100` | Integer ≥ `1`. Maximum host tool continuation rounds per remote run. |
| `REMOTE_AGENT_COMPACT_BYTES` | `400000` | Integer ≥ `0`. When the UTF-8 transcript text exceeds this threshold, OwnBot tries to compact earlier messages before the next eligible turn. Set `0` to disable automatic compaction. |

See [Remote agents](remote-agents.md) for the data sent and how to implement the endpoint.

## Allow integrations

| Variable | Default | Accepted values and effect |
| --- | --- | --- |
| `MCP_ORIGINS` | Empty | Comma-separated exact HTTP(S) origins. An empty list permits no MCP endpoints. |
| `MCP_PRIVATE_ORIGINS` | Empty | Subset of `MCP_ORIGINS` permitted to use plain HTTP or resolve to private or loopback addresses. |
| `VOICE_PRIVATE_ORIGINS` | Unset | Comma-separated exact origins of private OpenAI-compatible speech servers. See [Voice](voice.md). |
| `COMPOSIO_API_KEY` | Unset | Project API key without whitespace. Enables Composio and requires a toolkit list. |
| `COMPOSIO_BASE_URL` | `https://backend.composio.dev` | One service origin. HTTPS, or HTTP on loopback for local testing. |
| `COMPOSIO_TOOLKITS` | Unset | Comma-separated toolkit slugs, such as `gmail,github`. Requires the API key. |
| `COMPOSIO_CONNECT_MODE` | `reconcile` without a public origin, `verifier` with one | `reconcile` links a new active account after **Check connection**. `verifier` uses a callback for the signed-in user. |
| `COMPOSIO_PUBLIC_ORIGIN` | Unset | One public HTTPS origin. Required in `verifier` mode and rejected in explicit `reconcile` mode. |

See [Integrations](integrations.md) for connection scope, tool grants, and credentials.

## Enable Slack or Microsoft Teams

| Variable | Default | Accepted values and effect |
| --- | --- | --- |
| `MESSAGING_ENABLED` | `0` | `0` or `1`. `1` requires a configured provider. |
| `MESSAGING_SLACK_API_URL` | Unset | Exact full HTTP(S) Slack `chat.postMessage` endpoint. Enables Slack when messaging is on. |
| `MESSAGING_TEAMS_JWKS_URL` | Unset | Exact Bot Connector JWKS URL. Required with Teams. |
| `MESSAGING_TEAMS_TOKEN_URL` | Unset | Exact app-specific Microsoft OAuth token URL. Required with Teams. |
| `MESSAGING_TEAMS_SERVICE_URLS` | Empty | Comma-separated exact service base URLs, including any regional paths. Required with Teams. |
| `MESSAGING_PRIVATE_ORIGINS` | Empty | Comma-separated explicit origins among configured endpoints allowed to use HTTP or resolve to private or loopback addresses. |

Set `OWNBOT_PUBLIC_URL` for links. Configure credentials per bot in **Messaging**. The API and worker share the messaging settings and `OWNBOT_SECRETS_KEY`. See [Messaging](messaging.md).

## Enable bot computers

| Variable | Default | Accepted values and effect |
| --- | --- | --- |
| `SANDBOX_PROVIDER` | `none` | `none` disables computer tools. `docker` uses the supervisor. `kubernetes` uses the cluster API. `fake` is for tests and startup rejects it in production. |
| `SANDBOX_IDLE_MINUTES` | `30` | Integer from `5` to `240`. Sets how long an idle bot computer stays running after use, including screen activity. Set the same value on the worker and supervisor. |
| `SANDBOX_MAX_SESSIONS` | `3` | Integer from `1` to `8`. Sets the number of concurrent provider CLI sessions on each computer. Set the same value on the API, worker, and supervisor. The container picks it up on its next boot. |
| `SANDBOX_SHELL_ISOLATION` | `best-effort` | Set on the supervisor. `best-effort` allows shell commands when neither Landlock nor namespace isolation is available. `required` returns exit status `126` in that case. See [Shell command isolation](computers.md#shell-command-isolation). |
| `SANDBOX_SUPERVISOR_URL` | `http://127.0.0.1:4300` | Loopback HTTP URL for the Docker supervisor. |
| `SANDBOX_SUPERVISOR_TOKEN` | Unset | At least 32 characters for `docker`. Must match the supervisor’s `SUPERVISOR_TOKEN`. |
| `SANDBOX_DEPLOYMENT` | `dev` | `[a-z0-9-]{1,24}`. Stable namespace matching `SUPERVISOR_DEPLOYMENT`. The Compose overlay sets `production`. |
| `SANDBOX_EGRESS_ALLOWED_HOSTS` | Empty | Comma-separated exact hosts. Upper bound for additional destinations a bot can allow with Web access off. |
| `SANDBOX_SCREEN_KEY` | Unset | Shared screen key of at least 32 characters. Set on API and supervisor. Use a value distinct from the supervisor credentials. Enables the relay with Docker and a loopback supervisor or with Kubernetes. On Kubernetes set it on the API only and keep it distinct from the sandbox master key. |
| `SANDBOX_SCREEN_ORIGIN` | `http://127.0.0.1:4301` with the default port | API-only screen origin. HTTPS or loopback HTTP. In production it must be the HTTPS app origin. |
| `SANDBOX_SCREEN_PORT` | `4301` | API-only loopback relay port from `1024` to `65535`. Proxy `/screen/` including WebSockets. |
| `SANDBOX_COMPUTER_MODE` | `private` | `private` or `team`. Optional setting forwarded by the production overlay. See [Computer ownership](computers.md#choose-who-uses-the-computer). |

Workspace file operations can share an agent computer with CLI turns. Governed shell commands request the tool profile, which has no provider credential mounts. If the agent profile is in use, those commands report that the computer is busy.

### Configure model gateway sign-in, Team keys and owner-account grants

| Variable | Default | Accepted values and effect |
| --- | --- | --- |
| `MODEL_GATEWAY_ENABLED` | `false` | Set to `true` on the API, worker, supervisor and gateway to enable gateway sign-in, Team-key runs and owner-account grants. Production also needs the `model-gateway` Compose profile. |
| `MODEL_GATEWAY_KEY` | Unset | At least 32 random bytes, shared by the API, worker and gateway. |
| `MODEL_GATEWAY_SOCKET` | `/run/ownbot-model/gateway.sock` | Unix socket path. Development defaults to `.dev/model-gateway/gateway.sock` in the checkout. |
| `MODEL_GATEWAY_ACCOUNT_STORE_DIR` | Unset. Compose and Kubernetes use `/credentials/accounts`. | Persistent encrypted sign-in store mounted by the gateway. All replicas use the same directory. |
| `MODEL_GATEWAY_ACCOUNT_STORE_KEY` | Unset | Gateway-only encryption key for personal sign-ins. Generate it with `openssl rand -hex 32` and keep it distinct from `MODEL_GATEWAY_KEY`. |
| `MODEL_GATEWAY_CLAUDE_SETUP_TOKEN` | `false` | Enables Claude setup-token sign-in. Enable only after Anthropic approves this use for your deployment. |

With the gateway and its account store enabled, use **Settings → Providers** on the web or on mobile to connect your account on Docker or Kubernetes. The mobile app seals a pasted key or token on the phone, as the browser does, so only the gateway can read it. The owner can also find the gateway sign-in link under **Host providers**. Codex and Kimi use device codes. Claude uses a gated setup token. Mistral Vibe, Pi, OpenCode, DeepSeek, OpenRouter, Inception, Copilot and Antigravity use API keys.

Pi accepts a named key in `NAME=value` format for Anthropic, OpenAI, DeepSeek, OpenRouter, Mistral, Groq, Cerebras, xAI, Together or Fireworks. OpenCode takes an OpenCode Go key, Copilot BYOK takes an OpenAI API key, and Antigravity takes a Gemini API key. Docker also offers direct CLI sign-in.

Keep a separate secure backup of the account-store key. Losing the key loses every stored sign-in, including those in old backups. Restore the original key with the matching database and account-store volume. Compose release updates preserve the key in the deployment environment.

See [Model gateway](../apps/model-gateway/README.md) for provider credential mounts and upgrade steps.
The pinned Vibe browser sign-in uses `VIBE_CLI_OIDC_ENABLED=0` inside its login process so it stores the browser-issued API key. OwnBot sets this flag when launching sign-in.

### Configure the supervisor

| Variable | Default | Accepted values and effect |
| --- | --- | --- |
| `SUPERVISOR_TOKEN` | Required | At least 32 characters. Matches `SANDBOX_SUPERVISOR_TOKEN`. |
| `SUPERVISOR_MASTER_KEY` | Required | At least 32 characters, distinct from the token. Keep stable to preserve derived computer credentials. |
| `SUPERVISOR_DEPLOYMENT` | `dev` | Stable Docker namespace matching `[a-z0-9-]{1,24}` and `SANDBOX_DEPLOYMENT`. |
| `SUPERVISOR_IMAGE` | Required | Computer image `name@sha256:<digest>` or local `sha256:<image-id>`. |
| `SUPERVISOR_PROXY_IMAGE` | Required | Egress proxy image in the same pinned format. |
| `SUPERVISOR_PORT` | `4300` | Loopback HTTP port, `1024`–`65535`. |
| `SUPERVISOR_MEMORY_MB` | `2048` | Integer from `64` to `8192`. Memory ceiling per computer in MiB. |
| `SUPERVISOR_CPUS` | `2` | Integer from `1` to `8`. CPU ceiling per computer. |
| `SUPERVISOR_PIDS` | `2048` | Integer from `32` to `4096`. Process ceiling per computer. |
| `SUPERVISOR_EGRESS_DNS` | Unset | Up to three IPv4 resolvers separated by commas or whitespace. Used by proxies and Web access computers. Unset uses Docker DNS defaults. |
| `SUPERVISOR_EGRESS_PROBE_START_TIMEOUT_MS` | `10000` | Integer milliseconds, at least the default. Time allowed for Docker to start the firewall probe before a Web access computer starts. |
| `SUPERVISOR_EGRESS_PROBE_RESULT_TIMEOUT_MS` | `5000` | Integer milliseconds, at least the default. Time allowed for the started probe to report. Both values together must not exceed `30000`. |

Build or pull both pinned images before startup. See [Computers](computers.md) for host firewall setup.

### Kubernetes computers

Set `SANDBOX_PROVIDER=kubernetes` on the API and worker. The provider uses Kubernetes in-cluster service account credentials or a trusted `KUBECONFIG`. See the [Kubernetes deployment guide](self-host-kubernetes.md).

| Setting | Default | Purpose |
| --- | --- | --- |
| `KUBERNETES_SANDBOX_NAMESPACE` | `ownbot-sandboxes` | Namespace for computer and proxy pods, volumes, and policies. |
| `KUBERNETES_SANDBOX_CONTROL_NAMESPACE` | `ownbot` | Namespace for the authorized API and worker pods. |
| `KUBERNETES_SANDBOX_COMPUTER_IMAGE`, `KUBERNETES_SANDBOX_PROXY_IMAGE` | Required | Digest-pinned computer and egress proxy images. |
| `KUBERNETES_SANDBOX_MASTER_KEY` | Required | Shared API and worker secret of at least 32 bytes for per-pod computer keys. |
| `KUBERNETES_SANDBOX_RUNTIME_CLASS_NAME` | `gvisor` | RuntimeClass selected for `runsc`. |
| `KUBERNETES_SANDBOX_OWNER_RUNTIME`, `KUBERNETES_SANDBOX_MEMBER_RUNTIME` | `runc`, `runsc` | Owner and member runtime requirements. |
| `KUBERNETES_SANDBOX_EXCLUDED_CIDRS` | Required | Comma-separated IPv4 pod, Service, LAN and node CIDRs. |
| `KUBERNETES_SANDBOX_NODE_EGRESS_ISOLATED` | Required | Set to `true` after deploying the node firewall or host-aware CNI policy. |
| `KUBERNETES_SANDBOX_DNS` | `1.1.1.1` | Up to three comma-separated public IPv4 proxy resolvers. |
| `KUBERNETES_SANDBOX_STORAGE_CLASS` | Cluster default | Storage class for workspaces, revisions, browser profiles, Team files, and provider homes. |
| `KUBERNETES_SANDBOX_STORAGE_SIZE`, `KUBERNETES_SANDBOX_HOME_STORAGE_SIZE` | `10Gi`, `2Gi` | Storage requested by each workspace, revision, browser profile, or Team claim and by each provider home. |
| `KUBERNETES_SANDBOX_CPU_LIMIT`, `KUBERNETES_SANDBOX_MEMORY_LIMIT` | `1`, `1Gi` for tool profiles and `2`, `2Gi` for CLI profiles | Kubernetes resource limits of the computer container. |
| `KUBERNETES_SANDBOX_READY_TIMEOUT_MS` | `120000` | Maximum time to provision the proxy and wait for computer readiness. The caller's lease can impose an earlier deadline. |
| `KUBERNETES_SANDBOX_POD_LABELS`, `KUBERNETES_SANDBOX_POD_ANNOTATIONS` | `{}` | Additional computer metadata as JSON string maps. |
| `KUBERNETES_SANDBOX_PROVIDER_RUNTIMES` | `{}` | Operator-prepared provider runtime claims and pinned releases. |
| `KUBERNETES_SANDBOX_SCREEN` | Off | Set to `true` to add the pod's desktop container for viewing, control, Teach, screenshots, and owner uploads. |
| `MODEL_GATEWAY_URL`, `MODEL_GATEWAY_CA_FILE` | Unset | Private HTTPS gateway origin and absolute path to its CA certificate. When unset, the gateway uses the Unix socket. |


## Set production-only values

| Compose setting | Required value |
| --- | --- |
| `OWNBOT_IMAGE_PREFIX` and `OWNBOT_APP_DIGEST`, `OWNBOT_EDGE_DIGEST`, `OWNBOT_SUPERVISOR_DIGEST`, `OWNBOT_AGENT_COMPUTER_DIGEST`, `OWNBOT_EGRESS_PROXY_DIGEST` | One complete set from the release manifest. Each digest starts with `sha256:`. The last three are for the computer overlay. |
| `OWNBOT_HOST` | Public hostname served by Caddy, such as `bot.example.com`. Compose uses it for the auth, app, and screen origins. |
| `OWNBOT_EDGE_PROXY` | `direct` when unset or empty. Set `cloudflare` for a Cloudflare-proxied DNS record. Caddy then accepts the published Cloudflare peer ranges and loopback. An unsupported value stops Caddy from starting. |
| `POSTGRES_PASSWORD`, `OWNBOT_DB_PASSWORD` | Separate passwords for the bootstrap and application database roles. Generate hex values with `openssl rand -hex 32` for use in the Compose database URL. |
| `OWNBOT_POSTGRES_MEMORY_LIMIT` | Optional container memory limit. Defaults to `1g`. |
| `OWNBOT_CADDY_MEMORY_LIMIT` | Optional container memory limit. Defaults to `256m`. |
| `BETTER_AUTH_SECRET`, `OWNBOT_SECRETS_KEY`, `INITIAL_ADMIN_EMAILS` | Required. Configure at least one identity provider. Production rejects development single-user mode. |
| `OWNBOT_DOCKER_GID` | Numeric group ID of the Docker socket when using the computer overlay. |
| `SANDBOX_SUPERVISOR_TOKEN`, `SUPERVISOR_MASTER_KEY`, `SANDBOX_SCREEN_KEY` | Independent, stable values of at least 32 characters for the computer overlay. |

Use [Self-hosting](self-hosting.md) for the deployment sequence. See the [Compose files and runbook](../infra/compose/README.md) for the service environment and port map.

Deploy and verify in direct mode first. Then set `OWNBOT_EDGE_PROXY=cloudflare`, recreate Caddy, turn on the DNS record's orange cloud, choose **Full (strict)** TLS, and verify the proxied hostname. Direct visitors may be refused during the switch. To go back, reopen the origin firewall if needed, set `OWNBOT_EDGE_PROXY=direct`, recreate Caddy, and turn off the orange cloud. See [Cloudflare setup](self-hosting.md#put-cloudflare-in-front-of-ownbot) for the exact steps, renewal requirements, and proxy limits.

## Configure host alerts

Set these in `/etc/ownbot/backup.env` when using the [systemd units](../infra/compose/README.md#install-backup-and-health-timers).

| Setting | Default | Effect |
| --- | --- | --- |
| `OWNBOT_BACKUP_DIR` | Required | Absolute directory where the backup script writes snapshots and the health check looks for a successful backup. |
| `OWNBOT_BACKUP_MAX_AGE_HOURS` | `36` | Report a health failure if no successful backup completed within this many hours. Set a whole number from 1 to 9999. |
| `OWNBOT_ALERT_COMMAND` | Unset logs to the system journal. | Absolute path to an executable invoked as the `ownbot` user with the unit name and a short failure or release-availability message as two arguments. Use a wrapper script for commands that need options. |
| `OWNBOT_UPDATE_AUTO_APPLY` | Unset | Set to `1` to let the optional `ownbot-update.timer` take backups and deploy verified stable releases. With any other value the timer reports available updates. |
