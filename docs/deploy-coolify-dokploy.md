# Deploy OwnBot with Coolify or Dokploy

Use an x86_64 Linux Docker host and a repository checkout that matches the [production release manifest](releasing.md#save-the-release-manifest). Both panels can deploy [the production Compose file](../infra/compose/docker-compose.prod.yml). The panel needs access to the full repository because Postgres mounts the checked-in initialization script by a relative path.

## Prepare the Compose project

1. Pin the repository source and fill in the panel environment with the image prefix and digests from the same release. Set `OWNBOT_HOST` to the public hostname. Set the [production secrets](configuration.md#set-production-only-values), owner email, and [sign-in provider](self-hosting.md#configure-sign-in) before the first deployment.
2. Keep the Compose project identity and its named volumes stable across redeploys. Preserve `postgres` for the database, `artifacts` for shared files, and `caddy_data` for the edge. With computers, also preserve `supervisor_state` and the extra workspace, browser, and provider volumes the supervisor creates on the host.
3. Choose where TLS terminates. For direct HTTPS, give OwnBot's Caddy exclusive use of published ports 80 and 443 on its Docker host. Verify DNS points at that host and leave panel routing for this Compose application disabled. If the platform proxy already owns those ports, use [the platform proxy setup](#use-the-platform-proxy).
4. Preserve the Compose startup dependencies, including the one-shot `migrate` service. Keep Postgres, API, and supervisor listeners private. Use a dedicated target if another application needs the same host ports.

## Coolify

1. Create a Git-backed application on the target server with the **Docker Compose** build pack. Use the chosen release revision as the source. Set **Base Directory** to `/infra/compose` and **Docker Compose Location** to `/docker-compose.prod.yml`.
2. Set the required environment variables and review the rendered Compose configuration. Confirm that the Postgres initialization bind resolves to `apps/server/production/init-postgres.sh` in the checked-out repository. When Caddy handles HTTPS directly, leave the per-service domains empty.
3. Deploy. Verify that the migration completed, Postgres, API, and worker are healthy, and `https://your-hostname/health` succeeds. [Coolify Docker Compose documentation](https://coolify.io/docs/applications/builds/docker-compose)

## Dokploy

1. Create a **Docker Compose** service on the target server, select the Git source at the chosen release revision, and set **Compose Path** to `./infra/compose/docker-compose.prod.yml`. Use Docker Compose deployment mode to preserve the private application bridge.
2. Add the required environment variables. When Caddy handles HTTPS directly, leave the **Domains** tab empty. Review **Preview Compose** for changes to networking, mounts, and routing before deploying.
3. Deploy and verify the migration, service health, and public HTTPS endpoint. [Dokploy Compose example](https://docs.dokploy.com/docs/core/docker-compose/example), [Dokploy Compose domain configuration](https://docs.dokploy.com/docs/core/docker-compose/domains)

## Use the platform proxy

When the panel terminates TLS, join its proxy and Caddy to a dedicated private Docker network. Remove Caddy's published ports in a Compose override. Mount a copy of [Caddyfile.direct](../infra/compose/Caddyfile.direct) with an explicit `http://{$OWNBOT_HOST}` site, keeping the application import. Point the panel router at Caddy's port 80 on that network. Preserve the public Host header and HTTPS forwarding, support WebSocket upgrades, and disable SSE buffering. Configure Caddy to trust the panel proxy's address so it can use the forwarded visitor IP. [Coolify custom proxy](https://coolify.io/docs/core/networking/proxy/custom/overview), [Dokploy Compose domains](https://docs.dokploy.com/docs/core/docker-compose/domains)

Keep the bundled edge on the application bridge so it can reach the health-filtered API replicas. Test sign-in, live chat events, and screen connections after deploying.

## Enable computers and plan upgrades

For local Docker computers, layer [the computer overlay](../infra/compose/docker-compose.computers.yml) over the production definition using the panel's multi-file Compose support or a Git-backed Compose definition that merges both files in that order. Check that the rendered supervisor keeps host networking, the socket mount, and its supplementary group. Set `OWNBOT_DOCKER_GID` to the numeric group of `/var/run/docker.sock`, configure the [supervisor secrets](configuration.md#configure-the-supervisor), and [pre-pull the two runtime images by digest](../infra/compose/README.md#pull-and-start) on the same Docker host. Web access for computers also requires the [host firewall rules](computers.md#install-the-host-firewall).

The supervisor needs the Docker socket to create containers, networks, and volumes. Access to a rootful Docker socket is effectively root access to the host, even when the socket is mounted read-only. Use a trusted dedicated host for the overlay. If the panel forbids socket mounts or host networking, computers require a host that supports them. The base stack supports remote agents with computers disabled, provided the panel supports the base stack's bridge and binds.

Keep upgrades in the panel. Back up the database, volumes, environment, and release metadata before changing the revision and digest set together. The [VPS updater](../infra/compose/README.md#update-with-the-host-command) expects the standalone host layout and Caddy HTTPS. Check the panel's actual project and volume names before applying any [backup or recovery steps](self-hosting.md#back-up-data).
