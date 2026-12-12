import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Loopback OpenAI-compatible model emulator for offline tests.
 * Scripted steps: each request consumes the next step (last step repeats).
 * Records every request body + whether the client signal was aborted.
 */

export type EmulatorResponse =
  | {
      kind: "stream";
      reasoningContent?: string[];
      reasoningDetails?: Array<Record<string, unknown>>;
      /** Ordered deltas, including reasoning after text, in one provider step. */
      deltas?: Array<{ content?: string; reasoning_content?: string; reasoning_details?: Array<Record<string, unknown>> }>;
      chunks: string[];
      delayMs?: number;
      usage?: Record<string, unknown>;
      /** Writes each SSE frame as two writes, cut in the middle of a multibyte UTF-8 character. */
      splitMultibyte?: boolean;
    }
  | { kind: "error"; status: number; message: string }
  | { kind: "hang"; delayMs: number }
  | { kind: "truncate"; chunks: string[]; delayMs?: number }
  | { kind: "midstream-error"; chunks: string[]; errorMessage: string; delayMs?: number }
  | {
      /** Text chunks (optional), then the tool calls as streamed `delta.tool_calls`, finish_reason "tool_calls". */
      kind: "tool-calls";
      /** Deterministic barrier between provider frames, instead of timing-based races. */
      afterFrame?: (index: number) => Promise<void>;
      text?: string[];
      calls: EmulatorToolCall[];
      /**
       * Sent as one delta's reasoning_details before the calls: where OpenRouter carries a model's
       * encrypted reasoning (Gemini's thought signature as {type: "reasoning.encrypted", data}).
       */
      reasoningDetails?: Array<Record<string, unknown>>;
      reasoningContent?: string[];
      delayMs?: number;
      usage?: Record<string, unknown>;
    };

/** One streamed tool call: `arguments` is sent as is (it may be malformed JSON on purpose). */
export interface EmulatorToolCall {
  id: string;
  name: string;
  arguments: string;
  /** Offsets (UTF-16) where `arguments` is cut into separate chunks; none sends it in one chunk. */
  splitArgsAt?: number[];
  /**
   * Sent as the call's `extra_content` on its first delta: the vendor extension Gemini's
   * OpenAI-compatible endpoint carries a thought signature in ({google: {thought_signature}}).
   */
  extraContent?: Record<string, unknown>;
}

export interface EmulatorStep {
  expect?: (body: unknown) => void;
  response: EmulatorResponse;
}

export interface EmulatorRequest {
  body: unknown;
  clientAborted: boolean;
  closed: Promise<void>;
}

export interface EmulatorInstance {
  url: string;
  requests: EmulatorRequest[];
  stop(): Promise<void>;
}

const SSE_HEADERS: Record<string, string> = {
  "content-type": "text/event-stream",
  "cache-control": "no-cache",
  connection: "keep-alive",
};

function chunk(content: string | null, finishReason: string | null): string {
  return JSON.stringify({
    id: "gen-emulator",
    object: "chat.completion.chunk",
    created: 1700000000,
    model: "emulator",
    choices: [{ index: 0, delta: content === null ? {} : { content }, finish_reason: finishReason }],
  });
}

function toolCallChunk(toolCall: Record<string, unknown>): string {
  return JSON.stringify({
    id: "gen-emulator",
    object: "chat.completion.chunk",
    created: 1700000000,
    model: "emulator",
    choices: [{ index: 0, delta: { tool_calls: [toolCall] }, finish_reason: null }],
  });
}

function reasoningDetailsChunk(details: Array<Record<string, unknown>>): string {
  return JSON.stringify({
    id: "gen-emulator",
    object: "chat.completion.chunk",
    created: 1700000000,
    model: "emulator",
    choices: [{ index: 0, delta: { reasoning_details: details }, finish_reason: null }],
  });
}

/** `text` cut at the given offsets (those inside it), in order: never an empty piece but for "". */
function splitAt(text: string, offsets: readonly number[] = []): string[] {
  const cuts = [...new Set(offsets)].filter((offset) => offset > 0 && offset < text.length).sort((a, b) => a - b);
  const pieces: string[] = [];
  let start = 0;
  for (const cut of [...cuts, text.length]) {
    pieces.push(text.slice(start, cut));
    start = cut;
  }
  return pieces;
}

/**
 * The SSE data lines of a tool-calls response (OpenAI chat completions format): text deltas, a
 * reasoning_details delta (when set), then per call a first delta with id, type, name, the first
 * piece of the arguments and extra_content (when set), then one delta per further piece (index
 * only), then an empty delta with finish_reason "tool_calls".
 */
function toolCallsData(response: Extract<EmulatorResponse, { kind: "tool-calls" }>): string[] {
  const data = (response.text ?? []).map((content) => chunk(content, null));
  for (const reasoning_content of response.reasoningContent ?? []) data.push(JSON.stringify({ id: "gen-emulator", object: "chat.completion.chunk", created: 1700000000, model: "emulator", choices: [{ index: 0, delta: { reasoning_content }, finish_reason: null }] }));
  if (response.reasoningDetails) data.push(reasoningDetailsChunk(response.reasoningDetails));
  response.calls.forEach((call, index) => {
    const [first = "", ...rest] = splitAt(call.arguments, call.splitArgsAt);
    data.push(toolCallChunk({
      index,
      id: call.id,
      type: "function",
      function: { name: call.name, arguments: first },
      ...(call.extraContent ? { extra_content: call.extraContent } : {}),
    }));
    for (const piece of rest) data.push(toolCallChunk({ index, function: { arguments: piece } }));
  });
  data.push(chunk(null, "tool_calls"));
  return data;
}

