# OwnBot Desktop for Linux

OwnBot Desktop opens your OwnBot host in a dedicated window. The tray lets you start a chat, check updates, or sign out. The app can show desktop notifications while its window is closed.

## Connect this computer

1. Open OwnBot Desktop and enter your host's HTTPS address. Select **Check connection**, then **Continue** and **Sign in**. Approve the device in your system browser. Local development hosts can use HTTP on loopback. Computer sharing requires a device key from a host with provider sign-in.
2. Open the tray menu, select **Let bots use this computer**, and approve the local confirmation. The menu shows **Computer: connected** after the host accepts the connection.
3. Open **Settings → Devices → Your computers** to see your computer's status and last connection time.
4. For a bot you want to grant access, turn on **Can use my computer** in its settings. Desktop access is available to bots you own.

Sharing starts off when you launch the app. Bot grants start off and are saved to your OwnBot account. The desktop app opens the connection to your host, so your computer needs no incoming port.

## What bots can do

Bots you grant can list folders, read files in text or base64, and create, overwrite, or append to files. They can copy whole files from your computer into OwnBot artifacts and save OwnBot artifacts or files from their workspace to your computer. Whole-file transfers stream in chunks and uploads respect the host's free-disk reserve. A list can be truncated, so ask for a specific subfolder when you need more entries.

Use an absolute path or a path starting with `~/`. A bot can access files wherever your desktop account has permission, including through symlinks. An incoming transfer needs permission to create a temporary file in the destination folder. A small write to an existing file can use the file’s write permission directly. OwnBot asks about writes and incoming transfers when **Before a bot acts** is set to review changes. Reads and sending a file to OwnBot use read permissions.

Desktop access is available in chats and direct group turns you start. Personal tasks, routines, delegated group work, and external AG-UI agents are ineligible. In chat, file operations carry an **on your computer** badge. The desktop app shows a local notification for completed writes and transfers.

## Run commands

An eligible bot can run shell commands on your computer as your desktop account. OwnBot uses your login shell when available, starts in your home directory by default, and expands paths starting with `~/`. Chat shows the command, working directory, live output, and exit code. The default timeout is five minutes, and a bot can request up to an hour within the host's run limits.

By default, each command opens a local OwnBot approval window with the bot name, command, and working directory. Select **Run** to approve it. **Deny**, Escape, closing the window, or letting the 60-second countdown expire refuses the command. If several commands need approval, the desktop shows their dialogs one at a time.

In the bot's **Sandbox** settings, turn on **Can use my computer** to reveal **Run commands on my computer without asking**. The second switch starts off. Turning it on lets the bot run commands under your desktop account without the local prompt. OwnBot Desktop shows command notifications, and your OwnBot rules can still block a command. Turning the computer grant off also resets the command setting.

## Stop or remove the connection

- **Stop bots now** cancels active requests, closes the connection, and turns sharing off. Active command process groups are stopped and pending command dialogs close. An interrupted incoming transfer removes its temporary file. Enable it again from the tray when you are ready.
- **Remove** under **Your computers** closes the connection and revokes the desktop device key. The desktop app will need a new sign-in.
- **Sign out** from the desktop tray ends the device session and removes the computer from the host.

For the development setup and desktop build requirements, see the [desktop README](../apps/desktop/README.md).
