# OwnBot documentation

## Use OwnBot

| Guide | What it covers |
| --- | --- |
| [Start here](../README.md) | Tour the app and start a local host. |
| [Linux desktop](desktop.md) | Install OwnBot Desktop, sign in, and control bot access to your computer. |
| [Providers](providers.md) | Install and sign in to a provider CLI or connect a model API through an agent. |
| [Voice](voice.md) | Set up a speech server and talk to a bot in its chat. |
| [Memory and skills](memory-and-skills.md) | Save facts, import skills, and choose revisions. |
| [Groups](groups.md) | Assign work and keep context in a group. |
| [Tasks](tasks.md) | Start work with its own chat, follow progress, and review results. |
| [Files](files.md) | Find, preview, and download files from bots and chats. |
| [Routines](routines.md) | Schedule work and run bots on verified events. |
| [Approvals and boundaries](approvals-and-boundaries.md) | Control actions and inspect decisions in the audit trail. |
| [Integrations](integrations.md) | Connect MCP and Composio and grant tools. |
| [Computers](computers.md) | Use a workspace, desktop, screen, and Teach. |
| [Members](members.md) | Invite members, share bots, and manage access. |
| [Messaging](messaging.md) | Receive Slack or Teams messages and enable replies. |

## Operate a host

| Guide | What it covers |
| --- | --- |
| [Self-hosting](self-hosting.md) | Set up HTTPS, sign-in, upgrades, and backups. |
| [Kubernetes](self-host-kubernetes.md) | Deploy the API, worker, and isolated computer pods on k3s. |
| [Two-node Kubernetes cluster](self-host-kubernetes-cluster.md) | Deploy on Contabo and Oracle Cloud with WireGuard, gVisor, and Longhorn. |
| [Coolify and Dokploy](deploy-coolify-dokploy.md) | Deploy a pinned Compose release with a hosting panel. |
| [Compose runbook](../infra/compose/README.md) | Pull a digest set and start the production stack. |
| [Configuration](configuration.md) | Look up environment variables and production settings. |
| [Troubleshooting](troubleshooting.md) | Find the failing service or configuration boundary. |
| [Security policy](../SECURITY.md) | Report a vulnerability privately. |

## Build and contribute

| Guide | What it covers |
| --- | --- |
| [Architecture](overview.md) | Follow requests, events, policy, storage, and runtime boundaries. |
| [Remote agents](remote-agents.md) | Implement an AG-UI endpoint and host tool continuation. |
| [Development](development.md) | Start a checkout, use worktrees, test changes, and build images. |
| [Releasing](releasing.md) | Publish and verify pinned production images. |
| [Contributing](../CONTRIBUTING.md) | Follow the fork, review, and test workflow. |
| [Agent instructions](../AGENTS.md) | Find repository and package rules for AI-assisted work. |

## Apps and packages

| Reference | What it covers |
| --- | --- |
| [Agent computer](../apps/agent-computer/README.md) | Build and test the isolated runtime image. |
| [Expense Manager](../apps/agent-expenses/README.md) | Run a remote expense bot with rich UI. |
| [Research Lead](../apps/agent-research/README.md) | Run a remote research lead with named specialists and cited reports. |
| [LangGraph example](../apps/agent-langgraph/README.md) | Run a model API bot with native and host tools. |
| [Egress proxy](../apps/egress-proxy/README.md) | Build and verify restricted network access. |
| [Sample MCP server](../apps/mcp/README.md) | Run local MCP over Streamable HTTP or SSE. |
| [API server](../apps/server/README.md) | Find request, auth, and stream entry points. |
| [Supervisor](../apps/supervisor/README.md) | Set up Docker, provider runtimes, and screens. |
| [Web client](../apps/web/README.md) | Run the app and browser tests. |
| [Mobile client](../apps/mobile/README.md) | Use chats, groups, tasks, routines, approvals, voice, computers, message search, settings, and push alerts. |
| [Worker](../apps/worker/README.md) | Run jobs, routines, and recovery. |
| [Adapter Kit](../packages/adapter-kit/README.md) | Find the ports implemented by runtime adapters. |
| [Adapters](../packages/adapters/README.md) | Find concrete HTTP, provider, and sandbox clients. |
| [Agent Kit](../packages/agent-kit/README.md) | Serve an agent in Python. |
| [Client Core](../packages/client-core/README.md) | Reuse history and SSE projection logic. |
| [Contracts](../packages/contracts/README.md) | Read shared wire schemas and client endpoints. |
| [Core](../packages/core/README.md) | Find pure policy and event projection logic. |
| [Database](../packages/db/README.md) | Change schemas and use scoped repositories. |
| [Developer tools](../packages/dev-tools/README.md) | Use offline docs checks and development env loaders. |
| [Runner](../packages/runner/README.md) | Follow run execution, tools, and event ingestion. |
| [Testkit](../packages/testkit/README.md) | Run isolated integration tests and fixture harnesses. |
