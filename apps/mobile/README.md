# OwnBot mobile

M-1 opens an existing OwnBot chat by ID. It shows stored history and streams new replies. Use an OwnBot host with provider sign-in, a device key issued to your account, and a chat that account can open. See [device authentication](../../packages/contracts/README.md#device-authentication) for key issuance.

## Android emulator

Install the pinned workspace dependencies from the repository root with `pnpm install --frozen-lockfile --ignore-scripts`. With the Android SDK and an emulator ready, run these commands from the repository root.

```sh
EXPO_OFFLINE=1 EXPO_NO_TELEMETRY=1 EXPO_NO_DOTENV=1 pnpm --filter @ownbot/mobile exec expo prebuild --platform android --no-install
pnpm --filter @ownbot/mobile android
```

Expo SDK 58 uses the New Architecture. Enter the host's HTTPS origin and device key, then paste the chat UUID from the web address bar and tap **Open chat**. In development, `http://10.0.2.2:<port>` reaches a local host from the standard Android emulator. That host must already accept Bearer device keys. Development builds may also connect to HTTP loopback. Expo's development server supplies the JS bundle while developing.

Use **Show 500 samples** in a development build to exercise the message list with local sample rows. The Maestro flow in `.maestro/chat.yaml` expects a test host, a seeded chat, a streamed fixture reply, and a second prompt that keeps a run open long enough to stop it.

## Code layout

`app/` contains Expo Router entry points. `components/` contains the session form and native chat UI. `lib/` contains the origin-bound transport, foreground synchronization, AG-UI agent, and theme. Unit tests sit beside that code and run from the root with `pnpm exec vitest run apps/mobile`.

The session keeps a draft for each chat. When the app returns to the foreground, it reloads the current history window and replays any active run. Bot replies support Markdown, tool steps expand on tap, and attachments show their names and sizes.

The **Needs you** list opens chats with pending requests. Answer approvals, questions, confirmations, and API key requests above the composer. Visuals support forms, charts, and sortable tables. Custom visuals and HTML pages open in the browser.

The Maestro flows `.maestro/visual-form.yaml`, `.maestro/approval.yaml`, and `.maestro/question.yaml` start from an open, signed-in chat on a host running the fake provider fixtures.
