import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  BotIdSchema, BotResponseSchema, HTML_RENDER_TOOL, RunSubmissionSchema, ThreadResponseSchema,
  TOOL_CALL, UI_SHOW_TOOL, UiShowResultSchema, readA2uiActivity, readA2uiSurfaceInput, readRichUiPreview,
  splitVisualMarkers, storedCallTarget,
} from "../contracts/src/index.ts";
import { readSse } from "../../apps/mobile/lib/api/sse.ts";
import questions from "./visual-eval-questions.json" with { type: "json" };

type VisualTool = typeof UI_SHOW_TOOL | typeof HTML_RENDER_TOOL;
type Question = (typeof questions)[number];
type Outcome = "finished" | "interrupted" | "run_error" | "stream_ended" | "timeout" | "request_error";
type Result = {
  id: number;
  expected: string;
  answer: "visual" | "text" | "none";
  tool: VisualTool | "native_a2ui" | null;
  firstPayloadValid: boolean | null;
  firstTextMs: number | null;
  firstVisualMs: number | null;
  outcome: Outcome;
  surface: "chat" | "simulated" | "rich_ui_off" | "off_not_configured";
};
type Call = { name: string; arguments: string; tool?: VisualTool; valid?: boolean; help?: boolean };
type Frame = {
  type?: string; role?: string; delta?: string; messageId?: string; activityType?: string;
  replace?: boolean; content?: unknown; patch?: unknown; toolCallId?: string; toolCallName?: string;
  outcome?: { type?: string }; metadata?: { ownbot?: { error?: string } };
};

function json(value: string): unknown {
  try { return JSON.parse(value); } catch { return undefined; }
}

function visualTool(name: string): VisualTool | undefined {
  if (name === UI_SHOW_TOOL || name === HTML_RENDER_TOOL) return name;
}

function measurements() {
  const calls = new Map<string, Call>();
  const text = new Map<string, string>();
  let firstTextMs: number | null = null;
  let firstVisualMs: number | null = null;
  let firstSurfaceTool: Result["tool"] = null;
  let committed = false;

  function observe(frame: Frame, elapsed: number) {
    if (firstTextMs === null && frame.type === "TEXT_MESSAGE_CONTENT" && frame.messageId && typeof frame.delta === "string") {
      const current = (text.get(frame.messageId) ?? "") + frame.delta;
      if (splitVisualMarkers(current, { streaming: true }).some((piece) => piece.kind === "text" && piece.text.trim())) {
        firstTextMs = elapsed;
        text.clear();
      } else text.set(frame.messageId, current);
    }
    if (frame.toolCallId) {
      const id = frame.toolCallId;
      const name = frame.toolCallName;
      if (frame.type === "TOOL_CALL_START" && name && (visualTool(name) || name === TOOL_CALL)) {
        calls.set(id, { name, arguments: "", tool: visualTool(name) });
      }
      const call = calls.get(id);
      if (call && frame.type === "TOOL_CALL_ARGS" && call.name === TOOL_CALL && typeof frame.delta === "string") {
        call.arguments += frame.delta;
      }
      if (call && frame.type === "TOOL_CALL_END" && call.name === TOOL_CALL) {
        call.tool = visualTool(storedCallTarget(call).name);
        call.arguments = "";
      }
      if (call?.tool && frame.type === "TOOL_CALL_RESULT" && typeof frame.content === "string") {
        const result = json(frame.content);
        const error = frame.metadata?.ownbot?.error;
        call.help = call.tool === UI_SHOW_TOOL && (error === "truncated" ||
          (!!result && typeof result === "object" && "composition" in result && "guidance" in result));
        if (!error && UiShowResultSchema.safeParse(result).success) call.valid = true;
        if (error === "invalid_arguments" && !!result && typeof result === "object" && "code" in result && result.code === "invalid_arguments") {
          call.valid = false;
        }
      }
    }
    const preview = readRichUiPreview(frame);
    if (preview?.status === "building" && (preview.surface || preview.page)) {
      firstVisualMs ??= elapsed;
      firstSurfaceTool ??= preview.tool;
    }
    if (frame.type !== "ACTIVITY_SNAPSHOT") return;
    const surface = readA2uiActivity(frame);
    if (surface && ("htmlPage" in surface || (!surface.closed && readA2uiSurfaceInput(surface)))) {
      committed = true;
      firstVisualMs ??= elapsed;
      firstSurfaceTool ??= "htmlPage" in surface ? HTML_RENDER_TOOL : calls.get(surface.toolCallId)?.tool ?? "native_a2ui";
    }
  }

  return { observe, result: () => {
    const first = [...calls.values()].find((call) => call.tool && !call.help);
    return { answer: committed ? "visual" : firstTextMs === null ? "none" : "text",
      tool: first?.tool ?? firstSurfaceTool, firstPayloadValid: first?.valid ?? null, firstTextMs, firstVisualMs } as const;
  } };
}

function options() {
  const { values } = parseArgs({ options: {
    run: { type: "boolean" }, case: { type: "string" }, out: { type: "string" }, help: { type: "boolean" },
  } });
  if (values.help || !values.run) return;
  const base = new URL(process.env.OWNBOT_EVAL_URL ?? "");
  const localHttp = base.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(base.hostname);
  if ((!localHttp && base.protocol !== "https:") || base.username || base.password || base.href !== `${base.origin}/`) {
    throw new Error("Set OWNBOT_EVAL_URL to an HTTPS origin or loopback HTTP origin.");
  }
  const botId = BotIdSchema.safeParse(process.env.OWNBOT_EVAL_BOT_ID);
  const key = process.env.OWNBOT_EVAL_DEVICE_KEY;
  if (!botId.success || !key) throw new Error("Set OWNBOT_EVAL_BOT_ID and OWNBOT_EVAL_DEVICE_KEY.");
  const selected = questions.filter(({ id }) => values.case === undefined || id === Number(values.case));
  if (!selected.length) throw new Error("Choose a case from 1 to 40.");
  return { base, botId: botId.data, key, selected, out: values.out ?? ".agent-logs/visual-eval" };
}

