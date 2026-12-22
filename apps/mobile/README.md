# OwnBot mobile

Use OwnBot on your phone to chat with bots, work in groups, and manage [tasks](../../docs/tasks.md) and routines. You can search messages, answer approvals, talk to a bot by voice, and view or control its computer. Use **Settings** to manage the app and turn on push notifications.

Use an OwnBot host with provider sign-in. Enter its HTTPS origin and tap **Sign in**. In your browser, sign in to the host if prompted, check the device name and tap **Allow**. If your browser stays open, tap **Return to OwnBot**. The app remembers the host address and saves the device key in secure storage.

To enter a key manually, create one in the web app under **Settings → Devices**, then choose **Use a device key** in the mobile app. Device keys expire after 90 days. Sign out on the phone or revoke the device on the web to end access and remove its push registration.

## Build a signed Android APK

1. Use the project's pinned Node and pnpm versions and prepare the workspace dependencies. Install the JDK, Android SDK, NDK and build tools required by the bundled Expo template. The signing script uses an installed Gradle distribution and cached dependencies in offline mode. The Gradle version is listed in the template's `android/gradle/wrapper/gradle-wrapper.properties`. Set `OWNBOT_ANDROID_GRADLE` to the absolute path of that version's `bin/gradle` if it is installed outside the wrapper cache.
2. Create a release keystore outside the repository. The command prompts for passwords. Keep a secure backup of the file, alias and passwords.

   ```sh
   keytool -genkeypair -v -keystore "$HOME/ownbot-release.p12" -storetype PKCS12 -alias ownbot -keyalg RSA -keysize 2048 -validity 10000
   ```

3. Set `OWNBOT_ANDROID_KEYSTORE` to its absolute path and `OWNBOT_ANDROID_KEY_ALIAS` to `ownbot`. Supply `OWNBOT_ANDROID_STORE_PASSWORD` and `OWNBOT_ANDROID_KEY_PASSWORD` through your shell's secure prompt or secret manager. For a PKCS12 keystore these passwords are usually the same. Keep password values out of shell history and turn off shell tracing before setting them.
4. If you want push notifications, follow the setup below before building. From the repository root, run

   ```sh
   bash apps/mobile/plugins/build-android-release.sh
   ```

   The signed arm64 APK is written to `apps/mobile/android/app/build/outputs/apk/release/app-release.apk`. The script uses local Expo prebuild and Gradle with telemetry disabled. It reports missing signing settings by name. Add `--online` to the first build on a machine so that Gradle can download the Android libraries. Later builds run offline.
5. Copy the APK to an arm64 Android phone and open it, or connect an authorized phone over USB and run `adb install apps/mobile/android/app/build/outputs/apk/release/app-release.apk`.
6. For an upgrade, update `version` and increase `android.versionCode` in [app.config.ts](app.config.ts). Keep the same package ID and signing key. Open the new APK on the phone or add `-r` to `adb install` to keep the app's data. **If you lose the signing key, people must uninstall and reinstall with the replacement key.**

## Set up optional push notifications

