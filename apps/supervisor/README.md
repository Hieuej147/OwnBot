# OwnBot supervisor

The supervisor manages Docker bot computers on the host. It owns container lifecycle, screen and terminal relay, and host-side network policy. The [computer image](../agent-computer/README.md) runs bot work inside the container.

## Local development

To run computers locally, prepare the computer and egress proxy images with the [computer build script](../agent-computer/build-image.sh) and [proxy build script](../egress-proxy/build-image.sh). In the root `.env`, set `SUPERVISOR_IMAGE` and `SUPERVISOR_PROXY_IMAGE` to the image IDs or digest references. Set `SANDBOX_PROVIDER=docker` and use the same token for `SANDBOX_SUPERVISOR_TOKEN` and `SUPERVISOR_TOKEN`. Set a separate `SUPERVISOR_MASTER_KEY`. Both secrets need at least 32 characters. See the root [.env.example](../../.env.example) for screen relay and egress options.

Run `pnpm dev:all` from the repo root. The supervisor listens on `127.0.0.1:4300` by default, and `/health` reports readiness when Docker and both images are available.

See the [production setup](../../infra/compose/README.md) for the computer overlay and [supervisor rules](AGENTS.md) for focused checks.

## Entry points

| Path | Responsibility |
| --- | --- |
| [src/main.ts](src/main.ts) | Reads settings and starts the loopback service. |
| [src/computers.ts](src/computers.ts), [src/spec.ts](src/spec.ts) | Manage Docker resources and configure computer isolation. |
| [src/screens.ts](src/screens.ts) | Verifies screen authority and mediates live view and control. |
| [src/provider-lock.ts](src/provider-lock.ts) | Pins provider versions, downloads, destinations, and login methods. |
| [scripts/restrict-computer-egress.sh](scripts/restrict-computer-egress.sh) | Installs the firewall rules for computer bridges. |

Start the supervisor separately with `pnpm --filter @ownbot/supervisor dev`. Its production entry point is `pnpm --filter @ownbot/supervisor start` with the environment supplied by the deployment. See [Configuration](../../docs/configuration.md#configure-the-supervisor) for keys, resource limits, and image format.

## Test

```bash
pnpm exec vitest run apps/supervisor/src apps/server/src/architecture-boundary.test.ts
```

Use the [Docker test instructions](../../docs/development.md#docker-tests) for screen, network, or provider image changes. See [Computers](../../docs/computers.md) for the supported operations and Web access setup.