function markdown(results: Result[], mode: "auto" | "off") {
  const percentile = (key: "firstTextMs" | "firstVisualMs", p: number) => {
    const values = results.flatMap((row) => row[key] ?? []).sort((a, b) => a - b);
    return values[Math.ceil(values.length * p) - 1] ?? "—";
  };
  const measured = results.filter(({ firstPayloadValid }) => firstPayloadValid !== null);
  const show = (value: unknown) => value ?? "—";
  return [
    "# OwnBot visual answer eval", "", `Rich UI setting ${mode}.`, "",
    `Visual answers ${results.filter(({ answer }) => answer === "visual").length}/${results.length}.`,
    `Valid first payloads ${measured.filter(({ firstPayloadValid }) => firstPayloadValid).length}/${measured.length} measured.`,
    `First text p50/p95 ${percentile("firstTextMs", 0.5)}/${percentile("firstTextMs", 0.95)} ms.`,
    `First visual p50/p95 ${percentile("firstVisualMs", 0.5)}/${percentile("firstVisualMs", 0.95)} ms.`, "",
    "| Case | Expected | Answer | Tool | First payload valid | First text ms | First visual ms | Outcome | Surface |",
    "| --- | --- | --- | --- | --- | ---: | ---: | --- | --- |",
    ...results.map((r) => `| ${r.id} | ${r.expected} | ${r.answer} | ${show(r.tool)} | ${show(r.firstPayloadValid)} | ${show(r.firstTextMs)} | ${show(r.firstVisualMs)} | ${r.outcome} | ${r.surface} |`), "",
  ].join("\n");
}

async function main() {
  let config: ReturnType<typeof options>;
  try { config = options(); } catch {
    // CLI parsing and URL parsing can echo the original input through their errors.
    console.error("Check --case (1–40), OWNBOT_EVAL_URL, OWNBOT_EVAL_BOT_ID and OWNBOT_EVAL_DEVICE_KEY.");
    process.exitCode = 1;
    return;
  }
  if (!config) {
    console.log("Usage: node --import tsx packages/dev-tools/visual-eval.ts --run [--case 1–40] [--out directory]");
    return;
  }
  if (process.env.CI) {
    console.error("The visual eval runs only outside CI.");
    process.exitCode = 1;
    return;
  }
  const { base, botId, key, selected, out } = config;
  const request = (path: string, signal: AbortSignal, body?: object) => fetch(new URL(path, base), {
    redirect: "error", signal,
    headers: { Authorization: `Bearer ${key}`, Accept: path.endsWith("/runs") ? "text/event-stream" : "application/json",
      ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
  });

  const botResponse = await request(`/api/bots/${botId}`, AbortSignal.timeout(15_000));
  if (!botResponse.ok) throw new Error("Bot request failed.");
  const { bot } = BotResponseSchema.parse(await botResponse.json());
  const mode = bot.richUi ?? "auto";
  const results: Result[] = [];
  await mkdir(out, { recursive: true });
  const report = new Date().toISOString().replaceAll(":", "-");

  async function run(question: Question): Promise<Result> {
    const signal = AbortSignal.timeout(180_000);
    const meter = measurements();
    let outcome: Outcome = "stream_ended";
    try {
      const thread = await request(`/api/bots/${botId}/threads`, signal, { title: `Visual eval ${question.id}` });
      if (!thread.ok) throw new Error("Thread request failed.");
      const { thread: { id: threadId } } = ThreadResponseSchema.parse(await thread.json());
      const content = question.context ? `${question.context}\n\n${question.question}` : question.question;
      const body = RunSubmissionSchema.parse({ threadId, runId: crypto.randomUUID(), state: {},
        messages: [{ id: crypto.randomUUID(), role: "user", content }], tools: [], context: [], forwardedProps: {} });
      const started = performance.now();
      const reply = await request(`/api/agents/${botId}/runs`, signal, body);
      for await (const { data } of readSse(reply, signal)) {
        const parsed = json(data);
        if (!parsed || typeof parsed !== "object") continue;
        const frame = parsed as Frame;
        meter.observe(frame, Math.round(performance.now() - started));
        if (frame.type === "RUN_ERROR") { outcome = "run_error"; break; }
        if (frame.type === "RUN_FINISHED") { outcome = frame.outcome?.type === "interrupt" ? "interrupted" : "finished"; break; }
      }
      if (signal.aborted && outcome === "stream_ended") outcome = "timeout";
    } catch {
      outcome = signal.aborted ? "timeout" : "request_error";
    }
    return { id: question.id, expected: question.expected, ...meter.result(), outcome,
      surface: question.id === 40 ? (mode === "off" ? "rich_ui_off" : "off_not_configured")
        : question.id >= 37 ? "simulated" : "chat" };
  }

  for (const question of selected) {
    const result = await run(question);
    results.push(result);
    await writeFile(join(out, `${report}.json`), JSON.stringify({ mode, results }, null, 2) + "\n");
    await writeFile(join(out, `${report}.md`), markdown(results, mode));
    console.log(`Case ${result.id}: ${result.answer}, ${result.outcome}`);
  }
}

main().catch(() => {
  console.error("Visual eval could not start or write its summaries. Check bot access and the output directory.");
  process.exitCode = 1;
});
