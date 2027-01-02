# Research Lead

Research Lead answers simple questions directly. For larger questions it plans, delegates independent work to named specialists, checks claims, and saves a cited report. It responds in the person's language. Search uses self-hosted SearXNG. Specialists can read public HTML, plain text, and PDFs, perform bounded arithmetic, and review a draft.

Delegation uses `task` with a `subagent_type` and a `description`. A saved report records whether a fact checker completed a check during the current user turn. When no check completed, the agent is instructed to say that the claims were not independently checked. Reports saved before the field was introduced are treated as unchecked.

## Run

Use Python 3.11–3.14 and uv. From this directory, install the locked wheels and copy the settings template.

```sh
uv sync --frozen --no-install-package ownbot-agent-kit
cp .env.example .env
chmod 600 .env
```

Set a bearer token, the model endpoint, model name, and API key. To enable search, start SearXNG and set its base URL as described below. Leave optional variables unset for the defaults below. To load a file based on the template, export only its nonempty values.

```sh
(
  while IFS= read -r setting; do
    case "$setting" in
      AGENT_*=*|SEARXNG_URL=*|SEARXNG_TOKEN=*)
        [ -z "${setting#*=}" ] || export "$setting"
        ;;
    esac
  done < .env
  PYTHONPATH=../../packages/agent-kit/src uv run --frozen --no-sync \
    uvicorn research_agent.server:app --factory --host 127.0.0.1 --port 8125
)
```

In OwnBot, choose **External AG-UI agent** and enter `http://127.0.0.1:8125/` with the bearer credential. For that local origin, set `REMOTE_AGENT_PRIVATE_ORIGINS=http://127.0.0.1:8125` in OwnBot's environment. See the [remote agent guide](../../docs/remote-agents.md#connect-an-agent).

## Deploy on a separate Linux host

The [deployment bundle](deploy/compose.yml) targets Docker Compose on x86-64 and arm64. It builds the agent from the repository root and starts a single Uvicorn worker with Postgres and SearXNG. Memory limits add up to less than 2 GB. Set `COMPOSE_PROFILES` in `deploy/.env` to choose how OwnBot reaches the agent.

| `COMPOSE_PROFILES` | Use it when |
| --- | --- |
| `caddy` | The host has ports 80 and 443 free. Point your domain's DNS at the host, allow inbound TCP 80 and 443, and set `AGENT_DOMAIN`. Caddy gets the certificate. Set an AAAA record only if the host serves that address. |
| `cloudflare` | Another service owns ports 80 and 443, or the host has no public address. A Cloudflare Tunnel connects outward and no port is published. |

For the tunnel, add your domain to Cloudflare, create a tunnel in its dashboard, and put only the token from the install command in `CLOUDFLARE_TUNNEL_TOKEN`. Add a published application for a subdomain with the service URL `http://agent:8125`. Cloudflare ends TLS, so it can read the traffic. Its proxy closes a response that stays silent for 125 seconds. Agent Kit sends a keepalive every 15 seconds. If Cloudflare challenges OwnBot's requests, add a rule that skips bot checks for this hostname. The agent token still protects every route that holds data.

From `apps/agent-research/deploy`, copy the settings template and fill in the required values. Generate each locally managed secret independently with `openssl rand -hex 32`. Use the generated hex directly for `POSTGRES_PASSWORD` so it can be used in the connection URL. With the `caddy` profile, set `AGENT_DOMAIN` to the hostname alone. Get the model API key from your provider.

```sh
cp .env.example .env
chmod 600 .env
# Fill in .env before starting.
docker compose up -d --build --wait
docker compose ps
```

OwnBot needs only a public HTTPS address and the agent token. A public HTTPS endpoint needs no allowlist entry in OwnBot. Any team can host its agent anywhere that meets these requirements. Open the bot editor, choose **External AG-UI agent**, enter `https://research.example.com/` with your hostname, and set the **Authorization** credential to the value of `AGENT_TOKEN`. Use **Test connection**, save the bot, and send a research question to exercise a full streamed run.

A run streams one HTTP response that can last many minutes. A platform with a short request limit will cut the stream. Check current provider limits before choosing a platform. The platform limits below are dated 2026-12-20.

