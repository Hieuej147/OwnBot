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
| Screen disconnects after a restart | The panel follows the active computer. If its desktop is off, select **Open screen**. If it still cannot connect, check the HTTPS relay origin and proxy WebSocket forwarding. |

## Mobile alerts do not arrive

Open **Settings → This phone** on your phone. Check **Push notifications** and the switch under **Notification types** for the alert you're expecting.

| What the app shows | What to check |
| --- | --- |
| **This host has push notifications turned off.** | Set `OWNBOT_MOBILE_PUSH_ENABLED=true` for both the API and worker, then recreate both services so they read the setting. In production Compose, use `c up -d --force-recreate api worker` with the [Compose command for your stack](../infra/compose/README.md#pull-and-start). |
| **This build has no push support.** | On Android, build and install an APK with both `OWNBOT_EXPO_PROJECT_ID` and the Firebase app file set through `OWNBOT_ANDROID_GOOGLE_SERVICES_FILE`. See [push setup](../apps/mobile/README.md#set-up-optional-push-notifications). |
| **Allow notifications in your device settings to turn them on.** | Allow OwnBot notifications in the phone's system settings, then turn on **Push notifications** in OwnBot. |
| **Could not check notification settings.** or **Could not load notification types.** | Check whether the app can reach your host and is still signed in. |
| **Could not change notification settings. Try again.** | Check connectivity to your host and Expo, then retry. For Android registration, check that the Firebase app file matches the APK's package name. |

If **Push notifications** is on and Android alerts still don't arrive, check the phone's system permission and the Firebase Cloud Messaging v1 service-account credential in your Expo project's Android push credentials. If Expo enhanced push security is enabled, set `OWNBOT_EXPO_ACCESS_TOKEN` in the worker's environment and recreate the worker.

## An update cannot pull an image

The updater reports Docker's reason after four attempts. If downloads repeatedly fail with `connection reset by peer` on an IPv6 address, the host's IPv6 route to the registry download servers is unreliable. Every image is pinned by digest, so the network path does not change what is installed.

If clients reach the host only through IPv4 or through a proxy such as Cloudflare, you can disable IPv6 on the host. First confirm that the hostname has no `AAAA` record pointing directly at the host, and that the provider firewall covers the addresses that stay enabled. Otherwise, fix the IPv6 route with your hosting provider. Then rerun the update.

## Egress is blocked

A refusal with Web access off can mean a host is outside the bot’s configured list or the operator’s ceiling. Check both and keep the approved provider hosts in mind. An HTTP endpoint or a private address can also be blocked by the remote-agent or MCP origin policy. Match the exact origin, including scheme and port.

With Web access on, a firewall requirement means the supervisor could not attest the routed bridge. Check the [host firewall setup](computers.md#install-the-host-firewall). If the rules are present and the refusal comes and goes, the probe may be timing out on a busy Docker host. Raise the probe timeouts in the [supervisor settings](configuration.md#configure-the-supervisor). Host, private network, and metadata destinations remain blocked in both computer modes.

## A run or routine appears stuck

Check worker readiness, then open the thread or routine history. A waiting call may require approval or input. This state can persist until a person answers. Check whether the bot or thread was archived or the actor’s access was revoked.

For slow or interrupted output, check the [provider reconnect status](overview.md#runs-tools-and-approvals) and [run limits](configuration.md#set-run-and-routine-limits).

While a submitted message is queued for host maintenance, chat can show **OwnBot is about to update. Your message runs right after.** or **OwnBot is making a backup. Your message runs right after.** The worker can pick up the message when the pause ends. See [updates](../infra/compose/README.md#update-with-the-host-command) and [backups](self-hosting.md#back-up-data).

Use the relevant [CI test](development.md#test-changes) to reproduce with a fake provider when reporting a bug.
