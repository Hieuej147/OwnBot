# Development

Work from the root of your checkout unless a command names a different directory.

## Prepare your tools

| Tool | Use |
| --- | --- |
| Git | Clone a fork or create a worktree. |
| Node.js 24 | Match [.nvmrc](../.nvmrc) for the CI pin. |
| pnpm `10.33.4` | Install the workspace version from [package.json](../package.json). |
| Docker Engine with Compose | Run development Postgres and the isolated E2E database. Use Linux Docker for computer and firewall checks. |
| Docker Buildx | Build the five production images. |
| Python and uv | Run the [Agent Kit examples](remote-agents.md#build-with-agent-kit) or [sample MCP server](../apps/mcp/README.md). |

The development stack is for a trusted machine. Use [Self-hosting](self-hosting.md) for a publicly reachable host.

## Start the stack

```bash
cp .env.example .env
pnpm install --frozen-lockfile --ignore-scripts
docker compose up -d --wait postgres
docker compose exec -T postgres createdb -U postgres ownbot_dev
pnpm --filter @ownbot/db db:migrate
pnpm --parallel --filter @ownbot/server --filter @ownbot/worker --filter @ownbot/web run dev
```

Run `createdb` once with a fresh Postgres volume. The Compose service initializes the `postgres` database and the template points at `ownbot_dev`. If you already have an environment file or a database, retain it and check the target before running migrations.

| Listener | Development default |
| --- | --- |
| Vite web app | `http://localhost:5173` when the port is available |
| API | `http://localhost:3000` |
| Compose Postgres | Port `5432` |
| Optional Docker supervisor | `http://127.0.0.1:4300` |
| Optional screen relay | `http://127.0.0.1:4301` |

Open the URL Vite prints. Check readiness with `curl -fsS http://localhost:3000/health` if the client cannot load. The template enables single-user mode and leaves computers off. Add a [remote AG-UI agent](remote-agents.md) or enable [local computers](../apps/supervisor/README.md#local-development) for CLI bots.

To try owner-shared provider access, set `MODEL_GATEWAY_ENABLED=true` and a `MODEL_GATEWAY_KEY` of at least 32 random bytes in `.env`, and run `pnpm dev:all` or add `--filter @ownbot/model-gateway` to the command above. Development services meet the gateway at `.dev/model-gateway/gateway.sock` in the checkout unless `MODEL_GATEWAY_SOCKET` is set. To try personal gateway sign-in, also set `MODEL_GATEWAY_ACCOUNT_STORE_KEY` to 32 random bytes in hex that differ from `MODEL_GATEWAY_KEY`, and `MODEL_GATEWAY_CLAUDE_SETUP_TOKEN=true` for the Claude token paste. The development gateway keeps the encrypted sign-ins in `.dev/model-gateway-accounts`.

The API and worker need matching database, artifact, and integration settings. Exported values take precedence over `.env`. See [Configuration](configuration.md).

## Work in a second checkout

Create a worktree from the upstream main branch, adjusting the directory and branch name.

```bash
git worktree add -b fix/example ../ownbot-example upstream/main
cd ../ownbot-example
pnpm setup:worktree
```

`setup:worktree` finds the primary Git checkout. It copies an ignored regular `.env` if one is available, keeps an existing destination, and rejects symlinks. If it has nothing to copy, use the development template. Install workspace dependencies for the new worktree using the frozen lockfile.

The development Compose file uses the fixed container name `ownbot-postgres` and publishes host port `5432`. Reuse the database service intentionally or use a separate database server and URL. Use a separate database and API `PORT` if two checkouts need to run at once. Local artifact storage permits one live API per database. Vite may pick the next free web port. If browser writes fail there, use the configured origin or add the actual origin to `TRUSTED_ORIGINS`.

## Look up a pnpm script

### Root scripts

| Script | What it runs |
| --- | --- |
| `pnpm check:docs` | Offline checks for Markdown links, instruction imports, and package scripts mentioned in guides. |
| `pnpm test` | Default Vitest suite. Database and live Docker tests require explicit opt-in. |
| `pnpm test:unit` | Vitest with Postgres and Docker test files excluded. |
| `pnpm test:postgres` | Vitest files matching `postgres.test.ts` with database verification enabled. |
| `pnpm test:postgres:single-connection` | The same suite with one DML connection per pool. |
| `pnpm test:e2e` | Web package’s Playwright harness. |
| `pnpm test:coverage` | Vitest with V8 coverage. |
| `pnpm build:production` | Builds the web app and runs the production build check. |
| `pnpm setup:worktree` | Copies eligible local development settings into a Git worktree. |
| `pnpm dev:all` | Starts and waits for Compose Postgres, migrates the configured database, and starts API, worker, supervisor, and web. Configure the supervisor and prepare the database first. |
| `pnpm typecheck` | Type-checks the TypeScript apps, libraries, and testkit. |

### Package scripts

| Script | What it runs |
| --- | --- |
| `pnpm --filter @ownbot/server dev` | API with the host env loader and TSX. |
| `pnpm --filter @ownbot/server start` | API under Node in production mode. Provide the environment explicitly. |
| `pnpm --filter @ownbot/worker dev` | Background worker with the host env loader and TSX. |
| `pnpm --filter @ownbot/worker start` | Background worker under Node in production mode. |
| `pnpm --filter @ownbot/supervisor dev` | Supervisor with the development supervisor env loader. |
| `pnpm --filter @ownbot/supervisor start` | Supervisor under Node in production mode. |
| `pnpm --filter @ownbot/model-gateway dev` | [Model gateway](../apps/model-gateway/README.md) in a container that mounts the owner's provider homes. Exits at once unless `MODEL_GATEWAY_ENABLED=true`. |
| `pnpm --filter @ownbot/web dev` | Vite development server. |
| `pnpm --filter @ownbot/web build` | Vite production assets. |
| `pnpm --filter @ownbot/web preview` | Vite preview of the build. |
| `pnpm --filter @ownbot/web e2e` | Playwright harness with fake providers and isolated Postgres. |
| `pnpm --filter @ownbot/db db:generate` | Generates Drizzle SQL and metadata. |
| `pnpm --filter @ownbot/db db:migrate` | Applies Drizzle migrations to `DATABASE_URL`. |
| `pnpm --filter @ownbot/db db:migrate:production` | Applies the checked-in migrations under a Postgres advisory lock. |

Workspace libraries without scripts use root type checking and focused Vitest runs.

## Test changes

| Layer | What to run |
| --- | --- |
| Unit and boundaries | `pnpm test:unit` or `pnpm exec vitest run path/to/test.ts` with the specific test path. Use fake providers and deterministic barriers for ordering. |
| Postgres integration | `pnpm test:postgres` against a separate, guarded database. |
| Browser workflows | Install Playwright Chromium and run `pnpm test:e2e`. |
| Docker integration | Build the required images and use the opt-in flags described below. |
| Python examples | Run the example’s focused tests from its directory. |
| Documentation | `pnpm check:docs`. Add new docs to Git so CI can see them. |

### Test databases

Start a development or dedicated Postgres service with pgvector. The Postgres suite defaults to `postgres://postgres:postgres@localhost:5432/ownbot_test`. To change the server, set `TEST_DATABASE_URL` to a URL whose database name is exactly `ownbot_test`. The harness can recreate it. Keep the app database URL separate.

```bash
docker compose up -d --wait postgres
pnpm test:postgres
```

Read stored events by `events.seq` when verifying order. Exercise fresh migrations and upgrades from existing data when you change persistence.

### Browser tests

```bash
pnpm --filter @ownbot/web exec playwright install chromium
pnpm test:e2e
```

The harness builds the web app once, then starts its own Postgres container, API, worker, and web server. It supplies fake providers and test settings. Keep real credentials and account data out of fixtures and screenshots.

### Docker tests

Read each test’s prerequisites before enabling it. Use local images built for the relevant scenario.

| Test | Opt-in and images |
| --- | --- |
| [Compose computer route](../packages/testkit/src/compose-computer-route.docker.test.ts) | `VERIFY_COMPOSE_ROUTE=1`, optionally `SANDBOX_TEST_RUNTIME=runc\|runsc`, and the test’s local node runtime image. |
| [Computer image](../packages/testkit/src/computer-image.docker.test.ts) | `VERIFY_COMPUTER_IMAGE=1` and `SANDBOX_TEST_IMAGE` set to the pinned local image ID. |
| [Egress](../packages/testkit/src/sandbox-egress.docker.test.ts) | `VERIFY_SANDBOX=1`, `SANDBOX_TEST_IMAGE`, `SANDBOX_PROXY_TEST_IMAGE`, and the test’s local fixture image. |
| [Personal provider homes](../packages/testkit/src/personal-provider-homes.docker.test.ts) | `VERIFY_SANDBOX=1`, `SANDBOX_TEST_IMAGE`, `SANDBOX_PROXY_TEST_IMAGE`, and `SANDBOX_TEST_RUNTIME=runc\|runsc`. |
| [Screen](../packages/testkit/src/sandbox-screen.docker.test.ts) | Same sandbox image variables and fixture image. The Web access check also needs `VERIFY_SCREEN_OPEN_EGRESS=1` and host firewall setup. |
| [Sandbox](../packages/testkit/src/sandbox.docker.test.ts) | Same sandbox image variables. |
| [Provider configuration](../packages/testkit/src/provider-config.docker.test.ts) | `VERIFY_PROVIDER_CONFIG=1` with a built computer image. |
| [Provider download](../packages/testkit/src/provider-install.docker.test.ts) | `VERIFY_PROVIDER_DOWNLOAD=1` with the built computer image ID. This check downloads pinned provider releases. |

The egress suite also checks that revoking a member’s Web access grant closes a running computer. Set `VERIFY_MEMBER_WEB_ACCESS=1` and `VERIFY_DATABASE=1` alongside the egress flags, configure the guarded Postgres test database, and [install the host firewall](computers.md#install-the-host-firewall).

The computer image, sandbox, egress, and screen tests create computers on `runc`. Set `SANDBOX_TEST_RUNTIME=runsc` to run them on gVisor after [registering it with Docker](computers.md#gvisor-runtime).

After building the computer image, run the image verification with its local ID.

```bash
SANDBOX_TEST_IMAGE="$(docker image inspect ownbot-agent-computer:6.2 --format '{{.Id}}')" \
  VERIFY_COMPUTER_IMAGE=1 pnpm exec vitest run packages/testkit/src/computer-image.docker.test.ts
```

### Garage artifact integration test

Use a disposable Garage container and a test bucket. From the checkout root, start a local instance with the same image and configuration as the production profile.

```bash
GARAGE_RPC_SECRET="$(openssl rand -hex 32)" docker run --rm -d \
  --name ownbot-s3-test --runtime runc --env GARAGE_RPC_SECRET \
  --publish 127.0.0.1:13900:3900 \
  --mount "type=bind,source=$PWD/infra/compose/garage.toml,target=/etc/garage.toml,readonly" \
  --entrypoint /garage dxflrs/garage:v2.3.0 server --single-node
docker exec ownbot-s3-test /garage status
```

Create the test bucket and key using the [Garage provisioning commands](../infra/compose/README.md#run-garage-for-artifact-storage). Replace `c --profile garage exec -T garage` with `docker exec ownbot-s3-test` and use `ownbot-s3-test` for the bucket name. Export `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` from the test key in your shell. Run the opt-in test from the checkout root, then stop the disposable container.

```bash
VERIFY_S3=1 S3_ENDPOINT=http://127.0.0.1:13900 S3_BUCKET=ownbot-s3-test \
  S3_REGION=garage S3_PATH_STYLE=true \
  pnpm exec vitest run packages/adapters/src/s3-artifact-store.test.ts
docker stop ownbot-s3-test
```

## Change the database schema

1. Change [schema.ts](../packages/db/src/schema.ts) and run `pnpm --filter @ownbot/db db:generate`.
2. Review the generated SQL and metadata in [drizzle](../packages/db/drizzle). Keep the generated schema changes intact.
3. If existing rows need a backfill, create a compatible column first. Generate a separate data migration and write the backfill there.
4. Once the backfill is in place, update the schema and generate the constraint migration.
5. Apply and verify on the development database, then run `pnpm test:postgres` for fresh and upgrade paths.

```bash
pnpm --filter @ownbot/db db:generate --custom --name=backfill_example
pnpm --filter @ownbot/db db:migrate
```

See the [database rules](../packages/db/AGENTS.md) and [production upgrade guide](self-hosting.md#upgrade).

## Keep import boundaries

```bash
pnpm exec vitest run apps/server/src/architecture-boundary.test.ts apps/web/src/web-boundary.test.ts
```

Keep transport and Hono logic in API routes. Put authorization and orchestration in services. Use shared schemas at the API and frontend boundary. Keep the runner independent of the API and worker entry points. Add characterization coverage before moving code across a boundary.

## Debug and log

| Symptom | First check |
| --- | --- |
| App loads but requests fail | Vite’s proxy target, the API port, trusted origins, and `/health`. |
| A chat is admitted but does not progress | Worker startup and database connectivity. |
| Chat history looks wrong after reconnect | Stored event order and the client cursor. |
| A provider is unavailable | Supervisor readiness, installed image IDs, and provider readiness. |
| File upload fails at startup | Shared artifact directory and permissions on both services. |

Use the shared logger. Keep secrets, capability paths, private URLs, request bodies, and real interaction data out of logs. Use request and run IDs to correlate events. Set `LOG_COLOR=off` for collected logs and see [Troubleshooting](troubleshooting.md) before sharing diagnostics.

## Measure local capacity

Set `METRICS_PORT` separately on each process to enable its Prometheus text endpoint. For example, start the API with `METRICS_PORT=9430 pnpm --filter @ownbot/server dev` and the worker with `METRICS_PORT=9431 pnpm --filter @ownbot/worker dev`. Scrape `http://127.0.0.1:9430/metrics` and `http://127.0.0.1:9431/metrics`. Use `127.0.0.1` in scrape targets. The optional supervisor exposes its computer metrics at `http://127.0.0.1:4300/metrics`.

The API reports active run and change SSE connections, queued durable runs, the oldest queued run's age, and submission-to-admission latency. Worker histograms cover run creation to lease claim dispatch, dispatch to committed lease, lease to CLI computer readiness, first visible text, reasoning, or tool call, and total run time. Computer readiness histograms sample sandboxed CLI runs. The separate first-frame measurement in the load harness includes event persistence and SSE delivery. Supervisor RSS sums the cgroup RSS on v1 and anonymous resident memory on v2. Compare `ownbot_computers_rss_samples` with `ownbot_computers_active` for coverage.

DB pool wait measures transaction acquisition through the initial `BEGIN` reply. NOTIFY metrics count calls from OwnBot SQL and the job-outbox trigger per observed commit, including autocommit statements that send notifications. PostgreSQL can coalesce repeated notifications during a commit. Graphile's separate pool is outside these DB metrics.

Run the opt-in S0 harness against a local Postgres server with the dedicated `ownbot_test` database and a test role allowed to create scratch databases.

```sh
TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/ownbot_test pnpm --filter @ownbot/testkit load:s0
```

The harness migrates a scratch database and starts local API and worker processes with the existing scripted fake provider. It runs bursts of 50, 100, and 200 turns with separate test members per concurrent turn. Output includes client p50, p95, and p99 first-frame and total timings in milliseconds and per-burst histogram summaries. This profile exercises the API, queue, worker, Postgres, and SSE. Computer resource metrics come from scrapes of a supervisor with computers running.

`DB_POOL_MAX` defaults to 10 per application DML pool. Set `REALTIME_DATABASE_URL` to a direct or session-pooled connection to the same database when separating LISTEN traffic. It defaults to `DATABASE_URL`. Graphile Worker and reconciliation still use `DATABASE_URL` and require session-capable connectivity.

## Build production images

Use the [image build script](../apps/server/production/build-image.sh) used by CI. Prepare workspace dependencies before building the computer image. The script defaults to `linux/amd64`. Set `OWNBOT_IMAGE_PLATFORM=linux/arm64` or pass `--platform linux/arm64` for an arm64 build. Run each target from the checkout root with a Buildx builder that can run the target architecture.

```bash
for service in app edge supervisor agent-computer egress-proxy; do
  bash apps/server/production/build-image.sh "$service" \
    --load --provenance=false --tag "ownbot-local-$service:dev"
done
```

Use the emitted local image ID for supervisor testing. Use the release manifest for a published deployment. See [Releasing](releasing.md) for the workflow.

## Stop the stack

Stop the foreground processes with `Ctrl+C`. Run `docker compose stop postgres` to stop development Postgres and retain its volume.
