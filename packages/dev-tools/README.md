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

Run the scripts from the workspace root.

```bash
pnpm setup:worktree
pnpm check:docs
pnpm check:overlap -- ../reference-checkout
pnpm exec vitest run packages/dev-tools
```

The docs check uses Git’s tracked and non-ignored paths and needs no service. See [Development](../../docs/development.md#work-in-a-second-checkout) for worktree setup and [Contributing](../../CONTRIBUTING.md#update-documentation-with-behavior) for doc changes.
