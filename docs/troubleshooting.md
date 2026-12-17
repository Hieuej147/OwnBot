# Troubleshooting

Find the first failing service. Compare its configuration to the [development](development.md) or [production](self-hosting.md) setup and keep credentials out of diagnostic output.

## Web app or API cannot start

| Symptom | What to check |
| --- | --- |
| Docker cannot bind port `5432` or the name `ownbot-postgres` already exists | The development Compose service uses a fixed container name and host port. Check for another worktree or a local Postgres process. |
| API bind fails | Check whether another API is using `PORT`. Match Vite’s proxy target to the port you choose. |
| Vite prints a different port | Open the printed URL. Add that exact origin to `TRUSTED_ORIGINS` if browser writes are refused. |
| `DATABASE_URL is required` | Check whether the env loader found the root `.env` or the fallback. Production starts need an explicitly supplied environment. |
| Postgres is unavailable | Run `docker compose ps` and inspect the database logs. Wait for `docker compose up -d --wait postgres` to succeed before migrating. |
| Database `ownbot_dev` does not exist | On a fresh dev database, run `docker compose exec -T postgres createdb -U postgres ownbot_dev`, then migrate it. |
| Production API or worker never starts | Check the `migrate` service’s exit status and logs. Both services depend on successful migrations. |
| API starts but uploads are unavailable | Check the shared writable artifact location and the `artifact.storage_unavailable` log event. |

## Sign-in fails

| Symptom | What to check |
| --- | --- |
| `Production requires an identity provider` | Configure an OAuth or OIDC provider, the auth secret, the HTTPS origin, and the bootstrap email. |
| Sign-in returns to the wrong origin | Compare `BETTER_AUTH_URL`, the exact provider callback, and the browser URL. |
| Invitation or domain refusal | Use a valid invitation, the same verified email, and a domain allowed by host settings. |
| Secret storage prevents startup | Restore the original `OWNBOT_SECRETS_KEY` associated with the database. |

See [sign-in setup](self-hosting.md#configure-sign-in) and [Members](members.md).

## Database tests refuse to run

The test harness accepts only a database named `ownbot_test` in `TEST_DATABASE_URL`. The error names the database it rejected. Point it at a separate test database on a Postgres instance with pgvector. Use [test database setup](development.md#test-databases) and keep app data out of the test database.

## Computer or provider is unavailable

| Symptom | What to check |
| --- | --- |
| Supervisor `/health` is not ready | Verify access to the local Docker socket and that both pinned images are present. In Compose, set the socket’s numeric GID in `OWNBOT_DOCKER_GID`. |
| Supervisor rejects an image | Configure a digest reference or a local image ID. A tag alone does not satisfy the pin check. |
| Supervisor requests fail | Check the loopback URL and matching supervisor token. Keep supervisor, master, and screen keys distinct. |
| Provider shows **Unavailable** | Enable the Docker sandbox and resolve supervisor readiness first. |
| Provider is installed but signed out | Open **Settings → Providers** and complete the displayed connection flow. Confirm the provider becomes ready before running a bot. |
| Provider sign-in fails or expires | Retry the connection from the provider page. Check the network path and confirm that the provider home volume persists across restarts. |
| Screen disconnects after a restart | Reopen the panel to obtain a capability for the new computer generation. Check the HTTPS relay origin and proxy WebSocket forwarding. |

## An update cannot pull an image

The updater reports Docker's reason after four attempts. If downloads repeatedly fail with `connection reset by peer` on an IPv6 address, the host's IPv6 route to the registry download servers is unreliable. Every image is pinned by digest, so the network path does not change what is installed.

If clients reach the host only through IPv4 or through a proxy such as Cloudflare, you can disable IPv6 on the host. First confirm that the hostname has no `AAAA` record pointing directly at the host, and that the provider firewall covers the addresses that stay enabled. Otherwise, fix the IPv6 route with your hosting provider. Then rerun the update.

## Egress is blocked

A refusal with Web access off can mean a host is outside the bot’s configured list or the operator’s ceiling. Check both and keep the approved provider hosts in mind. An HTTP endpoint or a private address can also be blocked by the remote-agent or MCP origin policy. Match the exact origin, including scheme and port.

With Web access on, a firewall requirement means the supervisor could not attest the routed bridge. Check the [host firewall setup](computers.md#install-the-host-firewall). If the rules are present and the refusal comes and goes, the probe may be timing out on a busy Docker host. Raise the probe timeouts in the [supervisor settings](configuration.md#configure-the-supervisor). Host, private network, and metadata destinations remain blocked in both computer modes.

## A run or routine appears stuck

Check worker readiness, then open the thread or routine history. A waiting call may require approval or input. This state can persist until a person answers. Check whether the bot or thread was archived or the actor’s access was revoked.

Use the relevant [CI test](development.md#test-changes) to reproduce with a fake provider when reporting a bug.
