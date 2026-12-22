# OwnBot Desktop for Linux

OwnBot Desktop opens a self-hosted OwnBot deployment in one window. The tray keeps the app running when the window closes and offers Quick ask, Sign out, Start at login, update checks, and Quit. A signed-in device can show desktop alerts for replies, approvals, tasks, and failed runs.

## Run from a checkout

Install the standard Tauri Linux build tools and development libraries for WebKitGTK 4.1, Ayatana AppIndicator, and libsecret. Debian-family package names are `libwebkit2gtk-4.1-dev`, `libayatana-appindicator3-dev`, and `libsecret-1-dev`. The desktop session needs a running Secret Service implementation such as GNOME Keyring or KWallet with Secret Service enabled. Tray presentation, notification clicks, screen positioning, and global shortcuts depend on the desktop environment. Linux scheme registration uses `xdg-utils`.

From the repository root, with workspace dependencies already available, run:

```sh
pnpm --filter @ownbot/desktop dev
```

Choose the deployment address that serves both the web app and `/health`. If the app says **This server needs an update**, update your OwnBot deployment and select **Retry**. Select **Check connection**, then **Continue** once the server responds. If your server becomes unavailable during launch, OwnBot retries while its window is visible. Select **Retry** to reconnect now or **Change server** to connect to another deployment.

To build just the bundled screens, run `pnpm --filter @ownbot/desktop build:ui` from the repository root. The command builds the desktop entry in `apps/web` and writes it to `apps/desktop/dist`. The Tauri dev and build commands run the same frontend build.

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

With a device key from provider sign-in, select **Let bots use this computer** in the tray and confirm in the local dialog. Sharing starts off on app launch. The tray reports whether sharing is off, offline, or connected. In **Settings → Devices → Your computers**, you can see the connection and remove the computer. Turn on **Can use my computer** for each bot you want to grant access.

In a chat or direct group turn you start, a bot you own can use the following tools with your desktop account's permissions. Paths can be absolute or start with `~/`. Local notifications identify completed file changes and transfers.

| Tool | Result |
| --- | --- |
| `my_computer_list_files` and `my_computer_read_file` | Directory entries, numbered UTF-8 lines, or base64 byte ranges. |
| `my_computer_write_file` and `my_computer_edit_file` | Small writes or exact replacements with a checksum guard and a diff. |
| `my_computer_apply_patch` | Per-file add, update, delete, or move results and a short diff. |
| `my_computer_find_files` and `my_computer_search` | Paged glob or regex results. Hidden and ignored paths can be included explicitly. |
| `my_computer_delete` and `my_computer_move` | Deletion or a move, with explicit recursive and overwrite options. |
| `my_computer_send_file` and `my_computer_receive_file` | Whole-file copies between your computer and OwnBot. |
| `my_computer_run_command` | Foreground output and exit status, or a background process ID. |
| `my_computer_command_output` and `my_computer_command_stop` | Paged output and status for a background process, or a request to stop its group. |

For each command, the desktop normally presents a local approval window showing the bot, command, working directory, and 60-second countdown. **Run** starts it in your login shell, using your home directory by default. **Deny**, Escape, closing the window, and an expired countdown all refuse it. The chat shows whether the desktop is waiting for approval, then streams stdout, stderr, and the exit code. The optional per-bot **Run commands and control the screen without asking** setting appears with an active grant for a bot you own. It starts off. Desktop notifications report completed or denied commands, including commands run with that setting on.

Choose **Stop bots now** to cancel active requests and turn sharing off until you enable it again. It dismisses pending command approvals and stops active foreground and background process groups. The tray also shows the background command count and a **Stop all** action. Background commands can run for up to 12 hours and end on sign-out or quit. Receiving a file uses a temporary file beside the destination and checks its size and SHA-256 before publishing it. Removing the computer or revoking its device key ends the connection and requires a new desktop sign-in.

The client uses an outbound WebSocket authenticated by the same device key as desktop sign-in. See the [desktop guide](../../docs/desktop.md) for user steps.

## Screenshot and screen control

Screen access uses the Wayland Screenshot, RemoteDesktop, and ScreenCast portals. The target is KDE Plasma 6.8 with xdg-desktop-portal 1.22 and one monitor. Give the bot **Can use my computer**, turn on computer sharing in the tray, and ask in a chat or address the bot directly in a group. A bot can inspect the screenshot and click, double-click, type, press key combinations, scroll, drag, or move the pointer. Pointer moves and drags follow a curved path once the bot has positioned the pointer. The bot pauses briefly between clicks, keystrokes, and scroll increments.

A full screenshot defaults to a 1280-pixel long edge. A bot can request a limit from 640 to 1568 pixels or capture a region at higher detail for small text. Screen input always uses coordinates from the latest full screenshot.

The first capture can show a KDE permission dialog. OwnBot Desktop posts a notification after taking the screenshot. The screenshot becomes a chat artifact so you can open it at full size. Audit records store screen actions, coordinates, key names, and typed character counts.

On the first input action of a run, OwnBot Desktop shows the bot name and a 60-second approval dialog. Choose **Run** to allow control for that run. **Deny**, Escape, closing the dialog, or expiration refuses control. KDE may also show a dialog to allow keyboard and pointer control and share a monitor. OwnBot Desktop keeps the portal restore token in its local configuration so KDE can reuse the permission it granted.

The tray displays **Bot is controlling the screen** while a session is active. Moving the mouse or pressing a key ends control and releases any keys the bot held. Wayland does not say who made an input, so OwnBot ignores activity while its own pointer is moving. If you keep using the computer, control ends about two seconds after the bot’s last input; a brief touch during a bot movement can go unnoticed. Choose **Stop bots now** in the tray to stop immediately and disable sharing. The registered OwnBot shortcut also stops screen control. Control ends when the run finishes, you sign out, or OwnBot Desktop quits. On a compositor without Wayland idle notifications, use the tray or the registered shortcut.

## Security

The window stays on the selected HTTPS origin. HTTP is accepted for `localhost`, `127.0.0.1`, and `[::1]`. Cross-origin web links open in the system browser. The bundled settings page and command approval window each have a local-only Tauri capability. The command approval window has its own window-scoped IPC. The app accepts the browser's return link once for the pending flow. Rust stores the device key in Secret Service and keeps the flow verifier in memory. The host's one-time desktop handoff code expires after 60 seconds.

Native requests go to the configured server and, when enabled, the `Hieuej147/ownbot` GitHub Releases API. The desktop app sends no telemetry and downloads no updates. WebKit handles the hosted page's subresources under that page's web policy.
