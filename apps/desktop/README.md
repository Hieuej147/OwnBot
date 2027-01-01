# OwnBot Desktop for Linux

OwnBot Desktop opens a self-hosted OwnBot deployment in one window. The tray keeps the app running when the window closes and offers Quick ask, Sign out, Start at login, Show notifications, update checks, and Quit. A signed-in device can show desktop alerts for replies, approvals, tasks, and failed runs.

## Install on Linux

Use the bundle for your system architecture. The CI bundles are built on Ubuntu 24.04. Your desktop session needs a running Secret Service implementation such as GNOME Keyring or KWallet with Secret Service enabled. Tray presentation, notification clicks, screen positioning, and global shortcuts depend on the desktop environment. Screenshots and screen control need a Wayland session and do not work on X11. See [Supported systems](../../docs/desktop.md#supported-systems) for what has been tested on each desktop.

Download the `ownbot-desktop-linux` artifact from a successful [CI run](https://github.com/Hieuej147/OwnBot/actions/workflows/ci.yml) and extract it. Choose one of the two bundles.

- **Debian package.** In the directory containing the download, run `sudo apt install ./OwnBot_0.1.0_amd64.deb`, substituting the downloaded filename. Open **OwnBot** from your applications menu.
- **AppImage.** Keep the file at a stable path so browser sign-in and **Start at login** can find it. Make it executable with `chmod +x ./OwnBot_0.1.0_amd64.AppImage` and run `./OwnBot_0.1.0_amd64.AppImage`, substituting the downloaded filename. Install `xdg-utils` for browser link registration. If the AppImage reports that FUSE is missing, install your distribution's FUSE 2 compatibility library (`libfuse2t64` on Ubuntu 24.04).

## First run

Enter the HTTPS address that serves both the OwnBot web app and `/health`. HTTP is available for loopback development hosts. Select **Check connection**, then **Continue** once the server responds. If the app says **This server needs an update**, update your OwnBot deployment and select **Retry**. If your server becomes unavailable during launch, OwnBot retries while its window is visible. Select **Retry** to reconnect now or **Change server** to connect to another deployment.

## Sign in

1. In OwnBot Desktop, select **Sign in**. The app opens the deployment's device approval page in your system browser.
2. Sign in with a provider configured on the host if prompted, then select **Allow**. If prompted again, choose **Return to OwnBot** or allow the browser to open the desktop app.
3. OwnBot Desktop uses the approved device key to open a browser session in its window. The app can renew the window's session silently while the key is valid.

You have five minutes to complete approval. Select **Cancel** in the desktop window to end a pending request. If the server rejects a saved device key, sign in again from the desktop window. A local single-user deployment opens directly without device sign-in.

## Desktop controls

- **Quick ask** opens a new chat. The default global shortcut is **Ctrl+Alt+Space**. With OwnBot quit, edit `shortcut` in the desktop app's `config.json` to change it. On a typical Linux setup the file is under `~/.config/run.ownbot.desktop/`.
- **About OwnBot** shows the desktop version, sign-in status, and any release notice. Disable automatic release checks here. A release link opens in the system browser.
- **Sign out** asks the host to revoke the current device key and its linked web sessions, removes the local key, and clears the desktop window's browsing data. **Quit** exits from the tray.
- **Links** of the form `ownbot://open?thread=<uuid>` open a chat on the configured server. The server checks access to the thread.

## Share this computer with your bots

With a device key from provider sign-in, select **Let bots use this computer** in the tray and confirm in the local dialog. Sharing starts off on first use. Once enabled, it resumes after sign-in on future launches until you turn it off. The tray reports whether sharing is off, offline, or connected. In **Settings → Devices → Your computers**, you can see the connection and remove the computer. Turn on **Can use my computer** for each bot you want to grant access.

In a chat or direct group turn you start, a bot you own can use the following tools with your desktop account's permissions. Every row requires active sharing and the bot's **Can use my computer** grant. Host policy still applies. File paths can be absolute or start with `~/`. Local notifications identify completed file changes and transfers.

| Tool | Result | Additional permission or approval |
| --- | --- | --- |
| `my_computer_list_files` | List a folder and optionally its immediate subfolders. | Read and traverse the folders. |
| `my_computer_read_file` | Read numbered UTF-8 lines or base64 byte ranges. | Read the file. |
| `my_computer_find_files` | Find files by glob. | Read and traverse the scanned folders. |
| `my_computer_search` | Search file contents by regex. | Read and traverse the scanned folders and read the matching files. |
| `my_computer_write_file` | Create, overwrite, or append to a file. | Write access for the requested change. Host policy can ask for review. |
| `my_computer_edit_file` | Apply exact replacements with a checksum guard and a diff. | Read the file and write in its folder. Host policy can ask for review. |
| `my_computer_apply_patch` | Apply a patch and return changes by file. | Read and write access for the affected files and folders. Host policy can ask for review. |
| `my_computer_delete` | Delete a file or folder, with an explicit option for recursive deletion. | Permission to remove the directory entries. Host policy can ask for review. |
| `my_computer_move` | Move or rename a file or folder. | Permission to modify the source and destination folders. Host policy can ask for review. |
| `my_computer_send_file` | Upload a file from your computer to an OwnBot artifact. | Read the file. |
| `my_computer_receive_file` | Save an OwnBot artifact or a bot-workspace file to your computer. | Read access at the source and write access in the destination folder. Host policy can ask for review. |
| `my_computer_run_command` | Run a foreground command or start a background process. | Local approval per command by default. |
| `my_computer_command_output` | Read paged output and status for a background command. | The command belongs to your account and the calling bot. |
| `my_computer_command_stop` | Stop a background process group. | The command belongs to your account and the calling bot. |
| `my_computer_screenshot` | Capture a whole screen or a region. | KDE may ask for capture permission. |
| `my_computer_click` | Click or double-click a point on screen. | Screen control approval and desktop portal permission. |
| `my_computer_type` | Type text into the focused control. | Screen control approval and desktop portal permission. |
| `my_computer_key` | Press a key or key combination. | Screen control approval and desktop portal permission. |
| `my_computer_scroll` | Scroll at a point on screen. | Screen control approval and desktop portal permission. |
| `my_computer_drag` | Drag between points on screen. | Screen control approval and desktop portal permission. |
| `my_computer_move_pointer` | Move the pointer to a point on screen. | Screen control approval and desktop portal permission. |

For each command, the desktop normally presents a local approval window showing the bot, command, working directory, and 60-second countdown. **Run** starts it in your login shell, using your home directory by default. **Deny**, Escape, closing the window, and an expired countdown all refuse it. The chat shows whether the desktop is waiting for approval, then streams stdout, stderr, and the exit code. The optional per-bot **Run commands and control the screen without asking** setting appears with an active grant for a bot you own. It starts off. Desktop notifications report completed or denied commands, including commands run with that setting on.

Choose **Stop bots now** to cancel active requests and turn sharing off until you enable it again. It dismisses pending command approvals and stops active foreground and background process groups. The tray also shows the background command count and a **Stop all** action. Background commands can run for up to 12 hours and end on sign-out or quit. Receiving a file uses a temporary file beside the destination and checks its size and SHA-256 before publishing it. Removing the computer or revoking its device key ends the connection and requires a new desktop sign-in.

The client uses an outbound WebSocket authenticated by the same device key as desktop sign-in. See the [desktop guide](../../docs/desktop.md) for user steps.

## Screenshot and screen control

Screen access uses the Wayland Screenshot, RemoteDesktop, and ScreenCast portals. The target is KDE Plasma 6.8 with xdg-desktop-portal 1.22. Give the bot **Can use my computer**, turn on computer sharing in the tray, and ask in a chat or address the bot directly in a group. A bot can inspect the screenshot and click, double-click, type, press key combinations, scroll, drag, or move the pointer. Pointer moves and drags follow a curved path once the bot has positioned the pointer. The bot pauses briefly between clicks, keystrokes, and scroll increments.

A full screenshot defaults to a 1280-pixel long edge. A bot can request a limit from 640 to 1568 pixels or capture a region at higher detail for small text. Screen input always uses coordinates from the latest full screenshot.

The first capture can show a KDE permission dialog. OwnBot Desktop posts a notification after taking the screenshot. Only the bot sees the screenshot. OwnBot does not show it in the chat or save it as a file. Audit records store screen actions, coordinates, key names, and typed character counts.

With multiple monitors, the OwnBot approval dialog lists them by connector name, such as `DP-1`, and you choose the one the bot may use. In the KDE sharing dialog, share your whole screen. OwnBot crops screenshots to the chosen monitor and keeps pointer actions inside it. Keyboard input follows desktop focus. Disconnecting the chosen monitor ends control. OwnBot Desktop remembers the monitor, and KDE can remember the share, for later runs.

KDE does not report which monitor a single-monitor share shows. If you share one monitor and OwnBot cannot match it by size, or it is not the monitor you chose, control does not start. OwnBot Desktop then asks you to share your whole screen and forgets the remembered KDE share, so KDE asks again next time.

Control starts on the first screenshot with multiple monitors or the first input action with one monitor. Unless you enabled control without asking, OwnBot Desktop shows the bot name and a 60-second approval dialog. Choose **Allow** to allow control for that run. With multiple monitors, the dialog also appears when no monitor has been chosen yet. **Deny**, Escape, closing the dialog, or expiration refuses control. KDE may also show a dialog to allow keyboard and pointer control and share a monitor. OwnBot Desktop keeps the portal restore token in its local configuration so KDE can reuse the permission it granted.

The tray displays **Bot is controlling the screen** while a session is active. Moving the mouse or pressing a key ends control and releases any keys the bot held. Wayland does not say who made an input, so OwnBot ignores activity while its own pointer is moving. If you keep using the computer, control ends about two seconds after the bot’s last input; a brief touch during a bot movement can go unnoticed. Choose **Stop bots now** in the tray to stop immediately and disable sharing. The registered OwnBot shortcut also stops screen control. Control ends when the run finishes, you sign out, or OwnBot Desktop quits. On a compositor without Wayland idle notifications, use the tray or the registered shortcut.

## Uninstall

1. Turn off **Start at login** in the tray, select **Sign out** while your host is reachable, then select **Quit**. You can also remove the device from **Settings → Devices → Your computers** on the host.
2. For the Debian package, run `sudo apt remove own-bot`. For the AppImage, delete the AppImage file.
3. To remove local data, delete the paths below if present. For config, cache, and data files, use your configured `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, and `XDG_DATA_HOME` in place of the defaults.

| Default path | Contents |
| --- | --- |
| `~/.config/run.ownbot.desktop/` | Settings, including the host, shortcut, screen portal restore token, and chosen monitor. |
| `~/.cache/run.ownbot.desktop/` | Notification icon and temporary downloads. |
| `~/.local/share/run.ownbot.desktop/` | WebKit browsing data. |
| `~/.local/share/applications/ownbot-desktop.desktop` | App menu and taskbar entry for AppImages and checkout builds. Pin OwnBot from this entry. |
| `~/.local/share/applications/ownbot-desktop-handler.desktop` | Hidden browser link handler for AppImages and debug builds. |
| `~/.local/share/icons/hicolor/128x128/apps/ownbot-desktop.png` | Icon for the per-user app menu entry. |
| `~/.config/autostart/OwnBot.desktop` | Login entry, if still present. |

If the removed link handler is still in your desktop's MIME associations, remove its `x-scheme-handler/ownbot` entry from the applicable `mimeapps.list`. If your keyring still has an OwnBot device key after sign-out, remove the matching `run.ownbot.desktop` credential in your Secret Service manager.

## Build from source

Install the [Linux prerequisites](../../CONTRIBUTING.md#check-the-linux-desktop-app), Node and pnpm at the workspace versions, and Rust via rustup. The desktop crate pins its Rust toolchain in [rust-toolchain.toml](src-tauri/rust-toolchain.toml).

From the repository root, build the Debian and AppImage bundles.

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm --filter @ownbot/desktop tauri build -- --locked
```

Find the bundles under `apps/desktop/src-tauri/target/release/bundle/`. To launch a debug build from the checkout, run `pnpm --filter @ownbot/desktop dev`. To rebuild only the bundled UI, run `pnpm --filter @ownbot/web build:desktop`. It writes to `apps/desktop/dist`, and both Tauri commands build it automatically.

## Security

The window stays on the selected HTTPS origin. HTTP is accepted for `localhost`, `127.0.0.1`, and `[::1]`. Cross-origin web links open in the system browser. The bundled settings page and command approval window each have a local-only Tauri capability. The command approval window has its own window-scoped IPC. The app accepts the browser's return link once for the pending flow. Rust stores the device key in Secret Service and keeps the flow verifier in memory. The host's one-time desktop handoff code expires after 60 seconds.

Native requests go to the configured server and, when enabled, the `Hieuej147/ownbot` GitHub Releases API. The desktop app sends no telemetry and downloads no updates. WebKit handles the hosted page's subresources under that page's web policy.
