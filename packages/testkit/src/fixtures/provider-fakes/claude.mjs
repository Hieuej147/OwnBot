// A fake `claude` CLI (stream-json over stdio) for the Claude adapter tests. It answers the SDK's
// initialize, then for each user message: announces a session, streams text, asks to run Bash
// (can_use_tool), calls the OwnBot MCP tool get_current_time (mcp_message) and reports a result.
// The replyOnly predicate can end a turn after streaming text. The CLI entry logs to FAKE_PROVIDER_LOG.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

import { pathToFileURL } from "node:url";

function groupRequest(input) {
  const lines = input.split("\n");
  const marker = lines.findIndex((line) => line.startsWith("Group data (JSON"));
  return marker < 0 ? undefined : JSON.parse(lines[marker + 1]).request;
}

export function fakeClaude(send, log, argv, { replyOnly, holdTurn, releaseTurn, askQuestion, nativeQuestion, confirmCard, attachReply, sendFile, scriptedTurn, welcomeTurn, failTurn } = {}) {
  const waiting = new Map();
  let counter = 0;
  let preToolUse;
  let acceptSteer;
  const request = (body) => new Promise((resolve) => {
    const id = `fake-${++counter}`;
    waiting.set(id, resolve);
    send({ type: "control_request", request_id: id, request: body });
  });
  const resume = argv.find((arg) => arg.startsWith("--resume="))?.slice("--resume=".length);
  const sessionId = resume ?? "fake-claude-session";
  const pluginDirs = argv.flatMap((arg, index) => arg === "--plugin-dir" && argv[index + 1] ? [argv[index + 1]] : []);
  let skillAllowlist;
  let initialized = false;
  let contextTokens = 85;
  let contextFallback = false;
  log({ argv });

  const delta = (text, kind = "text_delta") => send({
    type: "stream_event", parent_tool_use_id: null, uuid: crypto.randomUUID(), session_id: sessionId,
    event: { type: "content_block_delta", index: 0, delta: kind === "text_delta" ? { type: kind, text } : { type: kind, thinking: text } },
  });
  const streamTool = (event) => send({
    type: "stream_event", parent_tool_use_id: null, uuid: crypto.randomUUID(), session_id: sessionId, event: { index: 1, ...event },
  });
  const toolOpen = (name, id) => streamTool({ type: "content_block_start", content_block: { type: "tool_use", name, id, input: {} } });
  const toolArgs = (partial_json) => streamTool({ type: "content_block_delta", delta: { type: "input_json_delta", partial_json } });
  const toolStop = () => streamTool({ type: "content_block_stop" });
  const toolStart = (name, id) => {
    toolOpen(name, id);
    toolStop();
  };
  function callDeferred(requestId, toolUseId, id, args) {
    const input = { id, arguments: args };
    toolOpen("mcp__ownbot__tool_call", toolUseId);
    toolArgs(JSON.stringify(input));
    toolStop();
    return request({ subtype: "mcp_message", server_name: "ownbot", message: {
      jsonrpc: "2.0", id: requestId, method: "tools/call", params: { name: "tool_call", arguments: input },
    } });
  }
  async function askNative(toolUseId, questions) {
    const tool = "AskUserQuestion";
    const input = { questions };
    toolStart(tool, toolUseId);
    const hook = preToolUse ? await request({
      subtype: "hook_callback", callback_id: preToolUse, tool_use_id: toolUseId,
      input: { hook_event_name: "PreToolUse", tool_name: tool, tool_input: input, tool_use_id: toolUseId },
    }) : {};
    const permission = hook.hookSpecificOutput?.permissionDecision === "deny" ? { behavior: "deny" }
      : await request({ subtype: "can_use_tool", tool_name: tool, input, tool_use_id: toolUseId });
    log({ nativeQuestion: permission });
    return permission.behavior === "allow" ? permission.updatedInput?.answers : undefined;
  }

  async function waitForSteerRelease(announce = true) {
    if (announce) delta("Waiting for a steered message. ");
    while (true) {
      const steered = await new Promise((resolve) => { acceptSteer = resolve; });
      acceptSteer = undefined;
      if (releaseTurn?.(steered)) return;
      if (announce) delta("Steered message received. ");
    }
  }

  async function turn(input) {
    // A group turn carries its request in one line of JSON. The scripted replies match the request's own text.
    const group = groupRequest(input);
    const text = group?.text ?? input;
    send({ type: "system", subtype: "init", session_id: sessionId, uuid: crypto.randomUUID(), cwd: "/workspace", tools: ["Bash"], mcp_servers: [], model: "fake", permissionMode: "default", slash_commands: [], output_style: "default", skills: [], plugins: [], apiKeySource: "none", claude_code_version: "0.0.0" });
    if (sessionId === "missing-session") {
      send({ type: "result", subtype: "error_during_execution", is_error: true, duration_ms: 1, duration_api_ms: 1, num_turns: 0, stop_reason: null, total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {}, permission_denials: [], errors: [`No conversation found with session ID: ${sessionId}`], uuid: crypto.randomUUID(), session_id: sessionId });
      return;
    }
    const finish = () => send({ type: "result", subtype: "success", is_error: false, duration_ms: 1, duration_api_ms: 1, num_turns: 1, result: "done", stop_reason: "end_turn", total_cost_usd: 0.01, usage: { input_tokens: 11, cache_creation_input_tokens: 2_000, cache_read_input_tokens: 18_000, output_tokens: 7 }, modelUsage: { "claude-fake": { contextWindow: 100 } }, permission_denials: [], uuid: crypto.randomUUID(), session_id: sessionId });
    if (text === "/compact") {
      if (resume) {
        send({ type: "system", subtype: "status", status: "compacting", uuid: crypto.randomUUID(), session_id: sessionId });
        send({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual", pre_tokens: 85, post_tokens: 18 }, uuid: crypto.randomUUID(), session_id: sessionId });
        contextTokens = 20;
      }
      finish();
      return;
    }
    if (text === "context fallback") {
      contextFallback = true;
      const assistant = (id, parent_tool_use_id, usage) => send({
        type: "assistant", parent_tool_use_id, uuid: crypto.randomUUID(), session_id: sessionId,
        message: { id, model: "claude-fake", role: "assistant", content: [], usage },
      });
      assistant("main", null, { input_tokens: 6, output_tokens: 1 });
      assistant("main", null, { input_tokens: 7, output_tokens: 3, cache_creation_input_tokens: 11, cache_read_input_tokens: 13 });
      assistant("subagent", "toolu_child", { input_tokens: 80, output_tokens: 10 });
      finish();
      return;
    }
    const fail = () => send({ type: "result", subtype: "error_during_execution", is_error: true, duration_ms: 1, duration_api_ms: 1, num_turns: 0, stop_reason: null,
      total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {}, permission_denials: [],
      errors: ["Fixture provider failure."], uuid: crypto.randomUUID(), session_id: sessionId });
    const paths = attachReply?.(text);
    const shouldFail = failTurn?.(text);
    if (shouldFail && !paths) {
      // Open an assistant row without any visible reply, then let the browser attach before failing.
      delta(" ");
      await waitForSteerRelease(false);
      fail();
      return;
    }
    delta("thinking about it", "thinking_delta");
    if (welcomeTurn?.(text)) {
      const question = "Hi! What should we start with?";
      const answers = await askNative("toolu_welcome", [{ header: "First task", question, multiSelect: false, options: [
        { label: "Draft an email", description: "A short note in your voice" },
        { label: "Edit a text", description: "Tighten something you wrote" },
        { label: "Plan a post", description: "An outline for a blog post" },
      ] }]);
      delta(answers?.[question] ? `Starting on: ${answers[question]}.` : "Message me whenever you are ready.");
      finish();
      return;
    }
    if (nativeQuestion?.(text)) {
      const question = "Which colours should we use?";
      const answers = await askNative("toolu_native_question", [{ header: "Colours", question, multiSelect: true, options: [
        { label: "Red", description: "A warm accent" },
        { label: "Blue", description: "A cool accent" },
      ] }]);
      delta(answers?.[question] ? `Claude received ${answers[question]}.` : "Claude received no answer.");
      if (holdTurn?.(text)) {
        delta(" ");
        await waitForSteerRelease();
      }
      finish();
      return;
    }
    if (confirmCard?.(text)) {
      toolStart("mcp__ownbot__ask_ui", "toolu_confirm");
      const { mcp_response } = await request({ subtype: "mcp_message", server_name: "ownbot", message: {
        jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "ask_ui", arguments: {
          block: {
            type: "confirm", title: "Publish this draft?", preview: "The launch is on Tuesday.",
            fields: [{ label: "Audience", value: "Project team" }, { label: "Channel", select: "channel", options: ["General", "Announcements"] }],
            actions: [{ id: "publish", label: "Publish", style: "primary", confirm: true }, { id: "keep", label: "Keep draft" }],
          },
        } },
      } });
      const result = JSON.parse(mcp_response.result.content[0].text);
      delta(result.status === "answered" ? `Confirm result: ${result.actionId} in ${result.values?.channel}.` : "No confirmation.");
      finish();
      return;
    }
    if (askQuestion?.(text)) {
      toolStart("mcp__ownbot__ask_user", "toolu_question");
      const { mcp_response } = await request({ subtype: "mcp_message", server_name: "ownbot", message: {
        jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "ask_user", arguments: {
          questions: [{ question: "Which colour?", options: [{ label: "Red" }, { label: "Blue" }] }],
        } },
      } });
      const result = JSON.parse(mcp_response.result.content[0].text);
      delta(result.status === "answered" ? `You chose ${result.answers[0].answer}.` : "No answer.");
      finish();
      return;
    }
    const skillName = text.trimEnd().split("\n").at(-1)?.match(/^Create fixture skill (fixture-skill-[a-f0-9]{8})\.$/)?.[1];
    if (skillName) {
      const { mcp_response } = await callDeferred(41, "toolu_skill", "create_skill", {
        name: skillName, description: "Summarize a project update.", body: "List decisions with one owner each.\n",
        files: { "examples/update.txt": "Review the draft on Tuesday." },
      });
      delta(mcp_response?.result && !mcp_response.result.isError ? "I saved and enabled the skill." : "The skill was not saved.");
      finish();
      return;
    }
    const script = scriptedTurn?.(text, { pluginDirs, skillAllowlist });
    if (script) {
      let reply = script.reply;
      for (const [index, { name, input, output, failed }] of (script.trace ?? []).entries()) {
        const id = `toolu_trace_${index}`;
        send({ type: "assistant", parent_tool_use_id: null, message: {
          content: [{ type: "tool_use", id, name, input }],
        } });
        send({ type: "user", parent_tool_use_id: null, message: {
          content: [{ type: "tool_result", tool_use_id: id, content: output, is_error: failed ?? false }],
        } });
      }
      if (script.vault) {
        const call = async (name, args, id) => {
          toolStart(`mcp__ownbot__${name}`, `toolu_${name}`);
          const { mcp_response } = await request({ subtype: "mcp_message", server_name: "ownbot", message: {
            jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args },
          } });
          return JSON.parse(mcp_response.result.content[0].text);
        };
        const { name, origin, url } = script.vault;
        const collected = await call("request_secret", { name, origin, label: "Inventory API key", auth: { type: "bearer" } }, 82);
        const result = collected.status === "saved" ? await call("secret_request", { name, url, method: "GET" }, 83) : null;
        if (result?.status !== 200 || !result.body?.includes("Inventory found")) reply = "Inventory could not be checked.";
      }
      if (script.richUi || script.htmlPage || script.uiUpdate) {
        const { mcp_response } = await request({ subtype: "mcp_message", server_name: "ownbot", message: {
          jsonrpc: "2.0", id: 56, method: "tools/list",
        } });
        const name = script.uiUpdate ? "ui_update" : script.htmlPage ? "html_render" : "ui_show";
        const argumentsList = script.uiUpdate ? [script.uiUpdate] : script.htmlPage ? [script.htmlPage] : script.richUi;
        const listed = mcp_response?.result?.tools?.find((tool) => tool.name === name);
        if (listed) {
          if (!listed._meta?.["anthropic/alwaysLoad"]) throw new Error(`${name} was not eagerly offered.`);
          for (const [index, args] of argumentsList.entries()) {
            toolOpen(`mcp__ownbot__${name}`, `toolu_rich_ui_${index}`);
            if (script.pauseArgsAfter) {
              const json = JSON.stringify(args);
              const pause = json.indexOf(script.pauseArgsAfter) + script.pauseArgsAfter.length;
              toolArgs(json.slice(0, pause));
              await waitForSteerRelease(false);
              toolArgs(json.slice(pause));
            }
            toolStop();
            const { mcp_response } = await request({ subtype: "mcp_message", server_name: "ownbot", message: {
              jsonrpc: "2.0", id: 57 + index, method: "tools/call", params: { name, arguments: args },
            } });
            if (!mcp_response?.result || mcp_response.result.isError) reply = "The visual could not be shown.";
          }
          if (script.holdAfterUi) await waitForSteerRelease(false);
        }
      }
      if (script.remember !== undefined) {
        toolStart("mcp__ownbot__remember", "toolu_remember");
        const { mcp_response } = await request({ subtype: "mcp_message", server_name: "ownbot", message: {
          jsonrpc: "2.0", id: 13, method: "tools/call", params: { name: "remember", arguments: { text: script.remember } },
        } });
        if (!mcp_response?.result || mcp_response.result.isError) reply = "I couldn't save that memory.";
      }
      if (script.task) {
        const { mcp_response } = await callDeferred(84, "toolu_create_task", "task_create", script.task);
        if (!mcp_response?.result || mcp_response.result.isError) reply = "I could not start the task.";
      }
      delta(reply);
      finish();
      return;
    }
    if (text.endsWith("Keep this chat short")) contextTokens = 13;
    delta(`You said ${text}. `);
    if (holdTurn?.(text)) {
      await waitForSteerRelease();
      delta("Queue turn finished. ");
      finish();
      return;
    }
    // "ask teammate <bot id>" sends that teammate a request through the OwnBot MCP tool.
    const teammate = text.split("\n").at(-1)?.match(/ask teammate ([0-9a-f-]{36})$/)?.[1];
    if (teammate) {
      const sent = await callDeferred(10, "toolu_send", "send_message", {
        recipientAgentIds: [teammate], text: "Build the landing page",
      });
      log({ sent: sent.mcp_response });
      delta("I asked my teammate.");
      finish();
      return;
    }
    // In a group task: "transfer to <bot id>" hands the task over, "assign eleven parts to <bot id>"
    // gives parts until the root's assignment limit pauses the work.
    const groupCommand = group && text.match(/(transfer to|assign eleven parts to) ([0-9a-f-]{36})$/);
    if (groupCommand) {
      const [, command, recipientAgentId] = groupCommand;
      const brief = { recipientAgentId, expectedResult: "Short notes", sourceMessageIds: [group.id] };
      for (let index = 0; index < (command === "transfer to" ? 1 : 11); index++) {
        const name = command === "transfer to" ? "channel_transfer" : "channel_assign";
        // Group tools are deferred for a CLI: they run through the catalog's tool_call.
        toolStart("mcp__ownbot__tool_call", `toolu_group_${index}`);
        const called = await request({ subtype: "mcp_message", server_name: "ownbot", message: {
          jsonrpc: "2.0", id: 20 + index, method: "tools/call", params: { name: "tool_call", arguments: { id: name, arguments: { ...brief, task: `Please review part ${index + 1}` } } },
        } });
        log({ [name]: called.mcp_response });
      }
      delta(command === "transfer to" ? "Handed it over." : "Gave the parts.");
      finish();
      return;
    }
    if (paths) {
      toolStart("mcp__ownbot__attach_files", "toolu_attach_reply");
      const attached = await request({ subtype: "mcp_message", server_name: "ownbot", message: {
        jsonrpc: "2.0", id: 28, method: "tools/call", params: { name: "attach_files", arguments: { paths } },
      } });
      if (shouldFail && !attached.mcp_response?.result?.isError) {
        delta(" ");
        fail();
        return;
      }
      delta(attached.mcp_response?.result?.isError ? "I could not attach the files." : "Here are the screenshot and notes.");
      finish();
      return;
    }
    const report = sendFile?.(text);
    const handoff = text.split("\n").at(-1)?.match(/hand off to group ([0-9a-f-]{36}) for ([0-9a-f-]{36})(?: .*|$)/);
    if (handoff) {
      if (report !== undefined) {
        toolStart("mcp__ownbot__write_file", "toolu_report");
        const written = await request({ subtype: "mcp_message", server_name: "ownbot", message: {
          jsonrpc: "2.0", id: 29, method: "tools/call", params: { name: "write_file", arguments: { path: "report.md", content: report } },
        } });
        log({ written: written.mcp_response });
      }
      toolStart("mcp__ownbot__tool_call", "toolu_handoff");
      const sent = await request({ subtype: "mcp_message", server_name: "ownbot", message: {
        jsonrpc: "2.0", id: 30, method: "tools/call",
        params: { name: "tool_call", arguments: { id: "send_to_channel", arguments: { channelId: handoff[1], text: "Please check the launch plan", recipientAgentIds: [handoff[2]], ...(report === undefined ? {} : { paths: ["report.md"] }) } } },
      } });
      log({ handoff: sent.mcp_response });
      delta("Handed it to the group.");
      finish();
      return;
    }
    if (replyOnly?.(text)) {
      finish();
      return;
    }
    if (text.endsWith("inspect tool ordering")) {
      delta("The fill went ");
      delta("through,");
      toolStart("mcp__ownbot_browser__browser_snapshot", "toolu_ordering");
      await request({ subtype: "mcp_message", server_name: "ownbot_browser", message: {
        jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "browser_snapshot", arguments: {} },
      } });
      finish();
      return;
    }
    const autoTool = {
      "auto-run": { tool: "Bash", input: { command: "ls -la" } },
      "auto-run read": { tool: "Read", input: { file_path: "/workspace/notes.md" } },
      "auto-run search": { tool: "WebSearch", input: { query: "fixture search" } },
      "auto-run schedule": { tool: "CronCreate", input: { cron: "0 12 * * *" } },
      "auto-run agent": { tool: "Agent", input: { prompt: "Check the status.", description: "Check status" } },
      "auto-run todo": { tool: "TodoWrite", input: { todos: [{ content: "Đọc ghi chú", status: "completed", activeForm: "Reading" }, { content: "Trả lời", status: "in_progress", activeForm: "Answering" }] } },
    };
    if (Object.hasOwn(autoTool, text)) {
      const { tool, input } = autoTool[text];
      const id = "toolu_auto";
      const hook = preToolUse ? await request({
        subtype: "hook_callback", callback_id: preToolUse, tool_use_id: id,
        input: { hook_event_name: "PreToolUse", tool_name: tool, tool_input: input, tool_use_id: id },
      }) : {};
      const denied = hook.hookSpecificOutput?.permissionDecision === "deny";
      log({ hook: hook.hookSpecificOutput?.permissionDecision ?? "defer" });
      if (!denied && tool === "WebSearch") {
        const decision = await request({ subtype: "can_use_tool", tool_name: tool, input, tool_use_id: id });
        log({ webPermission: decision.behavior });
      }
      if (!denied && tool === "Agent" && preToolUse) {
        const childId = "toolu_child";
        const child = await request({
          subtype: "hook_callback", callback_id: preToolUse, tool_use_id: childId,
          input: { hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: "/workspace/notes.md" },
            tool_use_id: childId, agent_id: "child", agent_type: "general-purpose" },
        });
        log({ childHook: child.hookSpecificOutput?.permissionDecision ?? "defer" });
      }
      const reason = hook.hookSpecificOutput?.permissionDecisionReason;
      if (denied && reason?.startsWith("The person did this themselves")) delta(reason);
      send({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id, name: tool, input }] } });
      send({ type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: id, is_error: denied, content: denied ? "Blocked" : "Directory entries" }] } });
      send({ type: "result", subtype: "success", usage: { input_tokens: 1, output_tokens: 1 } });
      return;
    }
    const permission = await request({ subtype: "can_use_tool", tool_name: "Bash", input: { command: "printf ok" }, tool_use_id: "toolu_fake" });
    log({ permission: permission.behavior });
    if (permission.behavior === "allow") {
      send({ type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "toolu_fake", content: "ok" }] } });
    }
    toolStart("mcp__ownbot__get_current_time", "toolu_clock");
    const tool = await request({ subtype: "mcp_message", server_name: "ownbot", message: { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "get_current_time", arguments: {} } } });
    log({ mcp: tool.mcp_response });
    if (text === "inspect MCP namespaces") {
      for (const name of ["ownbot", "ownbot_browser"]) {
        const { mcp_response } = await request({ subtype: "mcp_message", server_name: name, message: { jsonrpc: "2.0", id: 8, method: "tools/list" } });
        log({ server: name, tools: mcp_response.result.tools.map((entry) => entry.name) });
        log({ alwaysLoad: name, tools: mcp_response.result.tools.filter((entry) => entry._meta?.["anthropic/alwaysLoad"] === true).map((entry) => entry.name) });
      }
      const { behavior } = await request({ subtype: "can_use_tool", tool_name: "mcp__ownbot_browser__browser_snapshot", input: {}, tool_use_id: "browser" });
      toolStart("mcp__ownbot_browser__browser_snapshot", "browser");
      const browser = await request({ subtype: "mcp_message", server_name: "ownbot_browser", message: { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "browser_snapshot", arguments: {} } } });
      log({ browserPermission: behavior, browserResult: browser.mcp_response.result.isError });
    }
    delta(permission.behavior === "allow" ? "Ran it."
      : permission.message?.startsWith("The person did this themselves") ? permission.message : "Skipped it.");
    finish();
  }

  return (message) => {
    if (message.type === "control_request" && message.request.subtype === "initialize") {
      const { hooks, skills, plugins } = message.request;
      preToolUse = hooks?.PreToolUse?.[0]?.hookCallbackIds?.[0];
      skillAllowlist = skills;
      const requestedDirs = (plugins ?? []).filter(({ type }) => type === "local").map(({ path }) => path);
      if (!initialized && argv.includes("--await-initialize")) pluginDirs.push(...requestedDirs);
      initialized = true;
      send({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: {
        commands: [], models: [], account: {},
        ...(requestedDirs.length ? { plugins_applied: requestedDirs.every((path) => pluginDirs.includes(path)) } : {}),
      } } });
    } else if (message.type === "control_request" && message.request.subtype === "get_context_usage") {
      log({ contextUsageDetail: message.request.detail });
      send({ type: "control_response", response: { subtype: "success", request_id: message.request_id,
        response: { totalTokens: contextTokens, maxTokens: 90, rawMaxTokens: contextFallback ? 0 : 100 } } });
    } else if (message.type === "control_response") {
      waiting.get(message.response.request_id)?.(message.response.response ?? {});
      waiting.delete(message.response.request_id);
    } else if (message.type === "user") {
      const text = typeof message.message.content === "string" ? message.message.content : "";
      if (acceptSteer) acceptSteer(text);
      else void turn(text);
    }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const receive = fakeClaude(
    (message) => process.stdout.write(`${JSON.stringify(message)}\n`),
    (entry) => process.env.FAKE_PROVIDER_LOG && appendFileSync(process.env.FAKE_PROVIDER_LOG, `${JSON.stringify(entry)}\n`),
    process.argv.slice(2),
  );
  for await (const line of createInterface({ input: process.stdin })) {
    if (line.trim()) receive(JSON.parse(line));
  }
}
