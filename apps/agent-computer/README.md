# OwnBot agent computer

This image runs browser, desktop, terminal, and workspace operations for a bot inside its Docker sandbox. The [supervisor](../supervisor/README.md) handles Docker and the host network boundary.

The [Dockerfile](Dockerfile) and [build script](build-image.sh) define the image. Use the [Compose guide](../../infra/compose/README.md) for release digests and the [computer rules](AGENTS.md) for targeted tests.

## Entry points

| Path | Responsibility |
| --- | --- |
| [src/main.ts](src/main.ts) | Starts the computer runtime and its operation handlers. |
| [src/authority.ts](src/authority.ts) | Checks scoped operation authority and replay. |
| [src/desktop-operations.ts](src/desktop-operations.ts) | Handles browser and desktop operations. |
| [desktop](desktop) | Starts the desktop and provides browser, screen, and teaching helpers. |

## Build and configure

After installing workspace dependencies, run the build script from the checkout root.

```bash
bash apps/agent-computer/build-image.sh
```

The script prints the local image ID. Set it as `SUPERVISOR_IMAGE` in local development. The build defaults to Chromium and accepts `BROWSER=chromium`, `chrome`, or `brave`. `INCLUDE_TEST_AGENT=1` adds the test agent catalog for fixtures. The supervisor configures computer credentials, mounts, and network at container creation. This app has no standalone pnpm script.

## Test

```bash
pnpm exec vitest run apps/agent-computer/src
```

Use [Docker image tests](../../docs/development.md#docker-tests) for the built runtime. For desktop helpers, use [Python tests](desktop/test_focus_or_launch.py). See [Computers](../../docs/computers.md) for user workflows.
