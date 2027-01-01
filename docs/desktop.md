# OwnBot Desktop for Linux

OwnBot Desktop opens your OwnBot host in a dedicated window. The tray lets you start a chat, check updates, or sign out. The app can show desktop notifications while its window is closed. Clear **Show notifications** in the tray to stop notifications about bot replies, finished routines, failed runs, and updates. Notifications about a bot running commands, changing files, or controlling the screen on this computer always show.

## Install and open OwnBot

Choose a Debian package or AppImage for your system architecture. Install the `.deb` with your package manager, then open **OwnBot** from the applications menu. For an AppImage, make the file executable and open it directly from the folder where you plan to keep it. The desktop session needs a Secret Service provider, such as GNOME Keyring or KWallet with Secret Service enabled. See the [download, install, and launch steps](../apps/desktop/README.md#install-on-linux).

## Supported systems

OwnBot Desktop runs on Linux. What works depends on your desktop session:

| Feature | Needs | Status |
| --- | --- | --- |
| Chats, notifications, tray, file and PDF previews | Linux with WebKitGTK 4.1 | Tested on x86_64. Other architectures are untested. |
| Videos in chat | The AppImage bundles GStreamer. The Debian package uses the system's GStreamer plugins, such as `gstreamer1.0-plugins-good` and `gstreamer1.0-libav`. | YouTube players and video files play. Vimeo players do not start in WebKitGTK; open the video on Vimeo instead. |
| Staying signed in | A Secret Service provider, such as GNOME Keyring or KWallet | Without one, the app cannot keep its device key. |
| Files and commands on this computer | Any session the app runs in | Works on Wayland and X11. |
| Screenshots and screen control | A Wayland session with the Screenshot, ScreenCast, and RemoteDesktop portals | See the next table. |

Screenshots and screen control by desktop:

| Desktop | Status |
| --- | --- |
| KDE Plasma 6 on Wayland | Supported and tested on Plasma 6.8 with xdg-desktop-portal 1.22, including several monitors. |
| GNOME on Wayland | Expected to work, but untested. If GNOME does not send Wayland idle notifications, moving the mouse does not end control. Use the tray or the shortcut. |
| X11 sessions (Xorg) | Not supported. Screen requests fail with `portal_unavailable`. Files and commands still work. |
| Other Wayland compositors, such as Sway or Hyprland | Untested. They need the three portals and the xdg-output protocol. |

## Connect this computer

1. Open OwnBot Desktop and enter your host's HTTPS address. Select **Check connection**, then **Continue** and **Sign in**. Approve the device in your system browser. Local development hosts can use HTTP on loopback. Computer sharing requires a device key from a host with provider sign-in.
2. Open the tray menu, select **Let bots use this computer**, and approve the local confirmation. The menu shows **Computer: connected** after the host accepts the connection.
3. Open **Settings → Devices → Your computers** to see your computer's status and last connection time.
4. For a bot you want to grant access, turn on **Can use my computer** in its settings. Desktop access is available to bots you own.

Sharing starts off on first use. Once enabled, it resumes after sign-in on future launches until you turn it off. Bot grants start off and are saved to your OwnBot account. The desktop app opens the connection to your host, so your computer needs no incoming port.

## What bots can do

| Tool | What it does |
| --- | --- |
| `my_computer_list_files` | List a folder and optionally its immediate subfolders. |
| `my_computer_read_file` | Read numbered UTF-8 lines and page with `nextLine`. Read binary ranges with base64 and `nextOffset`. |
| `my_computer_write_file` | Create, overwrite, or append a small payload. |
| `my_computer_edit_file` | Apply exact replacements in order as one edit. Use the read's SHA-256 to detect a stale edit. |
| `my_computer_apply_patch` | Apply a unified diff or Codex patch. Relative patch paths use the given base folder or the desktop user's home. |
| `my_computer_find_files` | Find files by glob in newest-first order. |
| `my_computer_search` | Search by regex and return matching text, files, or per-file counts. |
| `my_computer_delete` | Delete a file or folder. A non-empty folder requires `recursive`. |
| `my_computer_move` | Rename or move an item. Pass `overwrite` for an existing destination and `createParents` for missing folders. |
| `my_computer_send_file` | Copy a whole file from your computer into an OwnBot artifact. |
| `my_computer_receive_file` | Save an OwnBot artifact or a bot-workspace file to your computer. |

Use an absolute path or a path starting with `~/`. File access uses the desktop account's permissions. An atomic edit or incoming transfer needs permission to create a temporary file in the destination folder. Whole-file transfers stream in chunks, and uploads respect the host's free-disk reserve.

Numbered reads request up to 2,000 lines by default and cut individual lines after 2,000 characters. Globs and searches default to the user's home and skip hidden and ignored files. Use `includeHidden` and `includeIgnored` independently to broaden the scan. Search also skips binary files by default. Use `includeBinary` to include them. Find and search return up to 200 results by default. Pass `nextCursor` as `cursor` to continue. Start a new scan if files have changed between pages.

Desktop access is available in chats and direct group turns you start. Personal tasks, routines, delegated group work, and external AG-UI agents are ineligible. OwnBot asks about file changes and incoming transfers when **Before a bot acts** is set to review changes. The chat labels desktop activity **on your computer** and shows a collapsed diff for edits and patches. Completed changes and transfers show a desktop notification.

## Run commands

An eligible bot can run shell commands on your computer as your desktop account. OwnBot uses your login shell when available, starts in your home directory by default, and expands paths starting with `~/`. Chat shows the command, working directory, live output, and exit code. The default timeout is five minutes, and a bot can request up to an hour within the host's run limits.

By default, each command opens a local OwnBot approval window with the bot name, command, and working directory. Select **Run** to approve it. **Deny**, Escape, closing the window, or letting the 60-second countdown expire refuses the command. If several commands need approval, the desktop shows their dialogs one at a time.

In the bot's **Sandbox** settings, turn on **Can use my computer** to reveal **Run commands and control the screen without asking**. The second switch starts off. Turning it on lets the bot run commands under your desktop account and start screen control without the local OwnBot prompt. OwnBot Desktop shows command notifications, and your OwnBot rules can still block a command. Turning the computer grant off also resets the command setting.

| Tool | What it does |
| --- | --- |
| `my_computer_run_command` | Run a foreground command or pass `background: true` to return a process ID after the same local approval. |
| `my_computer_command_output` | Read stdout, stderr, and process status for a background command. Pass `nextSince` as `since` for subsequent output. |
| `my_computer_command_stop` | Stop this bot's background command by process ID. |

Background commands can run after the chat turn finishes, for up to 12 hours. Their process IDs and output belong to the person and bot that started them. The tray shows **Running bot commands: N** and **Stop all**. **Stop bots now**, signing out, and quitting the app also stop background process groups.

## Screenshot and screen control

Screen access uses the Wayland Screenshot, RemoteDesktop, and ScreenCast portals. The target is KDE Plasma 6.8 with xdg-desktop-portal 1.22. Give the bot **Can use my computer**, turn on computer sharing in the tray, and ask in a chat or address the bot directly in a group. A bot can inspect the screenshot and click, double-click, type, press key combinations, scroll, drag, or move the pointer. Pointer moves and drags follow a curved path once the bot has positioned the pointer. The bot pauses briefly between clicks, keystrokes, and scroll increments.

A full screenshot defaults to a 1280-pixel long edge. A bot can request a limit from 640 to 1568 pixels or capture a region at higher detail for small text. Coordinate input uses the latest full screenshot.

| Tool | What it does |
| --- | --- |
| `my_computer_windows` | List up to 100 top-level windows across all monitors, with their titles, app names, monitor names, and active and minimized states. |
| `my_computer_activate_window` | Use an ID from the list to restore a minimized window and bring it to the front. |
| `my_computer_ui_tree` | Read controls from a window by ID, or from the active window. Structural containers with no text, value, control role, or specific action are left out, and their children move up. `detail` picks `minimal`, `compact` (default), or `full` fields per control. Pass `nextCursor` as `cursor` to keep reading. |
| `my_computer_click` | Click using screenshot coordinates or an element and snapshot from the tree. |
| `my_computer_set_value` | Replace text in an editable control using its element and snapshot. |
| `my_computer_type` | Type into the focused control. |

Activating a window and every input action accept `observe`: `"screenshot"` returns a full screenshot and `"tree"` returns the active window's controls after the action, in the same call. If that read fails, the result keeps the completed action and adds `observeError`.

Listing and activating windows requires KDE Plasma Wayland and uses the screen control session and approval. A bot can list windows, activate the one it needs, and take a fresh screenshot. Expand the **Listed windows** line in chat to see window titles from every monitor.

Reading app controls on KDE Plasma Wayland starts off. To enable it, select **Let bots read app controls** in the OwnBot tray and confirm. While this is on, bots with computer access can read text and controls from every open app and window, including messages and accounts, across all monitors. Each call reads one window, and the result becomes part of the chat's tool history. The desktop enables AT-SPI accessibility while this setting is on and restores the previous system setting when you turn it off or quit OwnBot. Apps already open may need a restart. The available controls and bounds depend on what each app exposes through AT-SPI.

Element clicks and text replacements use the same screen approval, control session, and takeover as other input. Clicks use the app's accessibility action when available. A pointer fallback requires a visible target inside the shared monitor. If the snapshot has expired or the target changed, the bot needs to read the tree again. When AT-SPI identifies a password field as the target of a text replacement or the focus of a typing action, OwnBot ends screen control and asks you to enter the password yourself. The tree can still include password fields.

The first capture can show a KDE permission dialog. OwnBot Desktop posts a notification after taking the screenshot. Only the bot sees the screenshot. OwnBot does not show it in the chat or save it as a file. Audit records store screen actions, coordinates, key names, and typed character counts.

With multiple monitors, the OwnBot approval dialog lists them by connector name, such as `DP-1`, and you choose the one the bot may use. In the KDE sharing dialog, share your whole screen. OwnBot crops screenshots to the chosen monitor and keeps pointer actions inside it. Keyboard input follows desktop focus. Disconnecting the chosen monitor ends control. OwnBot Desktop remembers the monitor, and KDE can remember the share, for later runs.

KDE does not report which monitor a single-monitor share shows. If you share one monitor and OwnBot cannot match it by size, or it is not the monitor you chose, control does not start. OwnBot Desktop then asks you to share your whole screen and forgets the remembered KDE share, so KDE asks again next time.

Control starts on the first screenshot with multiple monitors, the first window tool call, or the first input action. Unless you enabled control without asking, OwnBot Desktop shows the bot name and a 60-second approval dialog. Choose **Allow** to allow control for that run. With multiple monitors, the dialog also appears when no monitor has been chosen yet. **Deny**, Escape, closing the dialog, or expiration refuses control. KDE may also show a dialog to allow keyboard and pointer control and share a monitor. OwnBot Desktop keeps the portal restore token in its local configuration so KDE can reuse the permission it granted.

The tray displays **Bot is controlling the screen** while a session is active. Moving the mouse or pressing a key ends control and releases any keys the bot held. Wayland does not say who made an input, so OwnBot ignores activity while its own pointer is moving. If you keep using the computer, control ends about two seconds after the bot’s last input; a brief touch during a bot movement can go unnoticed. Choose **Stop bots now** in the tray to stop immediately and disable sharing. The registered OwnBot shortcut also stops screen control. Control ends when the run finishes, you sign out, or OwnBot Desktop quits. On a compositor without Wayland idle notifications, use the tray or the registered shortcut.

## Stop or remove the connection

- **Stop bots now** cancels active requests, closes the connection, and turns sharing off. Active command process groups are stopped and pending command dialogs close. An interrupted incoming transfer removes its temporary file. Enable it again from the tray when you are ready.
- **Remove** under **Your computers** closes the connection and revokes the desktop device key. The desktop app will need a new sign-in.
- **Sign out** from the desktop tray ends the device session and removes the computer from the host.

To remove the app and its local files, follow the [uninstall steps](../apps/desktop/README.md#uninstall).
