# AGENTS.md

OwnBot is a self-hosted AI bot host. The owner can invite members. The host keeps durable state in Postgres and runs bots through configured models, provider CLIs, or remote AG-UI adapters.

## Security and data

- Validate client input and check ownership for every client-supplied thread, message, or run ID. Scope thread and message queries by `user_id`.
- Keep the same `404 {"error":"not_found"}` for malformed, missing, and unauthorized resource IDs wherever the API uses a hidden 404.
- Send tool calls through `govern()` for policy, audit, and effect deduplication. Preserve checks that ask before effects, including the approval fallback for eligible host tools requested by remote agents. See [Architecture](docs/overview.md#runs-tools-and-approvals) for the final policy defaults.
- Keep secrets, private URLs, and real user data out of commits, fixtures, logs, responses, and screenshots. Use the shared logger for redaction and correlation IDs.
- Add no assistant-cloud dependency. Use explicitly configured external endpoints and respect sandbox egress. Telemetry in a library, service, or CLI does not rule it out: turn it off where a setting exists. Disable auto-update for provider CLIs. Keep login tokens out of Postgres, logs, and responses.

## Architecture and directory rules

Read [Architecture](docs/overview.md) for the system map and [Development](docs/development.md) for setup. Before editing a directory, read its instructions and any instructions on the path from the root. Read each affected area when a change crosses a boundary.

| Area | Responsibility and local rules |
| --- | --- |
| `apps/server` | HTTP, auth, API, and SSE. [Server rules](apps/server/AGENTS.md) |
| `apps/web` | Web client and E2E. [Web rules](apps/web/AGENTS.md) |
| `apps/worker` | Job execution and recovery using the runner. |
| `apps/model-gateway` | Host-only provider credential storage access, refresh, and inference. [Gateway rules](apps/model-gateway/AGENTS.md) |
| `packages/runner` | Run lifecycle and governed tools. [Runner rules](packages/runner/AGENTS.md) |
| `packages/db` | Drizzle schema, repositories, and migrations. [Database rules](packages/db/AGENTS.md) |
| `packages/contracts` | Shared wire schemas. [Contract rules](packages/contracts/AGENTS.md) |
| `apps/supervisor`, `apps/agent-computer` | Host-side orchestration and the isolated runtime. [Supervisor rules](apps/supervisor/AGENTS.md), [Computer rules](apps/agent-computer/AGENTS.md) |
| `packages/agent-kit` | Python remote agent library. [Agent Kit rules](packages/agent-kit/AGENTS.md) |
| `infra/kubernetes` | Kubernetes sandbox and control-plane deployment. [Kubernetes manifests](infra/kubernetes/README.md) |
| `packages/testkit`, `infra/compose` | Test fixtures and harnesses, and [production deployment](infra/compose/README.md). |

## Code and tests

- Keep changes focused. Check real types and call sites before using an API. Reuse shared contracts. Add characterization coverage before reorganizing a boundary.
- Keep code, comments, test names, log and error messages, commits, and PR descriptions in English. Preserve multilingual fixture data.
- Pin exact dependency versions at least 14 days old. Record the version and license, use `--ignore-scripts`, and get approval for new dependencies or install scripts.
- Reproduce bugs with a failing test first. Use controllable barriers for ordering tests and read stored events by `events.seq`. Keep test databases and credentials separate from the app.
- Run the gates in [CONTRIBUTING.md](CONTRIBUTING.md) and the focused tests for the change. Use fake providers for automated tests. Report actual results and skipped checks.

## Pull requests

Target `main`, describe what changed and why, and keep each PR focused. Record test results and any risk. Use sample data in UI screenshots. Merge only after CI is green. Agents must have explicit authorization to push, open a PR, or merge.