/** Writes an SSE frame; splitMultibyte: cut after the first byte of the first multibyte character (if any). */
async function writeSseFrame(
  res: import("node:http").ServerResponse,
  data: string,
  splitMultibyte: boolean,
): Promise<boolean> {
  const frame = Buffer.from(`data: ${data}\n\n`, "utf8");
  const lead = splitMultibyte ? frame.findIndex((byte) => byte >= 0xc0) : -1;
  if (lead < 0) return res.write(frame);
  res.write(frame.subarray(0, lead + 1));
  await new Promise((resolve) => setTimeout(resolve, 5));
  return res.write(frame.subarray(lead + 1));
}

function writeSse(res: import("node:http").ServerResponse, data: string): boolean {
  return res.write(`data: ${data}\n\n`);
}

/**
 * write() returned false: the socket's buffer is full (a frame over its high-water mark), not
 * closed. Resolves once it drained, or closed (the caller's `closed` check then ends the response).
 */
function drained(res: import("node:http").ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    res.once("drain", resolve);
    res.once("close", resolve);
  });
}

async function respond(
  response: EmulatorResponse,
  res: import("node:http").ServerResponse,
): Promise<void> {
  // req.signal is Node 24+; the response "close" event works on Node 22.
  let closed = false;
  res.once("close", () => {
    closed = true;
  });

  switch (response.kind) {
    case "error": {
      res.writeHead(response.status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: response.message } }));
      return;
    }
    case "hang": {
      await new Promise((resolve) => setTimeout(resolve, response.delayMs));
      if (closed) return;
      res.writeHead(200, SSE_HEADERS);
      res.end();
      return;
    }
    case "midstream-error": {
      res.writeHead(200, SSE_HEADERS);
      for (const content of response.chunks) {
        if (closed) return;
        if (!writeSse(res, chunk(content, null))) await drained(res);
        if (response.delayMs) await new Promise((resolve) => setTimeout(resolve, response.delayMs));
      }
      if (closed) return;
      writeSse(
        res,
        JSON.stringify({
          id: "gen-emulator",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "emulator",
          error: { code: "server_error", message: response.errorMessage },
          choices: [{ index: 0, delta: {}, finish_reason: "error" }],
        }),
      );
      writeSse(res, "[DONE]");
      res.end();
      return;
    }
    case "tool-calls": {
      res.writeHead(200, SSE_HEADERS);
      let frameIndex = 0;
      for (const data of toolCallsData(response)) {
        if (closed) return;
        if (!writeSse(res, data)) await drained(res);
        if (response.afterFrame) await response.afterFrame(frameIndex);
        frameIndex += 1;
        if (response.delayMs) await new Promise((resolve) => setTimeout(resolve, response.delayMs));
      }
      if (response.usage && !closed) {
        writeSse(
          res,
          JSON.stringify({
            id: "gen-emulator",
            object: "chat.completion.chunk",
            created: 1700000000,
            model: "emulator",
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
            usage: response.usage,
          }),
        );
      }
      if (!closed) writeSse(res, "[DONE]");
      res.end();
      return;
    }
    case "stream":
    case "truncate": {
      res.writeHead(200, SSE_HEADERS);
      if (response.kind === "stream") {
        for (const delta of response.deltas ?? []) {
          const data = JSON.stringify({ id: "gen-emulator", object: "chat.completion.chunk", created: 1700000000, model: "emulator", choices: [{ index: 0, delta, finish_reason: null }] });
          if (!writeSse(res, data)) await drained(res);
        }
        for (const reasoning_content of response.reasoningContent ?? []) writeSse(res, JSON.stringify({ id: "gen-emulator", object: "chat.completion.chunk", created: 1700000000, model: "emulator", choices: [{ index: 0, delta: { reasoning_content }, finish_reason: null }] }));
        if (response.reasoningDetails) writeSse(res, reasoningDetailsChunk(response.reasoningDetails));
      }
      for (let index = 0; index < response.chunks.length; index += 1) {
        if (closed) return;
        const isLast = index === response.chunks.length - 1;
        const data = chunk(response.chunks[index]!, isLast ? "stop" : null);
        const split = response.kind === "stream" && response.splitMultibyte === true;
        if (!(await writeSseFrame(res, data, split))) await drained(res);
        if (response.delayMs) await new Promise((resolve) => setTimeout(resolve, response.delayMs));
      }
      if (response.kind === "truncate") {
        // Truncated stream: close without sending [DONE] and without sending usage.
        res.end();
        return;
      }
      // stream: send the usage chunk then [DONE] (exact OpenRouter format).
      if (response.usage && !closed) {
        writeSse(
          res,
          JSON.stringify({
            id: "gen-emulator",
            object: "chat.completion.chunk",
            created: 1700000000,
            model: "emulator",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: response.usage,
          }),
        );
      }
      if (!closed) writeSse(res, "[DONE]");
      res.end();
      return;
    }
  }
}

export async function startModelEmulator(steps: EmulatorStep[]): Promise<EmulatorInstance> {
  const requests: EmulatorRequest[] = [];
  let stepIndex = 0;

  const server: Server = createServer((req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "method not allowed" } }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (part: Buffer) => chunks.push(part));
    req.on("end", () => {
      let body: unknown = null;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        body = null;
      }
      const step = steps[Math.min(stepIndex, steps.length - 1)]!;
      stepIndex += 1;
      try {
        step.expect?.(body);
      } catch {
        // expect() failures surface via the recorded request; the test asserts on it.
      }
      const record: EmulatorRequest = {
        body,
        clientAborted: false,
        closed: new Promise<void>((resolve) => {
          res.on("close", () => {
            record.clientAborted = !res.writableEnded;
            resolve();
          });
        }),
      };
      requests.push(record);
      void respond(step.response, res);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}/api/v1/chat/completions`,
    requests,
    stop: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
