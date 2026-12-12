export type CallPhase = "connecting" | "listening" | "transcribing" | "thinking" | "speaking" | "waiting" | "ended";

export interface CallState {
  phase: CallPhase;
  muted: boolean;
  captions: boolean;
  heard: string;
  spoken: string;
  issue: string | null;
  failures: number;
  interrupted: boolean;
  resumed: boolean;
}

export const initialCallState: CallState = {
  phase: "connecting", muted: false, captions: true, heard: "", spoken: "",
  issue: null, failures: 0, interrupted: false, resumed: false,
};

export type CallEvent =
  | { type: "ready" | "recorded" | "played" | "interrupt" | "wait" | "answered" | "mute" | "captions" | "end" }
  | { type: "empty"; resume?: boolean }
  | { type: "sent" | "speak"; text: string }
  | { type: "failure"; message: string; fatal?: boolean };

const MAX_FAILURES = 3;

export function reduceCall(state: CallState, event: CallEvent): CallState {
  if (state.phase === "ended") return state;
  switch (event.type) {
    case "ready":
      return state.phase === "connecting" ? { ...state, phase: "listening" } : state;
    case "recorded":
      return state.phase === "listening" && !state.muted ? { ...state, phase: "transcribing", issue: null } : state;
    case "empty":
      if (event.resume && (state.phase === "listening" || state.phase === "transcribing")) return { ...state, phase: "thinking", interrupted: false };
      return state.phase === "transcribing" ? { ...state, phase: "listening" } : state;
    case "sent":
      return state.phase === "transcribing"
        ? { ...state, phase: "thinking", heard: event.text, spoken: "", interrupted: false, resumed: false } : state;
    case "speak":
      if (state.phase === "waiting") return { ...state, spoken: event.text };
      return state.phase === "thinking" || state.phase === "speaking"
        ? { ...state, phase: "speaking", spoken: event.text } : state;
    case "played":
      return state.phase === "thinking" || state.phase === "speaking"
        ? { ...state, phase: "listening", failures: 0, issue: null, resumed: false } : state;
    case "interrupt":
      return !state.muted && (state.phase === "speaking" || state.phase === "thinking")
        ? { ...state, phase: "listening", interrupted: true, spoken: "" } : state;
    case "wait":
      return { ...state, phase: "waiting", spoken: "" };
    case "answered":
      return state.phase === "waiting" ? { ...state, phase: "thinking", interrupted: false, resumed: true, spoken: "" } : state;
    case "mute":
      return { ...state, muted: !state.muted, phase: state.phase === "transcribing" ? "listening" : state.phase };
    case "captions":
      return { ...state, captions: !state.captions };
    case "failure": {
      const failures = state.failures + 1;
      return { ...state, phase: event.fatal || failures >= MAX_FAILURES ? "ended" : state.phase === "waiting" ? "waiting" : "listening",
        issue: event.message, failures, interrupted: true };
    }
    case "end":
      return { ...state, phase: "ended" };
  }
}

