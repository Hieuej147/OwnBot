# Voice

Open a bot's chat to dictate a message, read a reply aloud, or start a hands-free call. Voice uses the bot and conversation you already have. The owner or an admin can enable it for the host under **Settings → Voice**.

## Connect OpenAI

1. Set the speech server address to `https://api.openai.com/v1` and enter the API key. To save a key, the host needs its [secrets encryption key](configuration.md#connect-postgres-and-store-files).
2. Enter the transcription model, speech model, and default voice. An example combination is `whisper-1`, `tts-1`, and `alloy`.
3. Leave the language blank for automatic detection, or set a hint such as `en` for English or `vi` for Vietnamese. The speech model and voice determine which languages it can speak.
4. Choose **Test** to play a short synthesis sample. Save to turn on voice, then dictate a short message to check transcription too.

## Connect a self-hosted server

Use an OpenAI-compatible server that serves both `POST /audio/transcriptions` and `POST /audio/speech`, or place Whisper and your text-to-speech service behind a gateway that implements those routes. Enter its base URL up to the API prefix, for example `http://speech.example.test:8080/v1`, and use the model and voice IDs the server accepts. Leave the API key blank if the server requires no credentials.

For a private service, add its exact origin, including scheme and port, to `VOICE_PRIVATE_ORIGINS` in the API server's environment, then restart the API. Loopback is allowed from the API process. In Compose, loopback refers to the API container, so use the speech service's reachable network address if it runs elsewhere. Use HTTPS for public endpoints. A key can go over HTTP to loopback or a private origin explicitly configured by the operator.

The host sends microphone recordings and text for playback to the configured speech address. It keeps the resulting user message and bot reply in normal chat history. Recordings are held in memory for the request. Saved keys are encrypted, and changing the address clears the saved key unless you supply one for the new address.

## Use voice in chat

- Select the microphone beside the composer to record. Stop to put the transcript into the composer, edit it if needed, then send. Escape cancels recording or transcription.
- Select **Read aloud** on a bot reply. Use **Stop reading** to stop.
- Select **Start voice call** in the chat header for hands-free conversation. A short silence submits the turn. You can mute, toggle captions, or end the call. Use HTTPS or local loopback for microphone access.
- Speak over playback to interrupt it. If the bot is still working, your next spoken message queues for a fresh turn. The current run can finish in chat even if you end the call.
- Answer approvals and questions using their cards on screen. Voice resumes after you answer.
- Set a **Speech voice** in the bot's runtime settings to override the host default. Leave it blank to use the host's voice.
- Choose **Remove** in Voice settings to turn voice off and delete the configuration and its encrypted key.
