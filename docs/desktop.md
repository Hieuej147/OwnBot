# OwnBot Desktop for Linux

OwnBot Desktop opens your OwnBot host in a dedicated window. The tray lets you start a chat, check updates, or sign out. The app can show desktop notifications while its window is closed.

## Connect this computer

1. Open OwnBot Desktop and enter your host's HTTPS address. Select **Check connection**, then **Continue** and **Sign in**. Approve the device in your system browser. Local development hosts can use HTTP on loopback. Computer sharing requires a device key from a host with provider sign-in.
2. Open the tray menu, select **Let bots use this computer**, and approve the local confirmation. The menu shows **Computer: connected** after the host accepts the connection.
3. Open **Settings → Devices → Your computers** to see your computer's status and last connection time.
4. For a bot you want to grant access, turn on **Can use my computer** in its settings. Desktop file access is available to bots you own.

Sharing starts off when you launch the app. Bot grants start off and are saved to your OwnBot account. The desktop app opens the connection to your host, so your computer needs no incoming port.

## What bots can do

Bots you grant can list folders, read files in text or base64, and create, overwrite, or append to files. They can copy whole files from your computer into OwnBot artifacts and save OwnBot artifacts or files from their workspace to your computer. Whole-file transfers stream in chunks and uploads respect the host's free-disk reserve. A list can be truncated, so ask for a specific subfolder when you need more entries.

Use an absolute path or a path starting with `~/`. A bot can access files wherever your desktop account has permission, including through symlinks. An incoming transfer needs permission to create a temporary file in the destination folder. A small write to an existing file can use the file’s write permission directly. OwnBot asks about writes and incoming transfers when **Before a bot acts** is set to review changes. Reads and sending a file to OwnBot use read permissions.

File access is available in chats and direct group turns you start. Personal tasks, routines, delegated group work, and external AG-UI agents are ineligible. In chat, file operations carry an **on your computer** badge. The desktop app shows a local notification for completed writes and transfers.

## Stop or remove the connection

- **Stop bots now** cancels active requests, closes the connection, and turns sharing off. An interrupted incoming transfer removes its temporary file. Enable it again from the tray when you are ready.
- **Remove** under **Your computers** closes the connection and revokes the desktop device key. The desktop app will need a new sign-in.
- **Sign out** from the desktop tray ends the device session and removes the computer from the host.

For the development setup and desktop build requirements, see the [desktop README](../apps/desktop/README.md).
