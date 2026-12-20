# Bot computers

Give a local bot a Docker workspace, shell, browser, and desktop. Use the live screen to watch or take control. Use Teach with a supported provider CLI to demonstrate a task. External AG-UI agents provide their own working environments.

## Enable computers

1. Set up the [production Compose overlay](../infra/compose/README.md) or [local supervisor](../apps/supervisor/README.md#local-development).
2. Provide pinned computer and egress proxy images and matching host credentials. Set `SANDBOX_PROVIDER=docker` on the API and worker.
3. To view or control screens, configure the shared `SANDBOX_SCREEN_KEY` on the API and supervisor. On a public deployment, send `/screen/` on the app origin to the loopback relay and forward WebSockets.
4. Check the supervisor’s `/health` endpoint on loopback. Open a bot’s **Computer** panel and start the computer.

| Component | Responsibility |
| --- | --- |
| Supervisor | Talks to Docker. Creates and stops computers, tracks generations and ownership, and issues scoped operations to each runtime. |
| Agent computer | Runs inside the container. Provides the workspace, Chromium and desktop, command execution, and file transfer. |
| Egress proxy | Runs separately when Web access is off. Checks which destinations the computer can reach. |
| Screen relay | Gives the browser access through short-lived capabilities. Verifies the computer generation and whether the session permits viewing or control. |

Only the supervisor needs the Docker socket. Computers have constrained resources, a read-only root filesystem, and writable volumes. Stopping or replacing a container can preserve the volumes. Use the host’s backup workflow to preserve files and provider login state. Workspace archives stream between the computer volume and backup storage.

## Choose who uses the computer

| Mode | What it means |
| --- | --- |
| `private` | The default. The bot has a scoped computer. Access depends on the user’s grant and the operation. |
| `team` | Enables the team computer arrangement. The supervisor can mount a team workspace and keep provider session state separate. Shared provider use remains subject to provider and host access rules. |

Set `SANDBOX_COMPUTER_MODE` on both API and worker. Keep the deployment namespace stable so the supervisor continues to find the corresponding Docker resources.

The workspace and browser profile use separate volumes. Provider binaries and provider home state also live in their own volumes. Files can survive a container replacement. Keep credentials out of the workspace.

## Set Web access

| Setting | Network path |
| --- | --- |
| **Web access** off | The computer uses an internal network and a proxy. Provider hosts required for its session are allowed. Extra hosts must be in both the bot’s allowlist and the operator’s `SANDBOX_EGRESS_ALLOWED_HOSTS` ceiling. |
| **Web access** on | The computer uses a routed bridge for public destinations. The supervisor checks that the host firewall protects that bridge before starting it. |

New bot records default to Web access on. The computer boundary blocks the host, private or LAN destinations, cloud metadata, and multicast. The rules apply to network requests made by the browser and shell. Tools and connector calls that execute in the host have their own endpoint checks and policies.

## Install the host firewall

Use Linux Docker Engine with the iptables firewall backend. The script expects Docker’s `DOCKER-USER` chain. Run it on the Docker host from the checkout root.

```bash
sudo bash apps/supervisor/scripts/restrict-computer-egress.sh --print
sudo bash apps/supervisor/scripts/restrict-computer-egress.sh --install
```

The first command prints the rules. The second applies them and enables the systemd unit for Docker restarts. On a host without systemd, `--apply` applies the rules for the current session. Arrange to reapply them after Docker or firewall restarts. Reapply the rules after upgrades that change bridge names.

If the supervisor reports **Web access requires the host firewall**, verify the rules on the Docker host. You can keep using the restricted network path with Web access off while fixing the host setup.

The supervisor checks the firewall with a short-lived probe container before it starts a Web access computer. Docker startup and the probe have separate time limits. If the rules are installed but the check fails only some of the time on a busy host, raise the [probe timeouts](configuration.md#configure-the-supervisor).

## Work in the browser, shell, and desktop

A computer starts with its workspace and shell, and includes the provider CLI for agent sessions. The desktop and Chromium start when a browser or desktop tool, a screen action, or Teach needs them. The first such action waits a few seconds longer. The desktop then runs until the computer stops. **Terminal** and **Files** can use a running computer while the desktop is off.

One conversation at a time uses a bot's browser and desktop. Other chats and tasks can keep working with shell and file operations, subject to the [computer's session and tool profile limits](configuration.md#enable-bot-computers).

| Task | Tool or panel |
| --- | --- |
| Open a URL and inspect elements | `browser_navigate` and `browser_snapshot` use the visible tab. Take a new snapshot after navigation or when refs become stale. |
| Click, type, or upload to a site | `browser_act` uses refs from the snapshot. Uploaded files must be in the computer workspace. |
| Interact with desktop apps | `computer_observe` captures the screen. `computer_act` acts at screen coordinates or opens a supported app. |
| Run a shell command | `run_command` runs in the sandbox. The **Terminal** tab gives an authorized person direct input during control. |
| Read or write workspace files | `list_files`, `read_file`, and `write_file` use paths scoped to the workspace. |
| Share a computer file in chat | Ask the bot to use `attach_files`. Approval can be required for sharing. |
| Save a desktop screenshot for chat | `computer_save_screenshot` saves it in the workspace. The bot can then attach the file. |

The browser saves completed downloads to the workspace. The **Files** tab lets you browse and download workspace files. Take control to upload a local file there. The Files tab streams uploads and downloads and shows upload progress with a cancel action. Workspace file transfers use the configured free-space reserve. Keep control active while uploading a file through the Files tab. Invited members use the configured member limit when uploading here or transferring files through their bot’s browser. Previews still have a separate limit.

The **Activity** tab shows recent shell commands recorded for this bot, including commands from its provider CLI. It shows their status and the end of any recorded output.

## View or take over a screen

Open **Computer** and select **Screen**. The preview connects when the desktop is running. While the bot is working without a screen, select **Open screen** or **Take control** to start it. Expand the screen for a larger viewer. A control session adds input, and terminal access is available when your grant permits it.

If a bot requests a takeover, open the request, take control, and perform the step. Use the completion or skip action to return control. After a replacement, the panel follows the new computer's desktop status. Keep screen URLs private.

## Teach a task

1. Open the expanded computer **Screen** and its teaching panel.
2. Start a teaching recording and demonstrate the workflow. The recorder captures browser or desktop interaction evidence.
3. Stop recording. Review the draft and edit the instructions before sending them to the bot.
4. Review any resulting skill or action request before approving it. See [Memory and skills](memory-and-skills.md).

Keep passwords out of chat and demonstrations. Use saved **Website logins** for web credentials. The browser can fill a saved login on its scoped site without reading back the value as tool output. Saved logins require the host secrets key.