| Platform | Fit |
| --- | --- |
| Vercel Hobby | 300 seconds maximum, including streaming. It cannot run the SearXNG or Postgres containers. Suitable for a short agent that keeps no state in memory. Research Lead needs another host. |
| Google Cloud Run | Up to 60 minutes per request, a monthly free allowance, and scale to zero. Use managed Postgres and a separate token-protected SearXNG service. |
| Neon free Postgres | Use the direct connection string. Neon's pooled connection uses transaction mode, which breaks Agent Kit's session advisory locks. |
| Oracle Cloud Always Free Arm | 2 OCPU and 12 GB in total. Can run the whole bundle. Oracle may reclaim idle instances, so keep backups. |
| Render free | 512 MB, sleeps after 15 minutes without traffic, and free Postgres expires after 30 days. Useful for a trial. |

### Back up and restore

Keep backups off the deployment host with access controls. Store a copy of `AGENT_STORAGE_KEY` securely alongside your recovery configuration. A restore needs the same storage key to recover existing conversation state.

From `deploy`, write a consistent custom-format dump of the agent database.

```sh
umask 077
docker compose exec -T postgres pg_dump -U research -d research -Fc > research.dump
```

Restore into an empty deployment database before starting the agent. Use a fresh Postgres volume for a recovery deployment, then restore the saved database and start the stack.

```sh
docker compose up -d --wait postgres
docker compose exec -T postgres pg_restore -U research -d research --no-owner --exit-on-error < research.dump
docker compose up -d --build --wait
```

### Update and rotate credentials

Back up the database, check out the new release, and review the template for settings changes. From `deploy`, pull the pinned service images and rebuild the local agent. Compose reuses the data volumes.

```sh
docker compose pull --ignore-buildable
docker compose up -d --build --wait
```

To rotate the bearer token, generate a fresh `AGENT_TOKEN`, update the deployment configuration, and run `docker compose up -d --wait agent`. Enter the new credential in OwnBot and test the connection again. Keep `AGENT_STORAGE_KEY` and the storage namespace stable through rotation.

## Settings