1. Create a project in the Expo dashboard and set `OWNBOT_EXPO_PROJECT_ID` to its project UUID on the build machine. The Expo project is used to relay push. Build and sign the APK locally.
2. Create a Firebase project and add an Android app with package name `run.ownbot.mobile`. Download `google-services.json`, keep it outside the repository or in its ignored location, and set `OWNBOT_ANDROID_GOOGLE_SERVICES_FILE` to its absolute path. Add the Firebase Cloud Messaging v1 service-account credential to the Android push credentials for your Expo project. The Firebase app file goes into the Android build. Keep the service-account credential in Expo and your secure backup.
3. Enable [mobile push on the host](../../docs/configuration.md#enable-mobile-push).
4. Build and install the APK, sign in, and allow the phone's permission prompt. If no prompt appears, go to **Settings → This phone** and turn on **Push notifications**. Use the switches there to choose which alerts this phone receives. Android builds with a registered background task fetch the bot name, group name, and preview directly from the signed-in OwnBot host. When the task cannot reach the host, it shows a generic alert. Builds without the Android background task use generic alerts from Expo. Expo receives opaque identifiers, the alert kind, and the unread count. Tapping an alert opens its chat, group, or task. Supported launchers show the number of unread chats and groups. For an iOS build with working APNs credentials in Expo, set `OWNBOT_IOS_PUSH_ENABLED=true` on the build machine.

If alerts don't arrive, check [mobile push troubleshooting](../../docs/troubleshooting.md#mobile-alerts-do-not-arrive).

## Android emulator

Install the pinned workspace dependencies from the repository root with `pnpm install --frozen-lockfile --ignore-scripts`. With the Android SDK and an emulator ready, run these commands from the repository root.

```sh
EXPO_OFFLINE=1 EXPO_NO_TELEMETRY=1 EXPO_NO_DOTENV=1 pnpm --filter @ownbot/mobile exec expo prebuild --platform android --no-install
pnpm --filter @ownbot/mobile android
```

Sign in and open a chat from the list, or use **New chat** to pick a bot. In development, `http://10.0.2.2:<port>` reaches a local host from the standard Android emulator. The host must accept Bearer device keys. Development builds may also connect to HTTP loopback. A single-user host without an identity provider shows a message when you try browser sign-in.

The Maestro flows in `.maestro/` expect a test host and seeded chat, with a fresh test device key for the flow that signs out. The streaming flow also expects a fixture reply and a second prompt that keeps a run open long enough to stop it.

The Tasks flow in `.maestro/tasks.yaml` needs a test bot that replies to `OWNBOT_MOBILE_TASK_PROMPT` and fails the first run of `OWNBOT_MOBILE_FAIL_TASK_PROMPT` before succeeding on retry. Set `OWNBOT_MOBILE_TASK_TITLE` to the title the host displays for the first prompt.

## Code layout

`app/` contains Expo Router entry points. `components/` contains the session form and native chat UI. `lib/` contains the origin-bound transport, foreground synchronization, saved chats, AG-UI agent, and color access. Unit tests sit beside that code. Run a focused file from the root with `pnpm exec vitest run apps/mobile/lib/session/session.test.ts`.

Style components with Tailwind classes through [Uniwind](https://docs.uniwind.dev). `global.css` holds the light and dark colors and uses the web app's token names. Use `useTheme()` only where a native view takes a color value, such as charts, Markdown, and navigation. Write class names in full so that Tailwind can find them.

The app keeps its device key in secure storage. It can open the saved chat list and recently used chats offline. A chat opened from a saved copy can send once the host confirms its first load. An already loaded chat stays usable when you return to the app while it checks for changes and reconnects any running reply. Android can save the reply it fetches to build a notification so it is available when you open the chat. Sign out from **Settings** to remove the local key and saved chats.

The inbox uses a dot and bold title for unread chats. Pinned bots show their unread chat counts. A chat is marked read after the latest reply is displayed in the foreground, including when you open it from a push alert. **Mark as unread** in chat options keeps it unread until you reopen the chat. Offline copies show the last known unread status.

Create and edit bots, groups and routines from the app. Dictate a message, have a reply read aloud, or call a bot when the host has a speech service. A call keeps the screen on and ends when you leave the app. The phone asks for the microphone the first time. Press **Stop and talk** to interrupt a spoken reply.

Open **Computer** in a bot's settings to watch or control its screen, browse its files and read its activity. **Settings** covers connections, the vault, archived groups and, for owners and administrators, providers and people. Memory, skills and app access are in each bot's settings. The app sends secrets only over HTTPS.

Use the web app to open a computer's terminal, manage its backups, edit the skill library, set up a routine's webhook, and choose which bots a member can use.

The session keeps a draft for each chat. Tap **Attach files** in a direct chat to choose from the photo library, take a photo, or browse files. The camera requests permission when you use it. Uploads stop when you leave the chat or the app. You can retry them when you return. Picked files stay in the session draft until you send or remove them. You can send files on their own or with a message.

Bot replies support Markdown, tool steps expand on tap, and attachments show their names and sizes.

The **Needs you** list opens chats with pending requests. Answer approvals, questions, confirmations, and API key requests above the composer. Visuals support forms, charts, and sortable tables. Custom visuals and HTML pages open inside the app.

The Maestro flows `.maestro/visual-form.yaml`, `.maestro/approval.yaml`, and `.maestro/question.yaml` start from an open, signed-in chat on a host running the fake provider fixtures.

Use **Search messages** on the home screen to find replies and prompts across your bots. Tap a result to open its message when the host history includes it.

**Chat options** includes context compaction for supported chats and context clearing for the bot's main chat. The transcript keeps context markers in saved copies. **Show earlier messages** loads history from the host. When the transcript includes multiple message versions, use **Previous** and **Next** to browse them.
