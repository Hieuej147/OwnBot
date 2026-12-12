# OwnBot mobile

OwnBot mobile opens chats from your OwnBot host and streams new replies. Sign in with a device key issued to your account. See [device authentication](../../packages/contracts/README.md#device-authentication) for key issuance.

## Android emulator

Install the pinned workspace dependencies from the repository root with `pnpm install --frozen-lockfile --ignore-scripts`. With the Android SDK and an emulator ready, run these commands from the repository root.

```sh
EXPO_OFFLINE=1 EXPO_NO_TELEMETRY=1 EXPO_NO_DOTENV=1 pnpm --filter @ownbot/mobile exec expo prebuild --platform android --no-install
pnpm --filter @ownbot/mobile android
```

Enter the host's HTTPS origin and tap **Continue**. Open **Device settings** on your host to create a key, paste it into the app, and tap **Connect**. Open a chat from the list or use **New chat** to pick a bot. In development, `http://10.0.2.2:<port>` reaches a local host from the standard Android emulator. The host must accept Bearer device keys. Development builds may also connect to HTTP loopback.

Use **Show 500 samples** in a development build to exercise the message list with local sample rows. The Maestro flows in `.maestro/` expect a test host and seeded chat, with a fresh test device key for the flow that signs out. The streaming flow also expects a fixture reply and a second prompt that keeps a run open long enough to stop it.

## Code layout

`app/` contains Expo Router entry points. `components/` contains the session form and native chat UI. `lib/` contains the origin-bound transport, foreground synchronization, saved chats, AG-UI agent, and theme. Unit tests sit beside that code. Run a focused file from the root with `pnpm exec vitest run apps/mobile/lib/session/session.test.ts`.

The app keeps its device key in secure storage. It can open the saved chat list and recently used chats offline. Cached messages are read-only until the host syncs. The app checks for changes and resumes active runs in the foreground. Sign out from **Settings** to remove the local key and saved chats.
