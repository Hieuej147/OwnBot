# Self-host OwnBot

Run the production Compose stack on a trusted Linux host. The stack serves the web app over HTTPS, keeps durable state in Postgres, and can run Docker computers for bots.

## Prepare the host

| Requirement | What to prepare |
| --- | --- |
| VPS | Use Ubuntu 24.04 LTS on amd64 or arm64 with at least 4 vCPU, 8 GB RAM, and 80 GB disk. Allow extra disk space for computer images and backups. |
| Docker Engine and Compose | Use Docker Engine 28 or newer and Compose with access to the release images and the local Docker socket. The API and Caddy use a private application bridge. |
| DNS and HTTPS | Point a hostname such as `bot.example.com` at the host. Allow inbound TCP 80 and 443 for Caddy, plus UDP 443 for HTTP/3 if needed. Reserve host loopback port 15432 for Postgres and port 4300 when using computers. See the [Docker firewall guidance](../infra/compose/README.md#pull-and-start). |
| Identity provider | Register an OAuth or OpenID Connect application and know the verified email of the initial owner. |
| Release | Use a successful publish run, its manifest, and a checkout of the same tag. |
| Storage | Provide space for Postgres, file artifacts, Caddy data, and computer volumes if enabled. Keep backups off the host. |

## Quick start with cloud-init

1. Point your domain at a fresh Ubuntu 24.04 VPS and register a [sign-in callback](#configure-sign-in) for it. Use an SSH key with the VPS provider. The bootstrap allows inbound TCP on ports 22, 80, and 443.
2. Paste [the cloud-init template](../infra/cloud-init/user-data.yaml) into the VPS user-data field. Replace the domain, bootstrap owner email, and `v0.0.0` at the bottom with your own values and a tag that has a [public release manifest](releasing.md#save-the-release-manifest).
3. Wait for `sudo cloud-init status --wait` to finish. Bootstrap installs Docker from its official apt repository, checks the release against its source tag and GHCR, and prepares the base stack and computer overlay under `/srv/ownbot`. The generated keys and passwords are in `/srv/ownbot/infra/compose/.env` with mode `0600`.
4. Configure the identity provider settings with `sudoedit /srv/ownbot/infra/compose/.env`, then run `sudo ownbot-bootstrap --start`. This starts the stack, verifies HTTPS, takes the first local backup, and enables the backup and health timers. To start on first boot, provision the two Google OAuth settings in the optional file shown in the template. VPS providers can retain user data, so use the SSH step for credentials you want to keep out of user data.

The `ownbot` service user has Docker access. Provider CLIs still need their own connection. For Web access on bot computers, install the [computer egress firewall](computers.md#install-the-host-firewall) separately. Use `sudo journalctl -u cloud-final` for cloud-init diagnostics and [verify sign-in and a chat](#start-and-verify) after startup.

For existing hosts managed by a deployment panel, see [Coolify and Dokploy](deploy-coolify-dokploy.md).

### Oracle Ampere A1

Choose the arm64 Ubuntu 24.04 image. Allow inbound TCP 80 and 443 in the VCN Security List attached to the instance's subnet and in the Oracle image's iptables rules. Allow UDP 443 in both places if you use HTTP/3. Preserve the image's existing iSCSI rules and remove the `ufw` commands from the cloud-init template before launch. [Oracle Security Lists](https://docs.oracle.com/en-us/iaas/Content/Network/Concepts/securitylists.htm), [Oracle platform image firewall guidance](https://docs.oracle.com/en-us/iaas/Content/Compute/References/images.htm#essential-firewall-rules)

## Pin a release

1. In GitHub Actions, open the successful **Publish production images** run for your version tag. Download its `release-manifest-<tag>-<attempt>` artifact.
2. Compare the manifest’s release and commit with your checkout. Save a copy for recovery. The workflow checks that all five multi-architecture indexes and both platform manifests in each index are accessible anonymously. Docker selects the image for the host architecture.
3. Copy [the Compose environment template](../infra/compose/.env.example) to `infra/compose/.env`. Restrict the file to mode `0600`. Copy the image prefix and digests from that manifest as one set.
4. Set `OWNBOT_HOST`, the owner email, and the identity provider values. Generate two independent hex passwords with `openssl rand -hex 32` for `POSTGRES_PASSWORD` and `OWNBOT_DB_PASSWORD`. Generate independent values for `BETTER_AUTH_SECRET` and `OWNBOT_SECRETS_KEY` with `openssl rand -base64 32`.

Compose initializes the database and application role on the first start of a fresh Postgres volume. Editing the environment file later does not change an existing database password. Keep the environment with your recovery material. See [Configuration](configuration.md#set-production-only-values).

## Configure sign-in

Register a redirect URI on the same origin people will open in their browsers.

| Provider | Callback on `https://bot.example.com` | Settings |
| --- | --- | --- |
| Google | `/api/auth/callback/google` | `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET` |
| Microsoft | `/api/auth/callback/microsoft` | `MICROSOFT_OAUTH_CLIENT_ID`, `MICROSOFT_OAUTH_CLIENT_SECRET`, optional `MICROSOFT_OAUTH_TENANT_ID` |
| Okta | `/api/auth/oauth2/callback/okta` | `OKTA_OAUTH_CLIENT_ID`, `OKTA_OAUTH_CLIENT_SECRET`, `OKTA_OAUTH_ISSUER` |
| Generic OIDC | `/api/auth/oauth2/callback/oidc` | `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_ISSUER`, optional `OIDC_NAME` |

Use a directory-specific Microsoft tenant if you also configure `SIGNIN_ALLOWED_EMAIL_DOMAINS`. The first address in `INITIAL_ADMIN_EMAILS` must match the owner’s verified sign-in address. Provider sign-in is required in production.

## Start and verify

Follow the [Compose runbook](../infra/compose/README.md#pull-and-start) for the exact commands and the computer overlay. The base stack can serve remote agents with computers disabled. Add the overlay for provider CLIs and local computers.

Caddy takes the public requests. It serves the web build and forwards `/api`, `/api/*`, and `/health` to the loopback API. With computers, it forwards `/screen/*` to the separate relay. If you replace Caddy, preserve streaming responses, forward WebSocket upgrades on the screen path, and serve the app and relay on the configured HTTPS origin. Keep API, relay, supervisor, and Postgres listeners off the public network. The [Caddyfile](../infra/compose/Caddyfile) shows the frontend routing and security headers.

Check the deployment after Compose comes up.

```bash
curl -fsS https://bot.example.com/health
```

1. Check Postgres, API, and worker health in Compose and verify that Caddy is running. If you included computers, check supervisor health too.
2. Check that `migrate` exited successfully. Compose gates API and worker startup on that exit.
3. Open the browser URL. Sign in with the bootstrap owner address.
4. Create a bot and send a test message. For a CLI bot, install and connect a [provider](providers.md) first.
5. Open **People** to issue invitations. Send each invitation link to its intended recipient. See [Members](members.md).

## Put Cloudflare in front of OwnBot

1. Deploy directly with the DNS record set to **DNS only**. Follow [Start and verify](#start-and-verify) and check that Caddy has a valid HTTPS certificate.
2. Set `OWNBOT_EDGE_PROXY=cloudflare` in `infra/compose/.env` and recreate Caddy with `c up -d --no-deps caddy`. Use the `c` command from the [Compose runbook](../infra/compose/README.md#pull-and-start).
3. Turn on the orange cloud for the app's DNS record right after Caddy starts. Switch Caddy first so it can identify visitors as soon as Cloudflare begins sending traffic. Visitors reaching the origin directly may be refused until their DNS caches pick up the change.
4. In Cloudflare's **SSL/TLS** settings, choose **Full (strict)**. Keep HTTP on port 80 and let `/.well-known/acme-challenge/*` reach Caddy without a Cloudflare redirect, cache rule, or challenge so Caddy can renew the certificate. Keep WebSockets enabled if you use computers.
5. From outside the host, open `https://bot.example.com/health` through Cloudflare and check for HTTP 200. Sign in, send a chat, and verify live updates. With computers enabled, open a screen and terminal. A direct HTTPS request to the origin from outside Cloudflare should be dropped.

Cloudflare decrypts requests and responses and can see their content. Its free plan limits request bodies to [100 MB](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/4xx-client-error/error-413/). Keep caching off for `/api` and `/api/*`. Bot challenges on those paths break the mobile app. Chat streams send a comment every 15 seconds when idle. Screen and terminal WebSockets send a ping every 30 seconds.

As a second layer, you can restrict inbound TCP ports 80 and 443 in your VPS provider's firewall to the [published Cloudflare IPv4 and IPv6 ranges](https://www.cloudflare.com/ips/) once the proxied hostname works. Keep port 80 reachable through Cloudflare for HTTP-01. When Cloudflare changes its ranges, recheck the [list shipped with OwnBot](../infra/compose/Caddyfile.cloudflare) and any firewall rules. Update to an edge image with the current ranges.

To go back, reopen ports 80 and 443 to direct traffic if you restricted them. Set `OWNBOT_EDGE_PROXY=direct` and recreate Caddy, then turn off the orange cloud for the DNS record. Check HTTPS again after the DNS change takes effect.

## Upgrade

On a cloud-init deployment or a matching checkout at `/srv/ownbot`, use the [host updater](../infra/compose/README.md#update-with-the-host-command) for stable releases. It verifies a newer manifest, pulls the pinned images, takes a pre-update backup, and runs migrations before starting new replicas. S3-enabled releases with bridge support roll one API or worker at a time. Older releases and single-replica local storage use a maintenance window. If the live smoke check fails, it restores the previous checkout, settings, and release manifest and starts the cached stack. The optional timer sends a notification by default. Set `OWNBOT_UPDATE_AUTO_APPLY=1` to let the timer apply updates.

See the [updater's wait and apply options](../infra/compose/README.md#update-with-the-host-command) and the [notice for queued messages](troubleshooting.md#a-run-or-routine-appears-stuck).

To increase API and worker capacity on one host, use the [Compose replica settings](configuration.md#size-the-production-compose-stack) and [connection budget](../infra/compose/README.md#scale-api-and-worker-replicas).

For a manual upgrade or a custom Compose deployment, follow these steps.

1. Read the change and migration notes for the target version. Back up Postgres, files, and computer volumes before deploying.
2. Save the old checkout, manifest, and settings. Use the new checkout that matches the new manifest.
3. Update the image prefix and digests together. Keep the host settings, secrets, and deployment namespace stable.
4. Pull and start using the [Compose runbook](../infra/compose/README.md#pull-and-start). If the previous release ran Caddy as root, [prepare its existing volume](../infra/compose/README.md#prepare-an-existing-caddy-volume) before starting the new edge image. Re-run the [host firewall setup](computers.md#install-the-host-firewall) if the release changes the bridge rules.
5. Check the migration result, health, owner sign-in, and a chat run. Verify a screen if computers are enabled.

Migrations apply before the new API and worker start. Before reverting images, check whether the older release can use the migrated schema. If it cannot, recover the matching pre-upgrade database and volumes on an isolated host before moving traffic.

## Container permissions and limits

Postgres starts as the image's `postgres` user with all Linux capabilities dropped. Caddy runs as UID and GID 10001. Its launcher drops its identity-changing privileges and keeps only `NET_BIND_SERVICE` in the running Caddy process so it can listen on host ports 80 and 443. Both containers use a read-only root filesystem, explicit writable mounts, and `no-new-privileges`. Postgres defaults to 256 PIDs and 1 GiB of memory. Caddy defaults to 128 PIDs and 256 MiB of memory.

If your existing Caddy volume was created by a root-running release, [update its ownership](../infra/compose/README.md#prepare-an-existing-caddy-volume) before starting the hardened edge image. This also applies to a volume restored from one of those releases.

## Retain audit events

OwnBot keeps audit events indefinitely by default. To expire them, set `AUDIT_RETENTION_DAYS` in `infra/compose/.env`, recreate the worker, and confirm that the migration completed. The worker removes up to 500 events at startup and per 30-second maintenance sweep. It preserves audit rows for active runs and decisions that surviving outcomes still reference. Each deletion batch logs the row count and cutoff.

The database continues to reject direct updates, deletes, and truncation on the audit table. Backups taken before a purge can still contain the expired events and follow their own retention schedule.

## Back up data

The [backup script](../apps/server/production/backup.sh) creates a checked Postgres dump and archives managed volumes. These include artifacts, Caddy data, supervisor state, and applicable computer and provider volumes. With `--quiesce`, it pauses job pickup and gives active runs up to 30 minutes to finish. If the wait expires, it reports that work may be interrupted and gives the remaining run count when available. It stops app services and bot containers, restarts the Compose services it stopped, and clears its drain so queued work resumes. Plan for downtime.

Run from the production checkout. Choose an absolute destination on the appropriate backup disk. For a base-only deployment, stop Caddy, API, and worker so only Postgres remains running. Run the backup without `--quiesce`, then restart the stopped services.

```bash
backup_dir="$PWD/ownbot-backups"
bash apps/server/production/backup.sh --quiesce "$backup_dir"
```

| Backup item | Keep with the snapshot |
| --- | --- |
| Database and Docker volumes | The complete snapshot directory and checksum files. |
| Release metadata | The matching manifest and checkout revision. |
| Environment and secrets | A separate protected copy of the Compose environment and secrets, including the original `OWNBOT_SECRETS_KEY` and supervisor key. |
| Encrypted or offsite storage | The age identity needed to decrypt snapshots and the configuration needed to retrieve them. |

The optional [backup environment template](../infra/systemd/backup.env.example) covers retention, age encryption, mounted destinations, and rclone. The script requires age encryption for its rclone upload path.

### Back up with Garage

Follow the [Garage provisioning steps](../infra/compose/README.md#run-garage-for-artifact-storage). To send encrypted `backup.sh` snapshots to the same bucket, provision a separate read/write key for the backup job and use the `backups/` prefix. Garage grants permissions at the bucket level. Use a dedicated backup bucket if the two keys need separate access scopes.

As the backup service user, add this remote to a protected rclone config file. Supply the backup key ID and secret through `rclone config`. Use the same endpoint and region as the artifact bucket.

```ini
[garage]
type = s3
provider = Other
env_auth = false
endpoint = http://172.30.91.10:3900
region = garage
force_path_style = true
no_check_bucket = true
```

Set `OWNBOT_BACKUP_REMOTE=garage:ownbot-artifacts/backups`, `OWNBOT_BACKUP_RCLONE_CONFIG` to the absolute config path, and `OWNBOT_BACKUP_AGE_RECIPIENTS_FILE` to the age recipients file in the [backup service environment](../infra/systemd/backup.env.example). The script leaves Garage running and verifies the encrypted upload. Keep another backup copy outside the Garage host's failure domain.

The Postgres dump contains S3 artifact metadata. To capture the object bytes alongside a dump, stop application writes, copy `garage:ownbot-artifacts/artifacts` to protected independent storage with `rclone copy`, and take the database backup in the same maintenance window. Restore that object snapshot to the `artifacts/` prefix before starting the restored application. The regular volume archive and restore drill cover local artifact storage.

### Point-in-time recovery

For a database that can return to any moment, not only the last nightly dump, enable [point-in-time recovery](../infra/compose/README.md#point-in-time-recovery). It archives WAL continuously and takes scheduled base backups to Garage or another S3-compatible store, encrypted on the host. The runbook covers [restoring to a point in time](../infra/compose/README.md#restore-to-a-point-in-time).

## Monitor backups and health

The [backup and health timers](../infra/compose/README.md#install-backup-and-health-timers) run a daily backup and a health check every five minutes. The health check probes HTTPS through local Caddy, checks required containers, and reports stale backups. During a backup it continues checking backup freshness while the application containers may be intentionally stopped.

A backup counts as successful after local publication, any configured offsite verification, and retention finish. The health check uses a completion marker that the current backup script writes at the end. Run one successful backup before enabling the health timer on an existing deployment. A failed offsite upload still leaves the verified local snapshot available for recovery.

Failures exit non-zero and trigger a systemd unit that writes to the journal. Optionally set `OWNBOT_ALERT_COMMAND` to send the alert through an existing operator channel. Inspect the failed backup or health unit for details. The alert unit records the unit name and a short message.

## Test a restore

Use a separate Linux Docker host with the matching Compose files, images, and a prepared recovery environment, including variables needed to parse the computer overlay. The proof refuses existing production resources and uses a fresh project name. Use the completed directory from the backup command.

```bash
read -r -p 'Completed snapshot directory: ' snapshot_dir
bash infra/compose/backup-drill.sh --project ownbot-drill \
  --env-file infra/compose/.env "$snapshot_dir"
```

For an encrypted snapshot, add `--identity` with the path to the age identity file. The drill verifies checksums, table row counts, and volume labels, then removes its staging resources. To keep the restored database and volumes for inspection, run [restore.py](../infra/compose/restore.py) directly with the same arguments and a fresh project name. It leaves only Postgres running in that recovery project. Plan and verify the cutover separately.

## Read logs

Use the Compose command defined in the [runbook](../infra/compose/README.md). Start with the failing service.

```bash
c ps -a
c logs --tail 100 migrate api worker
```

The app emits structured logs. Caddy removes authorization and cookie headers and redacts capability paths and query values in its access logs. Remove any remaining secrets, private URLs, and user data before sharing diagnostics. See [Troubleshooting](troubleshooting.md).
