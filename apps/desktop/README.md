# OwnBot Desktop for Linux

OwnBot Desktop opens a self-hosted OwnBot deployment in one window. The tray keeps the app running when the window closes and offers Quick ask, Sign out, Start at login, update checks, and Quit. A signed-in device can show desktop alerts for replies, approvals, tasks, and failed runs.

## Run from a checkout

Install the standard Tauri Linux build tools and development libraries for WebKitGTK 4.1, Ayatana AppIndicator, and libsecret. Debian-family package names are `libwebkit2gtk-4.1-dev`, `libayatana-appindicator3-dev`, and `libsecret-1-dev`. The desktop session needs a running Secret Service implementation such as GNOME Keyring or KWallet with Secret Service enabled. Tray presentation, notification clicks, screen positioning, and global shortcuts depend on the desktop environment. Linux scheme registration uses `xdg-utils`.

From the repository root, with workspace dependencies already available, run:

```sh
pnpm --filter @ownbot/desktop dev
```

Choose the deployment address that serves both the web app and `/health`.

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

## Security

The window stays on the selected HTTPS origin. HTTP is accepted for `localhost`, `127.0.0.1`, and `[::1]`. Cross-origin web links open in the system browser. The bundled settings page has a small local-only Tauri capability. The app accepts the browser's return link once for the pending flow. Rust stores the device key in Secret Service and keeps the flow verifier in memory. The host's one-time desktop handoff code expires after 60 seconds.

Native requests go to the configured server and, when enabled, the `Hieuej147/ownbot` GitHub Releases API. The desktop app sends no telemetry and downloads no updates. WebKit handles the hosted page's subresources under that page's web policy.
