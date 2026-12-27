# OwnBot developer tools

This directory contains the scripts and environment loaders for working on an OwnBot checkout.

| Entry point | Use |
| --- | --- |
| [check-docs.mjs](check-docs.mjs) | Checks local Markdown links, headings, instruction imports, and documented pnpm scripts. |
| [check-overlap.mjs](check-overlap.mjs) | Reports tracked source files that share a long run of code with another local code base. |
| [setup-worktree.mjs](setup-worktree.mjs) | Copies an ignored regular development env file from the primary checkout, when available. |
| [load-host-env.ts](load-host-env.ts) | Loads API, worker, and Drizzle settings for development. |
| [load-supervisor-env.ts](load-supervisor-env.ts) | Loads the supervisor’s development settings. |
| [host-env.ts](host-env.ts) | Resolves root and fallback environment files for dev services. |
| [dev-model-gateway.ts](dev-model-gateway.ts) | Runs the model gateway for development in a container with the owner's provider homes, when it is enabled. |
| [model-gateway-docker.ts](model-gateway-docker.ts) | Builds that container's settings and the development socket path. |
| [visual-eval.ts](visual-eval.ts) | Measures visual answer decisions and first output latency against one explicitly configured bot. |

Run the scripts from the workspace root.

```bash
pnpm setup:worktree
pnpm check:docs
pnpm check:overlap -- ../reference-checkout
pnpm exec vitest run packages/dev-tools
```

The docs check uses Git’s tracked and non-ignored paths and needs no service. See [Development](../../docs/development.md#work-in-a-second-checkout) for worktree setup and [Contributing](../../CONTRIBUTING.md#update-documentation-with-behavior) for doc changes.

## Measure visual answers

Use a dedicated evaluation bot with the model and Rich UI setting you want to measure. Keep effectful integrations and production data out of the eval workspace. Create a [device key](../contracts/README.md#manual-key-creation-and-key-use) for an account that can access that bot. From the repository root, export the origin and the bot ID, then enter the key without adding it to your shell history.

```bash
export OWNBOT_EVAL_URL=https://ownbot.example
export OWNBOT_EVAL_BOT_ID=00000000-0000-4000-8000-000000000001
read -rs -p 'OwnBot device key: ' OWNBOT_EVAL_DEVICE_KEY
export OWNBOT_EVAL_DEVICE_KEY
node --import tsx packages/dev-tools/visual-eval.ts --run
unset OWNBOT_EVAL_DEVICE_KEY
```

The harness submits 40 fixtures to the chat API, each in a fresh thread on the selected bot. It never answers an approval or a question. Cases 37–39 simulate routine, Slack, and Teams prompts through chat. To verify the actual Off setting for case 40, set **Rich UI** to **Off** on the same bot and repeat the command with `--case 40` before unsetting the key. An Auto run labels case 40 as `off_not_configured`. Cases 15, 19, and 20 include fixed context so each can run independently.

The harness writes timestamped JSON and Markdown summaries under `.agent-logs/visual-eval` by default. Use `--out <directory>` to change that location. It records whether a visual committed, the first creation tool, and the host's acceptance or rejection of its first payload when observable. Help calls and building placeholders do not count as visuals. Latencies start when the run request is sent and measure the first visible-text delta and the first renderable preview or committed surface received by the API client. The reports contain metrics only. The harness is opt-in and exits before making requests in CI.