const ABBREVIATION = /(?:^|\s)(?:mr|mrs|ms|dr|prof|st|tp|ts|ths|pgs|vd|v\.v|e\.g|i\.e)\.$/iu;
const sentenceEnd = /[.!?…]+[”’"')\]]*(?=\s|$)/gu;

export function splitSpeech(text: string, finished = false): { sentences: string[]; rest: string } {
  // Keep unfinished fenced code out of the stream, including punctuation inside it.
  const fences = /(?:^|\n)[ \t]*(?:`{3,}|~{3,})[^\n]*(?:\n|$)/g;
  let opened = false;
  let fenceStart = 0;
  for (const fence of text.matchAll(fences)) {
    if (!opened) fenceStart = fence.index;
    opened = !opened;
  }
  const available = !finished && opened ? text.slice(0, fenceStart) : text;
  const sentences: string[] = [];
  const blocks = /(?:^|\n)[ \t]*(`{3,}|~{3,})[^\n]*(?:\n|$)[\s\S]*?(?:\n[ \t]*\1[ \t]*(?:\n|$)|$)/g;
  const ranges = Array.from(available.matchAll(blocks), (match) => [match.index, match.index + match[0].length] as const);
  let cursor = 0;
  for (const mark of available.matchAll(sentenceEnd)) {
    const end = mark.index + mark[0].length;
    // A trailing period after a digit may still be a decimal.
    if (!finished && end === available.length && mark[0] === "." && /\d/u.test(available[mark.index - 1] ?? "")) break;
    if (ranges.some(([from, to]) => mark.index >= from && mark.index < to)) continue;
    const sentence = available.slice(cursor, end).trim();
    if (ABBREVIATION.test(sentence) || /(?:^|\s)\p{Lu}\.$/u.test(sentence)) continue;
    if (sentence) sentences.push(sentence);
    cursor = end;
  }
  const rest = text.slice(cursor);
  if (finished && rest.trim()) sentences.push(rest.trim());
  return { sentences, rest: finished ? "" : rest };
}

const VIETNAMESE = /[ăâđêôơưàáảãạằắẳẵặầấẩẫậèéẻẽẹềếểễệìíỉĩịòóỏõọồốổỗộờớởỡợùúủũụừứửữựỳýỷỹỵ]/iu;
const WORDS = /[\p{L}\p{M}\p{N}]+/gu;

export function spokenNotice(kind: "code" | "visual" | "approval", text: string): string {
  const language = VIETNAMESE.test(text) ? "vi" : "en";
  const notices = {
    en: { code: "Code is on the screen.", visual: "A visual is on the screen.", approval: "I need an answer on the screen." },
    vi: { code: "Có mã trên màn hình.", visual: "Có hình ảnh hoặc bảng trên màn hình.", approval: "Bạn cần trả lời trên màn hình." },
  };
  return notices[language][kind];
}

export function speakableText(text: string): string {
  const code = spokenNotice("code", text);
  const visual = spokenNotice("visual", text);
  return text
    .replace(/(?:^|\n)[ \t]*(`{3,}|~{3,})[^\n]*(?:\n|$)[\s\S]*?(?:\n[ \t]*\1[ \t]*(?:\n|$)|$)/g, " " + code + " ")
    .replace(/(?:^|\n)[ \t]*\|[^\n]+\|(?:[ \t]*\n[ \t]*\|[^\n]+\|)*[ \t]*/g, " " + visual + " ")
    .replace(/!\[[^\]]*\]\([^)\n]*\)|<img\b[^>]*>/gi, " " + visual + " ")
    .replace(/\[([^\]]+)\]\([^)\n]*\)/g, "$1")
    .replace(/<?(?:https?:\/\/|www\.)[^\s>]+>?/giu, " ")
    .replace(/<[^>\n]+>/g, " ")
    .replace(/^\s*(?:#{1,6}|>|[-+*]|\d+[.)])\s+/gm, "")
    .replace(/[*_~`]/g, "")
    .replace(/[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\u200d\ufe0f\u20e3]/gu, "")
    .replace(/\s+/gu, " ").trim();
}

export function speechChunks(text: string, maxLength: number): string[] {
  const chunks: string[] = [];
  let chunk = "";
  for (const character of text) {
    if (chunk.length + character.length > maxLength) {
      chunks.push(chunk.trim());
      chunk = "";
    }
    chunk += character;
  }
  if (chunk.trim()) chunks.push(chunk.trim());
  return chunks.filter(Boolean);
}

function words(text: string): string[] {
  return text.normalize("NFC").toLowerCase().match(WORDS) ?? [];
}

/** Short replies such as "yes" are never discarded based on a word match alone. */
export function isPlaybackEcho(transcript: string, played: string): boolean {
  const heard = words(transcript);
  const spoken = words(played);
  if (heard.length < 3 || spoken.length < 3) return false;
  const shared = heard.filter((word, index) => index > 0 && spoken.some((candidate, at) =>
    candidate === word && spoken[at - 1] === heard[index - 1])).length;
  return shared / (heard.length - 1) >= 0.8;
}

export function isSpeechInterruption(micLevel: number, playbackLevel: number, heldMs: number): boolean {
  return heldMs >= 220 && micLevel >= Math.max(0.026, playbackLevel * 0.65);
}
