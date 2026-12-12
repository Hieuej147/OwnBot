import { describe, expect, test } from "vitest";
import { initialCallState, isPlaybackEcho, isSpeechInterruption, reduceCall, speakableText, speechChunks, splitSpeech, type CallEvent } from "./voice.ts";

const reduce = (...events: CallEvent[]) => events.reduce(reduceCall, initialCallState);
const ready = { type: "ready" } as const;
const recorded = { type: "recorded" } as const;
const sent = { type: "sent", text: "Xin chào" } as const;
const speak = { type: "speak", text: "Chào bạn!" } as const;
const fail = { type: "failure", message: "Disconnected" } as const;

describe("call reducer", () => {
  test("connects, discards an empty transcript and completes a spoken turn", () => {
    expect(reduce(ready).phase).toBe("listening");
    expect(reduce(ready, recorded).phase).toBe("transcribing");
    expect(reduce(ready, recorded, { type: "empty" }).phase).toBe("listening");
    expect(reduce(ready, recorded, sent)).toMatchObject({ phase: "thinking", heard: sent.text });
    const speaking = reduce(ready, recorded, sent, speak);
    expect(speaking).toMatchObject({ phase: "speaking", spoken: speak.text });
    expect(reduceCall(speaking, { type: "played" }).phase).toBe("listening");
  });

  test("interrupts thinking and playback, and remembers the next accepted turn", () => {
    for (const state of [reduce(ready, recorded, sent), reduce(ready, recorded, sent, speak)]) {
      const interrupted = reduceCall(state, { type: "interrupt" });
      expect(interrupted).toMatchObject({ phase: "listening", interrupted: true, spoken: "" });
      expect(reduceCall(interrupted, speak)).toBe(interrupted);
      expect([recorded, sent].reduce(reduceCall, interrupted)).toMatchObject({ interrupted: false, phase: "thinking" });
    }
  });

  test("waits for an on-screen answer, even when speech arrives", () => {
    const waiting = reduce(ready, recorded, sent, { type: "wait" }, speak);
    expect(waiting).toMatchObject({ phase: "waiting", spoken: speak.text });
    expect(reduceCall(waiting, recorded)).toBe(waiting);
    expect(reduceCall(waiting, { type: "interrupt" })).toBe(waiting);
    expect(reduceCall(waiting, { type: "played" })).toBe(waiting);
    expect(reduceCall(waiting, fail).phase).toBe("waiting");
    expect(reduceCall(waiting, { type: "answered" }).phase).toBe("thinking");
  });

  test("mutes capture and toggles captions independently", () => {
    const muted = reduce(ready, recorded, { type: "mute" }, { type: "captions" });
    expect(muted).toMatchObject({ muted: true, phase: "listening", captions: false });
    expect(reduceCall(muted, recorded)).toBe(muted);
    expect(reduceCall(muted, { type: "mute" }).muted).toBe(false);
  });

  test("ends after three consecutive failures or one fatal failure, and resets after a completed turn", () => {
    expect(reduce(ready, fail, fail)).toMatchObject({ phase: "listening", issue: fail.message, failures: 2 });
    expect(reduce(ready, fail, fail, fail).phase).toBe("ended");
    expect(reduce({ ...fail, fatal: true }).phase).toBe("ended");
    expect(reduce(ready, fail, fail, recorded, sent, { type: "played" })).toMatchObject({ failures: 0, issue: null });
  });

  test("ends from every phase and ignores late events", () => {
    const states = [initialCallState, reduce(ready), reduce(ready, recorded), reduce(ready, recorded, sent),
      reduce(ready, recorded, sent, speak), reduce(ready, { type: "wait" }), reduce(ready, { type: "end" })];
    for (const state of states) {
      const ended = reduceCall(state, { type: "end" });
      expect(ended.phase).toBe("ended");
      for (const event of [ready, recorded, sent, speak, fail, { type: "answered" } as const]) expect(reduceCall(ended, event)).toBe(ended);
    }
  });
});

test("splits streaming English and Vietnamese around abbreviations, numbers and quotes", () => {
  expect(splitSpeech("Xin chào.").sentences).toEqual(["Xin chào."]);
  expect(splitSpeech("Hôm nay là ngày 3.").sentences).toEqual([]);
  expect(splitSpeech("Dr. Brown paid 3.50. “Okay!” Next")).toEqual({
    sentences: ["Dr. Brown paid 3.50.", "“Okay!”"], rest: " Next",
  });
  expect(splitSpeech("Ở TP. Huế hôm nay trời đẹp. Bạn đi đâu? Mình đi học.", true).sentences).toEqual([
    "Ở TP. Huế hôm nay trời đẹp.", "Bạn đi đâu?", "Mình đi học.",
  ]);
  expect(splitSpeech("Đây là mã:\n~~~js\nx(); console.log('Hi!');").sentences).toEqual([]);
});

test("reads Unicode text, summarizes visuals and handles code without speaking its contents", () => {
  expect(speakableText("**Hello** 🙂 [world](https://example.test)!\n~~~js\nthrow new Error();\n~~~\n![plot](plot.png)"))
    .toBe("Hello world! Code is on the screen. A visual is on the screen.");
  expect(speakableText("## Xin chào 👋\n- Cảm ơn!\n| Cột | Giá |\n|---|---|")).toBe("Xin chào Cảm ơn! Có hình ảnh hoặc bảng trên màn hình.");
  expect(speechChunks("A𠀀B", 2)).toEqual(["A", "𠀀", "B"]);
});

test("compares normalized word sequences and gates interruption on sustained speech above playback", () => {
  expect(isPlaybackEcho("Chào Bạn hôm nay khỏe không?".normalize("NFD"), "Chào bạn hôm nay khỏe không? Tôi khỏe.")).toBe(true);
  expect(isPlaybackEcho("Được rồi", "Được rồi, tôi hiểu bạn.")).toBe(false);
  expect(isPlaybackEcho("Bạn có đi với tôi không?", "Tôi khỏe, cảm ơn bạn.")).toBe(false);
  expect(isSpeechInterruption(0.04, 0.12, 800)).toBe(false);
  expect(isSpeechInterruption(0.09, 0.10, 150)).toBe(false);
  expect(isSpeechInterruption(0.09, 0.10, 250)).toBe(true);
});
