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
| Egress proxy | Runs in a separate container and enforces the computer’s proxy destination policy. |
| Screen relay | Gives the browser access through short-lived capabilities. Verifies the computer generation and whether the session permits viewing or control. |

Only the supervisor needs the Docker socket. Computers have constrained resources, a read-only root filesystem, and writable volumes. Stopping or replacing a container can preserve the volumes. Use the host’s backup workflow to preserve files and provider login state. Workspace archives stream between the computer volume and backup storage.

## gVisor runtime

Bot computers use Docker's `runc` runtime by default. OwnBot is tested with gVisor `release-20261207.3` on x86_64. The same release provides an aarch64 archive. To opt into gVisor on the Linux Docker host:

1. Install `bzip2` on the Ubuntu host. Download and verify the release archive for your architecture. The archive contains `runsc`, `containerd-shim-runsc-v1`, and the `gvisor-bin` helpers that `runsc` loads from its own directory. The archive checksum covers all these files in release `20261207.3`. [gVisor issue 13718](https://gvisor.dev/issue/13718)

   ```bash
   arch=$(uname -m)
   case "$arch" in
     x86_64|aarch64) ;;
     *) printf 'Unsupported gVisor architecture: %s\n' "$arch" >&2; exit 1 ;;
   esac
   url="https://storage.googleapis.com/gvisor/releases/release/20261207.3/$arch"
   sudo apt-get update && sudo apt-get install -y bzip2 &&
     cd "$(mktemp -d)" &&
     curl -fsSLO "$url/gvisor.tar.bz2" -O "$url/gvisor.tar.bz2.sha512" &&
     sha512sum -c gvisor.tar.bz2.sha512 &&
     tar -xjf gvisor.tar.bz2
   ```

2. Install the binaries and helpers, then register the runtime as `runsc` without downloading anything. `runsc install` adds the runtime to `/etc/docker/daemon.json` and keeps the file's other settings.

   ```bash
   sudo install -m 0755 runsc containerd-shim-runsc-v1 /usr/local/bin/
   sudo install -d -m 0755 /usr/local/bin/gvisor-bin
   sudo install -m 0755 gvisor-bin/* /usr/local/bin/gvisor-bin/
   sudo /usr/local/bin/runsc install --download-sidecars=NEVER
   ```

3. Restart Docker with `sudo systemctl restart docker` on a systemd host. Restarting Docker restarts the running stack. Confirm that `runsc --version` prints `release-20261207.3` and that `docker info --format '{{json .Runtimes}}'` lists `runsc`.
4. Set `SUPERVISOR_RUNTIME=runsc` in the deployment environment and recreate the Compose supervisor service, or restart the local supervisor with the setting in its environment. Release updates keep the setting.

The supervisor refuses to start if Docker cannot confirm that `runsc` is registered when `SUPERVISOR_RUNTIME=runsc`. Private member computers use `SUPERVISOR_MEMBER_RUNTIME`, which defaults to `runsc`. Their starts fail if Docker lacks the selected runtime or the computer cannot initialize the required shell jail. The owner can explicitly set `SUPERVISOR_MEMBER_RUNTIME=runc`. Computers are replaced as they are next prepared under the new runtime, with workspace volumes preserved. The egress proxy uses `runc`, and Web access still requires the host firewall. Docker Engine 25 or later is required, because each bot's proxy keeps one fixed MAC address on runsc.

gVisor runs computers differently in these ways:

| Area | On `runsc` |
| --- | --- |
| Shell isolation | gVisor has no Landlock, so shell commands use the `namespace` mode. gVisor applies a container's seccomp profile inside its own kernel, where Docker's default profile would block those namespaces. The supervisor therefore starts `runsc` computers without that profile. The host remains behind gVisor's own system call filter. |
| Background processes | Each command runs in its own PID namespace. Processes it leaves running end with the command. Use managed shell jobs for long-running work. |
| Document apps | Writer, Calc, Impress, and Text Editor run in user, mount, PID, and network namespaces instead of Landlock. They see the same paths the Landlock rules allow, with no network. Writable paths do not allow running files. A program an app starts stays in its namespaces and ends with the app. |
| Cost | Each computer uses more memory and starts and runs file-heavy commands more slowly than on `runc`. |

## Choose who uses the computer

| Mode | What it means |
| --- | --- |
| `private` | The default. The bot has a scoped computer. Access depends on the user’s grant and the operation. |
| `team` | Enables the team computer arrangement. The supervisor can mount a team workspace and keep provider session state separate. Shared provider use remains subject to provider and host access rules. |

Set `SANDBOX_COMPUTER_MODE` on both API and worker. Keep the deployment namespace stable so the supervisor continues to find the corresponding Docker resources.

The workspace and browser profile use separate volumes. Provider binaries and provider home state also live in their own volumes. Files can survive a container replacement. Keep credentials out of the workspace.

## Shell command isolation

OwnBot's `run_command`, managed shell jobs, and supported provider shell shims use the same jail inside the computer container. The jail tries these modes in order.

| Mode | What the shell can access |
| --- | --- |
| `landlock` | System tools are readable. The workspace, bot home, `/tmp`, and configured Team shared storage are writable. Provider login files, Team credentials, private desktop state, and other processes' environment, memory and open files are protected. ABI 6 and later also restrict signals and abstract Unix socket connections outside the jail. Commands can still connect to Unix sockets in the directories they can reach. |
| `namespace` | If Landlock is unavailable, the jail uses user, mount, and PID namespaces. Empty, read-only mounts cover credential and desktop directories, a fresh `/proc` shows only processes in the shell's PID namespace, and a private `/dev/pts` gives the shell its own terminals but none of the computer's others, such as the owner's Terminal. Other file and socket access follows the container's permissions. |
| `none` | If both mechanisms are unavailable, the shell runs with the computer container's permissions. It may be able to read provider login files and Team credentials. |

The owner's **Terminal** runs in the same jail as bot commands, so it cannot read provider login files or Team credentials. Servers the Terminal starts, such as tmux, keep their sockets in a directory the jail hides from bot commands. Those servers can keep running after the Terminal closes and are tracked separately from processes left by bot commands.

On `runc` with Landlock, bot commands can open `/dev/ptmx`, `/dev/pts`, and `/dev/tty` to use tmux and other PTY-based tools. Landlock grants access to the computer's shared PTYs. A bot command running as the same user can read input from or write to the owner's jailed Terminal PTY. On `runsc`, each command gets a private `/dev/pts`. Start, use, and close a bot's tmux session within one shell invocation.

Closing the Terminal hangs up its shell instead of killing it. In the `landlock` mode with ABI 6 and later, the Terminal cannot signal processes outside its own jail, such as a bot's running command.

Set `SANDBOX_SHELL_ISOLATION` on the supervisor. The default `best-effort` permits all three modes. Set `required` to refuse a command with exit status `126` when neither isolation mechanism is available. An error applying an available Landlock ruleset also returns `126`.

The computer logs the detected mode at startup and reports `shellIsolation` in `/health`. The supervisor logs `supervisor.shell_isolation_unavailable` when a new computer reports `none`. The mode depends on what the runtime supports. Check it on your deployment, especially with `runsc`.

### Native file paths

For supported native CLI file tools, OwnBot verifies paths with `openat2` before approval and again afterward. The check rejects symlinks and mount crossings. A path can still change between verification and the CLI's own open.

Linux 5.10 added `nosymfollow`, which blocks traversal through all symlinks on a mount, including links to files on the same mount. Applied to `/workspace`, it would break npm executable links, pnpm dependency resolution, and symlinked Python virtual environments. OwnBot keeps symlink traversal available in the workspace on both runtimes. [Linux mount flags](https://man7.org/linux/man-pages/man2/mount.2.html), [npm executable links](https://docs.npmjs.com/cli/v11/configuring-npm/package-json/#bin), [pnpm dependency layout](https://pnpm.io/symlinked-node-modules-structure), [Python virtual environments](https://docs.python.org/3/library/venv.html).

`runc` accepts `nosymfollow` as an OCI mount option. Docker's named-volume and bind mount settings lack a corresponding per-container option. The local volume driver options configure the host-side mount, and changing the computer's mount from inside its mount namespace requires privileges the CLI lacks. gVisor's OCI mount parser ignores `nosymfollow`, and its mount syscall implementation lacks enforcement for it. [runc mount options](https://github.com/opencontainers/runc/blob/main/libcontainer/specconv/spec_linux.go), [Docker mount types](https://github.com/moby/moby/blob/master/api/types/mount/mount.go), [Docker local volume options](https://docs.docker.com/engine/storage/volumes/#how-mounting-block-devices-works), [gVisor OCI mounts](https://github.com/google/gvisor/blob/master/runsc/boot/vfs.go), [gVisor mount syscall](https://github.com/google/gvisor/blob/master/pkg/sentry/syscalls/linux/sys_mount.go).

## Set Web access

| Setting | Network path |
| --- | --- |
| **Web access** off for a computer outside model gateway mode | The computer uses an internal network and a proxy. Provider hosts required for its session are allowed. Extra hosts must be in both the bot’s allowlist and the operator’s `SANDBOX_EGRESS_ALLOWED_HOSTS` ceiling. |
| **Web access** on for an owner bot outside model gateway mode | The computer uses a routed bridge for public destinations. The supervisor checks the host firewall before starting it. |
| **Web access** on for a member’s private bot | The computer stays on its internal bridge. Its proxy reaches public HTTP on port 80 and HTTPS via CONNECT on port 443 through a routed bridge protected by the same host firewall. |
| Computer in model gateway mode | The computer stays on its internal bridge. Its proxy uses a firewalled routed bridge for public HTTP and HTTPS when **Web access** is on, or for the bot’s allowlist and public native-tool hosts when it’s off. The proxy denies provider model and sign-in hosts in both modes. An empty effective allowlist leaves the proxy on the internal bridge. |

Owner bots default to Web access on. Private member bots default to off. In **People**, the owner can use **Members may turn on Web access** to apply a default to all members, or open **Access and sessions** to set one member’s permission. Applying the all-members setting replaces individual permissions. A member with permission can use **Web access** in their own bot settings. Revoking permission resets the affected bots to off and stops their running computers.

The owner can review **Visited hosts** for each member in **People**. OwnBot samples allowed proxy requests for private member bots and retains only the destination host and time, up to 2,000 entries per member for up to 30 days. The People view shows the latest 100 entries.

The computer boundary blocks the host, private or LAN destinations, cloud metadata, and multicast. The rules apply to network requests made by the browser and shell. Tools and connector calls that execute in the host have their own endpoint checks and policies.

### Linked media in chat

A2UI file downloads run inside the bot’s computer. They use its routed public Web access or its egress proxy, including the bot and operator host allowlists when Web access is off. Every HTTPS redirect uses the same destination checks. The browser and mobile app receive the file through the user’s authenticated OwnBot artifact endpoint. The audit records the fetch decision for the source host before the computer connects.

| Media | Accepted formats | Maximum per file |
| --- | --- | --- |
| Image | PNG, JPEG, GIF, WebP, AVIF | 10 MiB |
| Video | MP4, WebM | 50 MiB |
| Audio | MPEG, Ogg, WAV, WebM, MP4, AAC | 25 MiB |

OwnBot checks the file signatures and applies any lower operator or member artifact limit. A run attempts at most 12 distinct URLs and reads up to 100 MiB of media in total. Repeated URLs share the first result within the run. Each download has 15 seconds and follows up to three HTTPS redirects. SVG and HTTP file URLs are outside the download contract.

## Install the host firewall

Use Linux Docker Engine with the iptables firewall backend. The script expects Docker’s `DOCKER-USER` chain. Run it on the Docker host from the checkout root.

```bash
sudo bash apps/supervisor/scripts/restrict-computer-egress.sh --print
sudo bash apps/supervisor/scripts/restrict-computer-egress.sh --install
```

The first command prints the rules. The second applies them and enables the systemd unit for Docker restarts. On a host without systemd, `--apply` applies the rules for the current session. Arrange to reapply them after Docker or firewall restarts. Reapply the rules after upgrades that change bridge names.

If the supervisor reports **Web access requires the host firewall**, verify the rules on the Docker host. You can use the restricted network path with **Web access** off while fixing the firewall. In model gateway mode, the internal-only path requires an empty allowlist after including public provider hosts.

The supervisor checks the firewall with a short-lived probe container before using a routed bridge for a computer or its proxy. Docker startup and the probe have separate time limits. If the rules are installed but the check fails only some of the time on a busy host, raise the [probe timeouts](configuration.md#configure-the-supervisor).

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

## Install packages

Use `python -m venv .venv` or `uv` for each Python project. `pip install` outside a venv installs to the bot's user site. Use `npm install` for a project's dependencies and `npm install -g` for CLI tools. User tools live under `/workspace/.local` and caches under `/workspace/.cache`. They survive a computer replacement with the workspace. The shell and provider CLI can find user tools after the system directories on PATH. The image includes a compiler and Python headers. The computer runs without root or apt.

When downloads are blocked, ask the person who manages the bot to enable **Web access** in **Sandbox** settings. With Web access off, package registries are subject to the same explicit allowlist as other public destinations.

In **Bot settings → Permissions**, enable **Always allow shell commands** to save a rule for that bot. This covers `run_command` and native Codex and Claude shell requests. Installed packages run their own code in this bot's computer. The person's command setting, team limits, boundaries, stricter rules, and safety hand-offs apply, and shell decisions are audited.

## Open and check documents

The desktop menu offers the browser, Mousepad (Text Editor), and LibreOffice Writer, Calc, and Impress. From chat, use `computer_act` with an `open_app` action and one of `browser`, `editor`, `writer`, `calc`, or `impress`. Pass `path` to a document app to open a private viewing copy of a workspace file. Use a relative path or an absolute path under `/workspace`. The copy uses the same member size limit and free-space reserve as browser transfers. The desktop stores viewing copies until it restarts. Edits to a desktop copy stay in that desktop session. Generate the deliverable in the workspace and attach that file from chat.

For a layout check, run these commands from the workspace. Use a unique LibreOffice profile and output directory for each conversion.

```bash
check_dir=$(mktemp -d /workspace/document-check.XXXXXX)
soffice "-env:UserInstallation=file://$check_dir/profile" --headless \
  --convert-to pdf --outdir "$check_dir" /workspace/report.docx
pdftoppm -r 144 -png "$check_dir/report.pdf" "$check_dir/page"
```

Inspect every page image, fix the document, and render it again before delivering it. Tesseract includes English and Vietnamese OCR. FFmpeg and common Python document, presentation, spreadsheet, and plotting libraries are also available.

For a browser and a typical office document open together, start with the defaults of 2 GiB RAM, 2 CPUs, 256 MiB shared memory, and 2,048 PIDs. Measure with a representative document and tab. If memory regularly exceeds 1.5 GiB, consider `SUPERVISOR_MEMORY_MB=3072` or `4096`. Keep shared memory below about 192 MiB in the same workload. If shared memory is tight, reduce simultaneous browser tabs and heavy documents.

## View or take over a screen

Open **Computer** and select **Screen**. The preview connects when the desktop is running. While the bot is working without a screen, select **Open screen** or **Take control** to start it. Expand the screen for a larger viewer. A control session adds input, and terminal access is available when your grant permits it.

If a bot requests a takeover, open the request, take control, and perform the step. Use the completion or skip action to return control. After a replacement, the panel follows the new computer's desktop status. Keep screen URLs private.

## Teach a task

1. Open the expanded computer **Screen** and its teaching panel.
2. Start a teaching recording and demonstrate the workflow. The recorder captures browser or desktop interaction evidence.
3. Stop recording. Review the draft and edit the instructions before sending them to the bot.
4. Review any resulting skill or action request before approving it. See [Memory and skills](memory-and-skills.md).

Keep passwords out of chat and demonstrations. Use saved **Website logins** for web credentials. The browser can fill a saved login on its scoped site without reading back the value as tool output. Saved logins require the host secrets key.
