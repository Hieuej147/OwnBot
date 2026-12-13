# OwnBot web client

The React app renders conversations, bots, groups, approvals, integrations, and live computers. The API resolves authorization and stores state. The browser sends user intent and folds the host’s live events.

Unread chats have a dot and bold title. Bots show their unread chat counts. The web app marks a reply read when the chat displays it in the focused tab. **Mark as unread** keeps the chat unread until you reopen it.

Use **Attach files**, drop files on the direct chat, or paste files from the clipboard. Each file starts uploading when you add it. Retry or remove a failed file before sending. Draft files stay with their chat while you switch between chats in the web app. Files stay with queued messages when you edit their text.

| Entry point | Responsibility |
| --- | --- |
| [src/app](src/app) | Route handling, app shell, and sign-in views. |
| [src/api](src/api) | HTTP and SSE clients using shared contracts. |
| [src/components](src/components) | Chat, bot, settings, and computer UI. |
| [vite.config.ts](vite.config.ts) | Development API proxy and web build configuration. |
| [e2e/run.ts](e2e/run.ts) | Browser test harness. |

## Run

Prepare the API and worker using [Development](../../docs/development.md#start-the-stack). Use `pnpm --filter @ownbot/web dev` to serve the web app separately. Open the URL Vite prints. It proxies `/api` requests to port `3000` by default, or to the configured API `PORT`.

| Command | Use |
| --- | --- |
| `pnpm --filter @ownbot/web build` | Build the static web app. |
| `pnpm --filter @ownbot/web preview` | Preview the build locally. |
| `pnpm --filter @ownbot/web e2e` | Run the Playwright harness from the root. |

The production [edge image](../../infra/compose/README.md#service-and-port-map) serves the build.

## Test

```bash
pnpm exec vitest run apps/web/src
pnpm test:e2e
```

The browser harness uses fake providers and its own Postgres. Prepare Chromium as described in [Development](../../docs/development.md#browser-tests). Follow [web rules](AGENTS.md) for import boundaries and sample screenshots.
