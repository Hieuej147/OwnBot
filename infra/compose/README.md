# Production Compose runbook

Deploy a pinned image set on a Linux Docker host. Use the [self-hosting guide](../../docs/self-hosting.md) for DNS, identity providers, backups, and upgrades.

For a fresh Ubuntu 24.04 VPS on amd64 or arm64, start with [cloud-init](../../docs/self-hosting.md#quick-start-with-cloud-init). For a panel-managed deployment, follow [Coolify and Dokploy](../../docs/deploy-coolify-dokploy.md).

On Oracle Ampere A1, allow TCP 80 and 443 in the VCN Security List and in the Oracle Ubuntu image's iptables rules. For first-boot setup and optional HTTP/3, follow the [Oracle Ampere A1 instructions](../../docs/self-hosting.md#oracle-ampere-a1).

## Prepare the files

1. Check out the release that matches the version and commit in `release-manifest.txt`. Get the manifest from the successful [publish workflow](../../docs/releasing.md).
2. Copy [this directory’s environment template](.env.example) to `infra/compose/.env` and set mode `0600`. Set the hostname, database passwords, app keys, bootstrap email, and identity provider credentials. Copy the image prefix and digests from the manifest.
3. For the computer overlay, set `OWNBOT_DOCKER_GID` to the Docker socket group ID and configure the supervisor token, master key, and screen key. Pull the computer and egress proxy images before starting the supervisor.

Run this command on a host with the standard socket path to get its numeric group ID.

```bash
stat -c '%g' /var/run/docker.sock
```

## Pull and start

From the checkout root, define the Compose command for the stack you will deploy.

```bash
c() {
  docker compose --env-file infra/compose/.env \
    -f infra/compose/docker-compose.prod.yml \
    -f infra/compose/docker-compose.computers.yml "$@"
}
```

For a deployment with remote agents and computers off, define `c` with only `-f infra/compose/docker-compose.prod.yml` and keep `"$@"` at the end. Skip the runtime image pulls and omit `supervisor` from the service list below.

For the computer overlay, pull both runtime images into Docker’s local cache. Load only a manifest obtained from the trusted release run.

```bash
(
  set -eu
  source ./release-manifest.txt
  docker pull "${OWNBOT_IMAGE_PREFIX}-agent-computer@${OWNBOT_AGENT_COMPUTER_DIGEST}"
  docker pull "${OWNBOT_IMAGE_PREFIX}-egress-proxy@${OWNBOT_EGRESS_PROXY_DIGEST}"
)
```

Validate and pull the Compose services. The app image is shared by `api`, `worker`, and `migrate`.

```bash
c config --quiet
c pull --policy always postgres api caddy supervisor
c up -d
c ps -a
curl -fsS https://bot.example.com/health
```

Substitute your configured hostname in the health request. Check the successful migration exit and service health in Compose. Watch startup with `c logs --tail 100 postgres migrate api worker caddy`. For the overlay, also inspect `c logs --tail 100 supervisor`.

Caddy publishes TCP 80/443 and UDP 443 for HTTP/3. On Docker Engine with the iptables backend, filter published traffic in the provider firewall or the `DOCKER-USER` chain. Host INPUT rules alone may miss Docker-forwarded traffic. Use Docker Engine 28 or newer for localhost-only Postgres publishing. Keep the application bridge private, and set `OWNBOT_APP_SUBNET`, `OWNBOT_EDGE_IP`, and `OWNBOT_EDGE_GATEWAY` together if the default subnet conflicts. [Docker port publishing](https://docs.docker.com/engine/network/port-publishing/)

Install the [host firewall rules](../../docs/computers.md#install-the-host-firewall) before enabling Web access on a computer.

## Enable the Cloudflare proxy

1. Deploy [directly](#pull-and-start) with the DNS record set to **DNS only**. Verify the public HTTPS health check first so Caddy has a valid certificate.
2. Set `OWNBOT_EDGE_PROXY=cloudflare` in `infra/compose/.env`. Run `c up -d --no-deps caddy` and check `c ps caddy`. Compose recreates Caddy with the new value.
3. Turn on the orange cloud for the DNS record as soon as Caddy starts. This order lets Caddy recognize visitors' addresses as soon as Cloudflare sends traffic. Direct visitors may be refused while cached DNS answers expire.
4. Choose **Full (strict)** TLS in Cloudflare. Leave port 80 open to Cloudflare and let `/.well-known/acme-challenge/*` pass through without caching, redirects, or challenges. Caddy also accepts host-local probes through the application bridge gateway. Caddy handles HTTP-01 before applying the application allowlist.
5. Verify `curl -fsS https://bot.example.com/health` from outside the host, then try sign-in, chat, live updates, and a screen and terminal if computers are enabled. The host health timer and live smoke check use loopback in either mode.

Cloudflare decrypts traffic and can see its content. The free plan limits request bodies to 100 MB. Keep caching and bot challenges off for `/api` and `/api/*` because the mobile app needs raw API responses. Idle chat streams send comments every 15 seconds. Screen and terminal WebSockets send pings every 30 seconds. See the [self-hosting guide](../../docs/self-hosting.md#put-cloudflare-in-front-of-ownbot) for verification details.

You can also limit inbound TCP 80 and 443 in the VPS provider's firewall to the [Cloudflare IPv4 and IPv6 ranges](https://www.cloudflare.com/ips/). When Cloudflare changes the ranges, recheck the [list baked into the edge image](Caddyfile.cloudflare) and the firewall. To return to direct access, reopen the firewall if needed, set `OWNBOT_EDGE_PROXY=direct`, run `c up -d --no-deps caddy`, and turn off the orange cloud. Verify public HTTPS after the DNS change takes effect.

To verify a local edge image on a Linux Docker test host, preload the helper image pinned as `NODE_RUNTIME` in the [Dockerfile](Dockerfile), then run the [proxy smoke check](edge-proxy-smoke.py) from the checkout root. The smoke check uses an isolated network for each test subnet and local certificates.

```bash
docker pull "$(sed -n 's/^ARG NODE_RUNTIME=//p' infra/compose/Dockerfile)"
python3 -B infra/compose/edge-proxy-smoke.py --edge-image ownbot-local-edge:dev
```

## Service and port map

| Service | Image and listener |
| --- | --- |
| `postgres` | Pinned pgvector Postgres 16 image. Port `5432` in the service, mapped to `127.0.0.1:15432` on the host. |
| `migrate` | App image, one-shot migration process. Waits for healthy Postgres. |
| `api` | App image, private bridge port `3000`. With computers, the same process serves the screen relay on private port `4301`. |
| `worker` | App image, background jobs and routines. Its health check reads worker status. |
| `api-discovery` | App image. Probes `/health` for each API and returns healthy addresses over private DNS. |
| `caddy` | Edge image. Publishes HTTP and HTTPS, and serves signed desktop requests on a private listener on port `8080`. |
| `model-gateway` | Opt-in computer overlay service. Listens on the private Unix socket shared with host services. [Setup](../../apps/model-gateway/README.md) |
| `supervisor` | Supervisor image, loopback port `4300`. Present with the computer overlay. |
| `garage` | Optional Garage v2.3.0, S3 port `3900` on the internal object-storage network. |
| `pitr` | Optional WAL-G sidecar on the Postgres image. Uploads archived WAL and takes base backups. No listener. [Setup](#point-in-time-recovery) |

The [Caddyfile](Caddyfile) serves the built frontend and routes API and screen traffic to healthy replicas with least-connections balancing. Caddy flushes SSE as it arrives and upgrades WebSockets on the same public origin. The API trusts client-address headers from Caddy's configured bridge IP. If you set `TRUSTED_PROXIES` explicitly on an earlier release, update it to trust the edge's bridge address. Update any host-loopback database, Desktop API, or remote-agent URL overrides to addresses that the app containers can reach.

The supervisor keeps its host loopback listener. A private Unix socket carries its HTTP and WebSocket traffic to per-container loopback listeners in the API and worker. The API and worker cannot route to a computer's bridge, so they open their computer connections through the supervisor's `CONNECT` route on the same socket. The supervisor accepts only its token and only the API port of a running computer of this deployment. Only the supervisor mounts the Docker socket. The model gateway keeps its separate socket and credential volumes. App services and Caddy use bounded Docker log rotation.

## Scale API and worker replicas

Both counts default to one. On a fresh S3-enabled deployment, set `OWNBOT_API_REPLICAS=3` and `OWNBOT_WORKER_REPLICAS=2` in the Compose environment, then run `c up -d --wait` and `c ps api worker`. On an existing deployment, finish switching to S3 storage before increasing the API count. All replicas use the same database, artifact bucket, secrets key, and image version. Each API advertises its own private bridge address for authenticated Desktop socket forwarding.

Budget `(OWNBOT_API_REPLICAS + OWNBOT_WORKER_REPLICAS) × DB_POOL_MAX` connections against Postgres `max_connections`. Leave room for one LISTEN connection per process, four Graphile connections and one health probe per worker, migration and admin connections, the optional model gateway, and an extra replica during updates. The bundled Postgres defaults to 100 connections, adjustable through `OWNBOT_POSTGRES_MAX_CONNECTIONS`. Apply Postgres changes in a maintenance window and keep its memory and PID limits in mind. Sample 3 API and 2 worker settings at the default pool size need 65 application connections at steady state before migration, gateway, and admin headroom.

## Database connections and internal metrics

API and worker DML pools each default to 10 connections. Set `DB_POOL_MAX` to change the per-process budget. `REALTIME_DATABASE_URL` defaults to `DATABASE_URL`. An override must point to the same database through a direct connection or session pool that supports LISTEN. Keep the bundled Graphile queue and reconciliation on a session-capable connection.

`ARTIFACT_STORE` defaults to `local`. Postgres tracks API and worker instances by heartbeat, including the app image digest as the version. Concurrent APIs on the same database require `ARTIFACT_STORE=s3` on every API. Give every API and worker the same bucket. A clean shutdown releases its registration. After an abrupt exit, allow up to 30 seconds for the old heartbeat to expire.

Set `API_METRICS_PORT=9430` and `WORKER_METRICS_PORT=9431` to enable metrics on each container's loopback. From the host, use `c ps --quiet api worker` to find the containers. Scrape each one with `docker exec <container-id> node -e "fetch('http://127.0.0.1:9430/metrics').then(r=>r.text()).then(console.log)"`, using port 9431 for workers. The supervisor still reports its computer count and RSS at host loopback `http://127.0.0.1:4300/metrics`. Caddy returns 404 for public requests to `/metrics`. See [Measure local capacity](../../docs/development.md#measure-local-capacity) for timing definitions.

## Run Garage for artifact storage

Use the `c` function above from the checkout root. In the protected Compose environment file, set `GARAGE_RPC_SECRET` to a unique value generated by `openssl rand -hex 32`. The profile uses a single node with a persistent volume and no published ports. The API and worker reach the S3 listener on the private object-storage bridge. If the default subnet overlaps an existing network, set `OWNBOT_GARAGE_SUBNET` and `OWNBOT_GARAGE_IP` together and use the new address in `S3_ENDPOINT`.

Start Garage and provision the private bucket. The key creation command writes its secret to a protected file. Copy the key ID and secret into the Compose environment using a private editor, then remove the temporary file.

```bash
c --profile garage up -d --wait garage
c --profile garage exec -T garage /garage bucket create ownbot-artifacts
garage_key_file=$(mktemp)
c --profile garage exec -T garage /garage key create ownbot-app > "$garage_key_file"
c --profile garage exec -T garage /garage bucket allow ownbot-artifacts --read --write --key ownbot-app
```

Use a fresh installation or arrange a coordinated storage migration before switching a deployment with existing attachments. Stop the API and worker with `c stop api worker` if they are running, set the following in `infra/compose/.env`, then start both with `c up -d api worker`.

```dotenv
ARTIFACT_STORE=s3
S3_ENDPOINT=http://172.30.91.10:3900
S3_BUCKET=ownbot-artifacts
S3_REGION=garage
S3_PATH_STYLE=true
S3_ACCESS_KEY_ID=<Garage key ID>
S3_SECRET_ACCESS_KEY=<Garage key secret>
```

For API and worker hosts on different machines, configure a shared S3-compatible endpoint reachable from each host over HTTPS or an encrypted private network. The bundled single-node profile is suitable for one host. Use a dedicated bucket per deployment. For process crashes during upload, configure the bucket lifecycle to abort incomplete multipart uploads after one day. Keep completed artifact retention under OwnBot's database-driven cleanup.

See [backup with Garage](../../docs/self-hosting.md#back-up-with-garage) for the rclone destination and artifact recovery procedure.

## Point-in-time recovery

The optional `pitr` profile adds continuous WAL archiving and scheduled base backups with [WAL-G](https://github.com/wal-g/wal-g) v3.0.10 (Apache-2.0). It can restore the database to any moment covered by the retained backups.

Postgres copies each finished WAL file into the `wal_spool` volume with [archive-wal.sh](pitr/archive-wal.sh). The `pitr` service runs [pitr.sh](pitr/pitr.sh) on the pinned Postgres image. It uploads spooled WAL every 10 seconds and takes a base backup every `OWNBOT_PITR_BACKUP_HOURS`. With the defaults, a full backup is followed by six daily differential backups. Retention keeps the newest four full backups and the WAL they need. Every object is compressed and encrypted with libsodium before it leaves the host.

The default stack is unchanged: `OWNBOT_PITR_ARCHIVE` defaults to `off`.

1. Install the pinned WAL-G binary from the checkout root. The script verifies its SHA-256 checksum and writes `infra/compose/pitr/bin/wal-g`, which Git ignores.

   ```bash
   bash infra/compose/pitr/install-wal-g.sh
   ```

2. Start [Garage](#run-garage-for-artifact-storage) and provision a dedicated bucket and key.

   ```bash
   c --profile garage exec -T garage /garage bucket create ownbot-pitr
   pitr_key_file=$(mktemp)
   c --profile garage exec -T garage /garage key create ownbot-pitr > "$pitr_key_file"
   c --profile garage exec -T garage /garage bucket allow ownbot-pitr --read --write --key ownbot-pitr
   ```

3. Generate the encryption key with `openssl rand -hex 32`. Store a copy with your offline recovery material, because backups cannot be read without it. In the protected Compose environment file, set:

   ```dotenv
   OWNBOT_PITR_ARCHIVE=on
   OWNBOT_PITR_ARCHIVE_TIMEOUT=60
   OWNBOT_PITR_ACCESS_KEY_ID=<Garage key ID>
   OWNBOT_PITR_SECRET_ACCESS_KEY=<Garage key secret>
   OWNBOT_PITR_ENCRYPTION_KEY=<64 hex characters>
   ```

   Remove the temporary key file afterwards.

4. Recreate Postgres so archiving takes effect, then start the sidecar. It takes the first base backup right away.

   ```bash
   c up -d --wait postgres
   c --profile pitr up -d pitr
   c --profile pitr exec -T pitr /opt/ownbot-pitr/pitr.sh health
   ```

The health check fails until the first base backup finishes. Afterwards, it fails when WAL has waited more than 15 minutes to upload or when the last base backup is more than six hours overdue. Keep `pitr` running whenever archiving is on. Postgres keeps WAL in `wal_spool` until the sidecar uploads it, so a stopped sidecar fills the disk.

| Setting | Default | Purpose |
| --- | --- | --- |
| `OWNBOT_PITR_ARCHIVE` | `off` | Set `on` to archive WAL. Requires a Postgres restart. |
| `OWNBOT_PITR_ARCHIVE_TIMEOUT` | `0` | Seconds before Postgres closes a partly filled WAL file. `60` bounds data loss to about a minute on a quiet database. |
| `OWNBOT_PITR_BUCKET` | `ownbot-pitr` | Bucket for backups and WAL, under the `postgres/` prefix. |
| `OWNBOT_PITR_S3_ENDPOINT` | Bundled Garage address | Any S3-compatible endpoint. |
| `OWNBOT_PITR_S3_REGION` | `garage` | Signing region. |
| `OWNBOT_PITR_BACKUP_HOURS` | `24` | Hours between base backups. |
| `OWNBOT_PITR_DELTA_STEPS` | `6` | Differential backups between full backups. `0` makes every backup full. |
| `OWNBOT_PITR_RETAIN_FULL` | `4` | Full backups to keep, with their differentials and WAL. |
| `OWNBOT_PITR_MEMORY_LIMIT` | `512m` | Sidecar memory limit. |

Point-in-time recovery complements the nightly [backup script](../../docs/self-hosting.md#back-up-data). It covers the database only. Keep the nightly snapshot for volumes, and keep a copy of the bucket outside the Garage host's failure domain. To take a full backup on demand, run `c --profile pitr exec -T pitr /opt/ownbot-pitr/pitr.sh backup --full`.

### Restore to a point in time

A restore replaces the database. Choose the target in UTC, such as `2026-12-26 18:00:00+00`, or use `latest` to replay all uploaded WAL. The restore uses the newest base backup that finished before the target.

1. Stop the stack, including Postgres and the sidecar.

   ```bash
   c --profile pitr stop
   ```

2. Keep the current data, then empty the `postgres` volume. With the default project name the volume is `ownbot-production_postgres`.

   ```bash
   docker volume create ownbot-production_postgres_before_restore
   docker run --rm --network none      --mount type=volume,src=ownbot-production_postgres,dst=/from      --mount type=volume,src=ownbot-production_postgres_before_restore,dst=/to      --entrypoint sh pgvector/pgvector:0.8.2-pg16-bookworm@sha256:00ba258a66dac104fd5171074a0084462a64a1369d8513f3d0a634e2f24d15bc      -c 'cp -a /from/. /to/ && find /from -mindepth 1 -delete'
   ```

3. Run the one-shot restore with Garage running. It fetches the base backup, replays WAL up to the target in a private Postgres process, promotes it, and shuts it down cleanly.

   ```bash
   c --profile garage up -d --wait garage
   c --profile pitr-restore run --rm pitr-restore restore '2026-12-26 18:00:00+00'
   ```

4. Start Postgres and the stack. Then take a full backup, so later restores start from the new timeline.

   ```bash
   c up -d --wait postgres
   c --profile pitr up -d pitr
   c --profile pitr exec -T pitr /opt/ownbot-pitr/pitr.sh backup --full
   ```

Check the application before you remove `ownbot-production_postgres_before_restore`. [pitr-drill.sh](pitr-drill.sh) proves the whole cycle on disposable containers. It writes rows, takes a backup, writes more rows on both sides of a target time, restores to that time, and checks that only rows from before the target return. It needs Docker and the installed WAL-G binary. It removes its containers, volumes, and network when it finishes.

```bash
bash infra/compose/pitr-drill.sh
```

## Container limits

Both containers use `no-new-privileges`, read-only root filesystems, and dedicated tmpfs mounts. Postgres uses the image's `postgres` user and drops all capabilities. Caddy starts through a launcher that changes to UID and GID 10001 and runs Caddy with only `NET_BIND_SERVICE`. The launcher uses `SETUID` and `SETGID` during the identity change.

| Service | PID limit | Memory limit | Writable paths |
| --- | --- | --- | --- |
| Postgres | 256 | 1 GiB, overridden by `OWNBOT_POSTGRES_MEMORY_LIMIT` | Named volume at `/var/lib/postgresql/data`, tmpfs at `/var/run/postgresql` and `/tmp` |
| API | Docker default | Unlimited, overridden by `OWNBOT_API_MEMORY_LIMIT` | Shared artifacts volume and `/tmp` |
| Worker | Docker default | Unlimited, overridden by `OWNBOT_WORKER_MEMORY_LIMIT` | Shared artifacts volume and `/tmp` |
| Caddy | 128 | 256 MiB, overridden by `OWNBOT_CADDY_MEMORY_LIMIT` | Named volume at `/data`, tmpfs at `/config` and `/tmp` |

### Prepare an existing Caddy volume

When upgrading from a root-running edge release, back up the volume first. Pull the new edge image, stop Caddy, and change ownership of the existing volume before starting the new release. Run from the checkout root with the `c` function defined above.

```bash
c stop caddy
docker run --rm --pull=never --network none --read-only \
  --cap-drop ALL --cap-add CHOWN --cap-add DAC_OVERRIDE \
  --security-opt no-new-privileges \
  --mount type=volume,source=ownbot-production_caddy_data,target=/data \
  --entrypoint chown "$(c config --images caddy)" -Rh 10001:10001 /data
```

Fresh volumes get the correct ownership from the edge image. For a restored volume from a root-running release, substitute the restored project's Caddy volume name.

## Keep volumes and release settings

| Volume | Contents |
| --- | --- |
| `postgres` | Host database. |
| `artifacts` | File bytes shared by API and worker. |
| `garage_data` | Object bytes and metadata for the optional Garage service. |
| `wal_spool` | WAL files Postgres archived and the `pitr` service has not uploaded yet. Empty when archiving is off. |
| `caddy_data` | Caddy’s persisted data. |
| `supervisor_state` | Supervisor state for the computer overlay. |

The supervisor manages additional Docker volumes for workspaces, browser profiles, and providers. Keep those in the [backup and recovery workflow](../../docs/self-hosting.md#back-up-data). Store release metadata and deployment keys with your recovery material.

The worker keeps audit events indefinitely unless you set `AUDIT_RETENTION_DAYS` in the Compose environment. See [audit retention](../../docs/self-hosting.md#retain-audit-events) for batch behavior.

Use `c stop` to stop services and keep their volumes. For a release update, replace the matching checkout and digest set together and use the [upgrade steps](../../docs/self-hosting.md#upgrade). See [restore.py](restore.py), [backup-drill.sh](backup-drill.sh), and [production-smoke.py](production-smoke.py) for recovery and deployment verification entry points.

## Install backup and health timers

The units expect a deployment checkout at `/srv/ownbot` and a service account named `ownbot` with access to the checkout, the backup destination, and Docker. Adjust the unit paths if you use a different checkout location. Run from the checkout root. Edit the environment file to set the backup destination and any notification command. Start the first backup during a maintenance window because it stops and restarts the app.

See how the [backup waits for running work](../../docs/self-hosting.md#back-up-data).

```bash
sudo install -d -m 0750 /etc/ownbot
sudo test -e /etc/ownbot/backup.env ||
  sudo install -m 0600 infra/systemd/backup.env.example /etc/ownbot/backup.env
sudoedit /etc/ownbot/backup.env
sudo install -m 0644 infra/systemd/ownbot-{backup,health}.{service,timer} \
  infra/systemd/ownbot-alert@.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl start ownbot-backup.service
sudo systemctl enable --now ownbot-backup.timer ownbot-health.timer
```

Validate the timers and check the journal.

```bash
systemctl list-timers 'ownbot-*'
sudo journalctl -u ownbot-backup.service -u ownbot-health.service -u 'ownbot-alert@*'
```

The health check defaults to a 36-hour backup freshness window. Set an executable path in `OWNBOT_ALERT_COMMAND` to use your notification integration. The executable receives the unit name and a short message. Its output is discarded, and a non-zero exit is recorded as an alert delivery failure. See [host alert settings](../../docs/configuration.md#configure-host-alerts).

## Update with the host command

The updater supports the standard `ownbot-production` Compose project on the local Docker daemon. It expects a clean matching checkout at `/srv/ownbot`, a running deployment, the current `release-manifest.txt` at the checkout root, and backup settings in `/etc/ownbot/backup.env`. Keep the full set of cached images available for rollback. Cloud-init prepares these paths and installs the service and timer.

Check for the highest stable release with a public manifest, then read its migration notes before applying. Plan a maintenance window for the first upgrade to the bridge deployment or if you use a single API and worker with local storage.

```bash
sudo -u ownbot -H python3 -B /srv/ownbot/infra/updater/update.py check
sudo systemd-run --wait --pty --collect -p User=ownbot -p SupplementaryGroups=docker \
  -p EnvironmentFile=/etc/ownbot/backup.env \
  /usr/bin/python3 -B /srv/ownbot/infra/updater/update.py apply
```

Append a specific newer `vMAJOR.MINOR.PATCH` to `check` or `apply` to select it. The updater verifies that all five registry version tags resolve to the manifest digests. Before applying, it also checks the source tag against the manifest commit. It pulls by digest before the backup, so a failed download leaves the running release untouched. An interrupted pull is retried up to four times and resumes from the layers already downloaded. The final error includes Docker's reason without signed URL parameters. It then checks the migration, service readiness, and HTTPS with [the live smoke check](production-smoke.py). On failure it restores the previous manifest and starts the previous images from the local cache. If rollback was interrupted or failed, rerun it after resolving the reported issue.

Before its backup, `apply` pauses job pickup and gives active runs up to 30 minutes to finish. At an interactive terminal you can wait another 30 minutes, update immediately, or cancel. A manual apply without a terminal cancels if runs are still active at the deadline. `apply --now` pauses pickup and proceeds immediately. The backup stops the services while it copies data, so plan for a brief outage. The maintenance path holds the drain through the release switch, and the rolling path releases it after the backup. If the running release or worker cannot wait for active runs, the updater can proceed after the pull.

With S3 on compatible bridge releases, the updater takes a pre-update backup, checks Postgres connection headroom, and applies migrations before replacing replicas. It checks available RAM before each surge. It uses the memory limit when set, or the old replica's measured working set, and leaves a 256 MiB reserve. It starts a replacement, verifies that specific replica is healthy, and drains the old one before moving to the next. Workers stop claiming work and keep renewing existing run leases until their runs finish. The API marks itself unready and keeps accepting requests while discovery and Caddy refresh. Caddy retries GET and HEAD requests on another replica when an upstream connection fails. A draining API fails its health probe four seconds before it stops admitting requests, so discovery drops it first. API 503 answers, such as an unavailable screen, pass through unchanged and never eject a replica. After the discovery window, the API stops accepting requests and gives its SSE tails up to 60 seconds to finish. Longer tails resume from their stored cursor on another replica.

With multiple workers and local storage, the workers roll in the same way and the singleton API restarts in place. When computers are enabled, the updater waits for active runs before restarting the supervisor and model gateway. A Caddy image change can briefly interrupt HTTPS and WebSockets while the singleton edge restarts. Replica counts must stay the same during an update. Check that the previous release supports the migrated database schema.

```bash
sudo -u ownbot -H python3 -B /srv/ownbot/infra/updater/update.py rollback
```

Rollback leaves database migrations in place. If the previous release cannot run against the migrated schema, follow the [restore procedure](../../docs/self-hosting.md#test-a-restore) with the pre-update snapshot.

To enable the optional daily check, install the units from the checkout if needed and start the timer.

```bash
sudo install -m 0644 /srv/ownbot/infra/updater/ownbot-update.{service,timer} /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now ownbot-update.timer
```

The timer reports verified releases through the existing alert command and journal. To let it apply updates, set `OWNBOT_UPDATE_AUTO_APPLY=1` in `/etc/ownbot/backup.env`. Automatic apply releases the drain and defers the update to the next check if runs are still active after 30 minutes. Use notification mode when upgrades require advance migration review. View results with `sudo journalctl -u ownbot-update.service`.

The app image includes `node apps/server/src/scripts/host-drain.ts`. `status` prints JSON with the active-run count and drain state. `begin --reason backup|update --wait <seconds>` prints the count when it changes and leaves the drain set. It exits `0` when runs finish, `3` when the wait expires with runs remaining, `4` when active runs remain and no worker is ready, or `5` if ownership cannot be established or is lost. `end` is idempotent. Automation supplies the same `--owner <uuid>` to `begin` and `end`. A drain expires automatically, allowing queued work to resume if the maintenance script exits unexpectedly.

## Verify a replica rollout on a disposable host

Cache the Postgres image and the app and edge images from a manifest that includes replica support. From the checkout root, run the opt-in proof on a Docker host with no production resources.

```bash
SANDBOX_TEST_RUNTIME=runc python3 -B infra/compose/replica-smoke.py \
  --project ownbot-replica-smoke --manifest release-manifest.txt
```

The proof uses isolated Postgres, synthetic credentials, and a fake AG-UI agent. It checks that three concurrent SSE runs land on three different APIs, probes the edge with GET and HEAD during the API drain, holds fake-agent runs through API and worker drains, verifies the original streams and persisted event order, and checks that every replica was replaced. It removes the test project and its volumes on exit.
