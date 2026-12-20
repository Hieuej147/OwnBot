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

The default local tag is `ownbot-agent-computer:6.2`. CI supplies its commit tag, and the release workflow publishes the release and commit tags with a pinned digest in the manifest. The production updater pulls the new digest before it applies the release. The supervisor replaces the existing computer when it can retire that runtime and reuses its workspace and desktop volumes. The office packages and Python wheels increase image size. Measure the built image with `docker image inspect ownbot-agent-computer:6.2 --format '{{.Size}}'` and allow space for the upgraded and rollback images on the host.

## Workspace and desktop tools

The bot shell, provider commands, and the owner's terminal have `pip`, `npm`, `npx`, `corepack`, `uv` and a compiler. They use `/workspace/.local` for user installations, `/workspace/.cache` for caches, and the workspace for build temp files. The user's bin directory follows the system directories on PATH. Package download access follows the bot's Web access policy.

The desktop app menu and `open_app` use the [same catalog](../../packages/contracts/src/desktop-apps.json). The desktop user receives a private copy over the signed file broker when opening a workspace document. LibreOffice opens these copies in viewer mode and its image policy locks macro execution and external link settings. The broker's transfer authority ends with the open action. The workspace remains the place to edit and deliver bot-created files.

See [checking documents](../../docs/computers.md#open-and-check-documents) for the headless conversion workflow and resource limits.

## Test

```bash
pnpm exec vitest run apps/agent-computer/src
```

Use [Docker image tests](../../docs/development.md#docker-tests) for the built runtime. For desktop helpers, use [Python tests](desktop/test_focus_or_launch.py). See [Computers](../../docs/computers.md) for user workflows.
