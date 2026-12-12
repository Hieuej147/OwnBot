import { expect, test, type Page } from "@playwright/test";
import { startFakeVoiceServer } from "../../../packages/testkit/src/fake-voice.ts";
import { chat, openSeededBot } from "./helpers.ts";

test.use({
  permissions: ["microphone"],
  launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] },
});

type DriveMicrophone = (level: number, frames: number) => void;
type VoiceWindow = Window & { driveMicrophone?: DriveMicrophone };

async function emitMicrophone(page: Page, level: number, frames: number) {
  await page.evaluate(({ level, frames }) => (window as VoiceWindow).driveMicrophone!(level, frames), { level, frames });
}

test("a voice call speaks a reply and hears an interruption in the same chat", async ({ page }) => {
  const first = "Tell me about the launch";
  const second = "Please change the subject";
  const speech = await startFakeVoiceServer({ transcripts: [first, second], speechMs: 5000 });
  try {
    // Chromium supplies the real media track and permissions. Feed the worklet's consumer
    // synchronously at user-controlled boundaries so the two utterances never race playback.
    await page.addInitScript(() => {
      const Worklet = AudioWorkletNode;
      window.AudioWorkletNode = class extends Worklet {
        constructor(context: BaseAudioContext, name: string, options?: AudioWorkletNodeOptions) {
          super(context, name, options);
          if (name !== "ownbot-voice-capture") return;
          this.port.addEventListener("message", (event) => event.stopImmediatePropagation());
          (window as VoiceWindow).driveMicrophone = (level, frames) => {
            const samples = new Float32Array(2048).fill(level);
            for (let i = 0; i < frames; i++) this.port.onmessage?.(new MessageEvent("message", { data: samples }));
          };
        }
      };
    });
    await openSeededBot(page);
    const origin = new URL(page.url()).origin;
    const headers = { origin };
    const config = { endpoint: speech.endpoint, transcriptionModel: "whisper", speechModel: "fake", voice: "default", language: null };
    expect((await page.request.put("/api/admin/voice", { headers, data: config })).ok()).toBe(true);
    try {
      await page.reload();
      await chat(page).getByRole("button", { name: "Start voice call" }).click();
      const dialog = page.getByRole("dialog");
      const status = dialog.getByRole("status");
      await expect(status).toHaveText("Listening");
      await emitMicrophone(page, 0.2, 20);
      await emitMicrophone(page, 0, 25);
      await expect(status).toHaveText("Speaking");
      await expect(dialog.getByText(first, { exact: true })).toBeVisible();
      expect(speech.spoken.length).toBeGreaterThan(0);

      await emitMicrophone(page, 0.25, 20);
      await expect(status).toHaveText("Listening");
      await emitMicrophone(page, 0, 25);
      await expect(dialog.getByText(second, { exact: true })).toBeVisible();
      await dialog.getByRole("button", { name: "End call", exact: true }).click();
      await expect(dialog).toBeHidden();
      await expect(chat(page).getByText(second, { exact: true })).toBeVisible();
    } finally {
      await page.request.delete("/api/admin/voice", { headers });
    }
  } finally {
    await speech.close();
  }
});