| Environment variable | Default or requirement |
| --- | --- |
| `AGENT_TOKEN` | Required bearer token of at least 32 characters. |
| `AGENT_LLM_BASE_URL`, `AGENT_LLM_MODEL`, `AGENT_LLM_API_KEY` | Required OpenAI-compatible endpoint, model, and key. |
| `AGENT_LLM_TIMEOUT_SECONDS` | 60 seconds per model request. |
| `AGENT_LLM_MAX_RETRIES` | 0. Set 3 to 5 for an endpoint with a low request limit, and lower `AGENT_RESEARCH_PARALLEL_TASKS`. |
| `AGENT_SUBAGENT_LLM_MODEL` | Uses the lead's model by default. Set a model name to use the same endpoint and key with a separate model for specialists. |
| `SEARXNG_URL` | Optional operator-set base URL. Use HTTPS for remote hosts. HTTP is accepted for loopback, private IP addresses, and single-label container names. Without a URL, the agent starts and reports that search is unconfigured. |
| `SEARXNG_TOKEN` | Optional bearer token of at least 32 characters for a SearXNG reverse proxy. Sent only to the configured origin. |
| `AGENT_RESEARCH_SEARCHES` | 20 searches per user turn. Maximum 200. |
| `AGENT_RESEARCH_READS` | 30 page and PDF reads per user turn. Maximum 200. |
| `AGENT_RESEARCH_TASKS` | 8 specialist tasks per user turn. Maximum 50. |
| `AGENT_RESEARCH_PARALLEL_TASKS` | 4 concurrent specialists per conversation. Maximum 16. |
| `AGENT_RESEARCH_FETCH_TIMEOUT_SECONDS` | 20 seconds for DNS, redirects, and reading the response. Maximum 120. |
| `AGENT_RESEARCH_EXTRACTION_TIMEOUT_SECONDS` | 10 seconds to wait for text extraction, including a wait for a parser slot. Maximum 60. |
| `AGENT_RESEARCH_HTML_BYTES`, `AGENT_RESEARCH_PDF_BYTES` | 5,000,000 and 20,000,000 bytes respectively. Maximum 20,000,000 and 50,000,000. |
| `AGENT_RESEARCH_PDF_PAGES` | 40 pages per PDF. Maximum 200. |
| `AGENT_RESEARCH_TEXT_CHARS` | 24,000 characters per read. Maximum 100,000. |
| `AGENT_DATABASE_URL`, `AGENT_DATABASE_POOL_SIZE`, `AGENT_STORAGE_KEY`, `AGENT_NAMESPACE`, `AGENT_WIRE_PROFILE`, `AGENT_MAX_REQUEST_BYTES` | Standard [Agent Kit settings](../../packages/agent-kit/README.md#settings). |

## Run SearXNG

From this directory, start the pinned container and keep its secret in operator-managed configuration. On first setup, generate the secret with `openssl rand -hex 32` and export it as `SEARXNG_SECRET`.

```sh
docker compose -f searxng/compose.yml up -d --wait
```

Set `SEARXNG_URL=http://127.0.0.1:8890` for a locally running agent. If you change the loopback port with `SEARXNG_PORT`, use the same port in the URL. The supplied settings enable JSON and disable the engines that returned malformed links in the pinned release.

Search uses the first page and returns up to 20 distinct, valid links per request from the general or news category. The API accepts a language and a freshness filter. A week uses the past-month filter. Date ranges use the smallest supported rolling window that includes the start date, or all dates for ranges older than the past-year window. The tool reports approximations and partial engine failures. Verify publication dates when a filter is approximate.

Keep SearXNG on the same private network as the agent where possible. For cross-cloud use, put it behind an HTTPS reverse proxy that requires a bearer token and give that same token to the agent as `SEARXNG_TOKEN`. Require authentication before publishing SearXNG. Anyone can abuse an open instance.

SearXNG queries public search engines. Those engines can block requests with a CAPTCHA, and each operator is responsible for their terms. SearXNG is AGPL-3.0-or-later and runs as a separate, unmodified service.

## Storage and limits

The default in-memory backend clears state on restart. To persist across restarts or serve from multiple processes, set up a separate Agent Kit Postgres database and install the locked extra from this directory.

```sh
uv sync --frozen --no-install-package ownbot-agent-kit --extra postgres
```

The app uses the Kit's storage and conversation lease. Within a run, asynchronous locks serialize budget and source updates from concurrent tools. Across Postgres processes, the Kit holds a conversation-wide advisory lease through each run or deletion. The budget follows the latest user message ID, including through host continuations and approval resumes. A literal approval adds one allowance per turn. Permanent deletion removes sources, reports, budget, and checkpoints under the conversation's storage key.

The source registry keeps up to 200 normalized public URLs with short IDs, titles, and original notes. Search responses are transient tool output and can appear in conversation history or checkpoints. The registry saves no raw result lists or snippets. The latest saved report can contain up to 40,000 Markdown characters and uses `[s1]` citations. Each reader returns a chunk of text. Pass `next_offset` as `offset` with the same URL to read the next chunk. The reader fetches the document again and spends one read per continuation. Continuations stop at 500,000 characters or the configured PDF page cap. A changing document can invalidate its offsets. Scanned PDFs need machine-readable text.

## Tool boundaries

The lead can use OwnBot host tools advertised for the current turn. Each specialist receives only its assigned tools and delegated brief. The page reader checks all resolved addresses and pins each connection to a checked address. It preserves the HTTP host and TLS verification for the original hostname. It rechecks redirects, limits response sizes before extraction, accepts HTML, UTF-8 plain text, or PDF media types as appropriate, and blocks the configured SearXNG host. When a connection fails, the reader tries the remaining checked addresses within the same deadline. Parsing runs in a bounded thread pool by admission. A parser that exceeds the wait deadline can finish in the background while holding its slot. Search results and extracted text are untrusted input to the models. LangSmith tracing is disabled for agent runs.

## Extend

- **Tool** — Add a tool in [tools.py](research_agent/tools.py), using an injected service for external work. Register it by name in the toolkit and assign it to a specialist or the lead.
- **Specialist** — Add one `SubagentRole` entry in [team.py](research_agent/team.py) and a matching prompt in [prompts](research_agent/prompts). Set its allowed tool names and optional model.
- **Search provider** — The asynchronous [search protocol](research_agent/search/__init__.py) returns rows and status notes. Supply a fake implementation through `build_app(search=...)` for offline tests.

## Test

The tests use in-process fake models, an ASGI transport, injected DNS and HTTP transports, and small generated documents. Run them from this directory.

```sh
uv run --frozen --no-sync pytest -q tests
```

The app serves AG-UI on `POST /`, readiness on `GET /health`, identity on authenticated `GET /info`, and permanent conversation removal on authenticated `DELETE /threads/{conversationId}`.

Research lookups and calculations are read-only. The lead explicitly allows planning, delegation and conversation-local writes. Extra budget always uses the supplied reason in a single custom approval, including under `AGENT_TOOL_POLICY_MODE=rules`. New unmarked lead tools require approval in rules mode.
