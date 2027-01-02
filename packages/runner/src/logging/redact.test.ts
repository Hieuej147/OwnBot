import { describe, expect, test } from "vitest";
import { REDACTED, redactEntry, redactText, redactedErrorMessage } from "./redact.ts";

const SECRETS = {
  key: "sk-or-v1-SENTINELKEY0123456789",
  jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.SENTINELSIG",
  url: "https://user:SENTINELPASS@host.example/v1?key=SENTINELQUERY",
  db: "postgres://ownbot:SENTINELDBPASS@db.internal:5432/ownbot",
  email: "sentinel.person@example.com",
};

describe("redactText", () => {
  test.each([
    ["an API key", `key ${SECRETS.key} refused`, `key ${REDACTED} refused`],
    ["a JWT", `token ${SECRETS.jwt}`, `token ${REDACTED}`],
    ["a URL with credentials and query", `fetch ${SECRETS.url} failed`, `fetch ${REDACTED} failed`],
    ["a database URL", `connect ${SECRETS.db}`, `connect ${REDACTED}`],
    ["an e-mail address", `user ${SECRETS.email} not found`, `user ${REDACTED} not found`],
    ["a bearer token", "Authorization: Bearer SENTINELBEARER", `Authorization: Bearer ${REDACTED}`],
    ["basic credentials", "Basic dXNlcjpTRU5USU5FTA==", `Basic ${REDACTED}`],
    ["an assignment", "api_key=SENTINELASSIGN password: SENTINELPW", `api_key=${REDACTED} password: ${REDACTED}`],
  ])("drops %s", (_name, text, expected) => {
    expect(redactText(text)).toBe(expected);
  });

  test.each([
    ["API key: provider-secret", `API key: ${REDACTED}`],
    ["api-key = SENTINELKEY", `api-key = ${REDACTED}`],
    ["X-API-Key: SENTINELKEY", `X-API-Key: ${REDACTED}`],
    ['{"x_api_key": "SENTINELKEY"}', `{"x_api_key": ${REDACTED}}`],
    ["authorization=SENTINELAUTH", `authorization=${REDACTED}`],
    ["Proxy-Authorization: SENTINELAUTH", `Proxy-Authorization: ${REDACTED}`],
    ["password='SENTINEL PW'", `password=${REDACTED}`],
    ["PASSWD: SENTINELPW", `PASSWD: ${REDACTED}`],
    ["secret=SENTINELSECRET", `secret=${REDACTED}`],
    ["Client Secret: SENTINELSECRET", `Client Secret: ${REDACTED}`],
    ["client_secret=SENTINELSECRET", `client_secret=${REDACTED}`],
    ["token: SENTINELTOKEN", `token: ${REDACTED}`],
    ["access_token=SENTINELTOKEN", `access_token=${REDACTED}`],
    ["Refresh-Token: SENTINELTOKEN", `Refresh-Token: ${REDACTED}`],
    ["private key = SENTINELPRIVATE", `private key = ${REDACTED}`],
    ["session: SENTINELSESSION", `session: ${REDACTED}`],
  ])("drops a labeled credential: %s", (text, expected) => {
    expect(redactText(text)).toBe(expected);
  });

  test.each([
    ["Cookie: session=SENTINELCOOKIE; theme=dark", `Cookie: ${REDACTED}`],
    ["set-cookie: sid=SENTINELCOOKIE; Path=/\nnext line", `set-cookie: ${REDACTED}\nnext line`],
    ["Set_Cookie=sid=SENTINELCOOKIE", `Set_Cookie=${REDACTED}`],
  ])("drops the rest of a cookie line: %s", (text, expected) => {
    expect(redactText(text)).toBe(expected);
  });

  test.each([
    ["header was bearer SENTINELBEARER", `header was bearer ${REDACTED}`],
    ["(Basic SENTINELBASIC)", `(Basic ${REDACTED})`],
  ])("drops a Bearer/Basic credential anywhere: %s", (text, expected) => {
    expect(redactText(text)).toBe(expected);
  });

  test.each([
    ["a Google API key", "key AIzaSyA1234567890abcdefghijklmnopqrstuv rejected"],
    ["a GitHub personal token", "ghp_0123456789abcdefghijABCDEFGHIJ012345 rejected"],
    ["a GitHub OAuth token", "gho_0123456789abcdefghijABCDEFGHIJ012345 rejected"],
    ["a GitHub server token", "ghs_0123456789abcdefghijABCDEFGHIJ012345 rejected"],
    ["a Slack bot token", "xoxb-123456789012-abcdefghij rejected"],
    ["a Slack user token", "xoxp-123456789012-abcdefghij rejected"],
    ["an AWS access key id", "AKIAIOSFODNN7EXAMPLE rejected"],
    ["a hex key", "key 0123456789abcdef0123456789abcdef rejected"],
    ["a base64 token", "token dGhpcyBpcyBhIHNlY3JldCB2YWx1ZQ1== rejected"],
  ])("drops %s", (_name, text) => {
    expect(redactText(text)).toMatch(new RegExp(`^(?:key |token )?\\[Redacted\\] rejected$`));
  });

  test.each([
    ["user:pass@ in any scheme", "ftp://user:SENTINELPASS@files.example/x", `ftp://${REDACTED}@files.example/x`],
    ["a token query value", "GET /v1/models?token=SENTINELQ&x=1", `GET /v1/models?token=${REDACTED}&x=1`],
    ["a key query value", "/v1/models?key=SENTINELQ", `/v1/models?key=${REDACTED}`],
    ["an api_key query value", "/v1/x?a=1&api_key=SENTINELQ#top", `/v1/x?a=1&api_key=${REDACTED}#top`],
  ])("drops credentials in a URL: %s", (_name, text, expected) => {
    expect(redactText(text)).toBe(expected);
  });

  test.each([
    ["an Authorization header with another scheme", "Authorization: Token SENTINELAUTH", `Authorization: ${REDACTED}`],
    ["a proxy authorization with a custom scheme", "proxy-authorization=Bot SENTINELAUTH", `proxy-authorization=${REDACTED}`],
    ["a PEM private key", "key -----BEGIN PRIVATE KEY-----\nMIIESENTINELPEM\n-----END PRIVATE KEY----- done", `key ${REDACTED} done`],
    ["an OpenSSH private key cut before its end", "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlSENTINELPEM", REDACTED],
    ["a Google OAuth access token", "using ya29.a0SENTINELGOOGLE0123456789", `using ${REDACTED}`],
    ["a GitLab token", "glpat-SENTINELGITLAB01234567", REDACTED],
    ["a GitHub fine-grained token", "pat github_pat_11SENTINEL0_abcdefghijklmnopqrstuvwxyz", `pat ${REDACTED}`],
    ["a Slack app token", "xapp-1-SENTINELSLACK-0123", REDACTED],
    ["a Slack legacy token", "xoxa-2-SENTINELSLACK-0123", REDACTED],
    ["a Hugging Face token", "hf_SENTINELHUGGINGFACE0123456789abcd", REDACTED],
  ])("drops more credential shapes: %s", (_name, text, expected) => {
    expect(redactText(text)).toBe(expected);
  });

  test("keeps token counts and tokenizer names a provider error reports", () => {
    for (const text of [
      "400 max_tokens: 200000 > 64000, which is the maximum allowed",
      "usage input_tokens=1234 output_tokens=56 cache_read_input_tokens: 7",
      "tokens: 512",
      "tokenizer: cl100k_base",
    ]) {
      expect(redactText(text)).toBe(text);
    }
  });

  test("keeps SQL, enum-ish reasons and call frames", () => {
    for (const text of [
      "Failed query: select $1::uuid",
      "origin_not_allowed",
      "token budget exceeded",
      "key not found",
      "session expired",
      "    at run (file:///srv/apps/server/src/executor/run-executor.ts:10:5)\n    at node:internal/process/task_queues:105:5",
    ]) {
      expect(redactText(text)).toBe(text);
    }
  });
});

describe("redactedErrorMessage (CLI scripts)", () => {
  test("the message only, filtered and scrubbed", () => {
    const error = new Error(`connect ${SECRETS.db} failed for ${SECRETS.email}\nparams: SENTINELPARAM`);
    expect(redactedErrorMessage(error)).toBe(`connect ${REDACTED} failed for ${REDACTED}`);
    expect(redactedErrorMessage(`thrown ${SECRETS.key}`)).toBe(`thrown ${REDACTED}`);
  });
});

describe("redactEntry", () => {
  test("a key naming content or a secret is [Redacted] at any depth; the key stays", () => {
    expect(
      redactEntry({
        event: "x",
        url: "anything",
        nested: {
          headers: { authorization: "a" },
          apiKey: "k",
          "x-api-key": "k",
          accessToken: "t",
          Cookie: "c",
          list: [{ content: "c", prompt: "p", body: "b", email: "e", messages: [], password: "p" }],
        },
      }),
    ).toEqual({
      event: "x",
      url: REDACTED,
      nested: {
        headers: REDACTED,
        apiKey: REDACTED,
        "x-api-key": REDACTED,
        accessToken: REDACTED,
        Cookie: REDACTED,
        list: [{ content: REDACTED, prompt: REDACTED, body: REDACTED, email: REDACTED, messages: REDACTED, password: REDACTED }],
      },
    });
  });

  test("keys that only contain a content word are kept (frame types counted by remote.frames_dropped)", () => {
    const dropped = { TEXT_MESSAGE_CONTENT: 1, MESSAGES_SNAPSHOT: 2, CUSTOM: 3 };
    expect(redactEntry({ event: "remote.frames_dropped", dropped, remoteCode: "E1", toolCallIdHash: "abc" })).toEqual({
      event: "remote.frames_dropped",
      dropped,
      remoteCode: "E1",
      toolCallIdHash: "abc",
    });
  });

  test("a top-level message is filtered as an error message, not dropped; a nested one is", () => {
    expect(
      redactEntry({ event: "run.internal_error", message: `Failed query: select $1 ${SECRETS.key}\nparams: SENTINELPARAM`, nested: { message: "m" } }),
    ).toEqual({ event: "run.internal_error", message: `Failed query: select $1 ${REDACTED}`, nested: { message: REDACTED } });
    expect(redactEntry({ event: "x", message: { content: "c" } })).toEqual({ event: "x", message: REDACTED });
  });

  test("an Error keeps name, filtered message, frames and cause only; causes and depth are bounded", () => {
    let error: Error = new Error("root cause");
    for (let depth = 0; depth < 6; depth += 1) error = new Error(`level ${depth}`, { cause: error });
    Object.assign(error, { url: SECRETS.url, params: ["SENTINELPARAM"] });

    const { error: serialized } = redactEntry({ event: "http.internal_error", error }) as { error: Record<string, unknown> };

    expect(Object.keys(serialized).sort()).toEqual(["cause", "message", "name", "stack"]);
    let cause: unknown = serialized;
    for (let depth = 0; depth < 3; depth += 1) cause = (cause as { cause: unknown }).cause;
    expect((cause as { cause: unknown }).cause).toBe("[Truncated]");
    expect(JSON.stringify(serialized)).not.toContain("SENTINEL");
    expect(serialized.stack).toMatch(/^\s+at /);
  });

  test("an Error's name is scrubbed like its message", () => {
    const error = new Error("m");
    error.name = `Bearer SENTINELBEARER ${SECRETS.url} ${SECRETS.email}`;

    const { error: serialized } = redactEntry({ event: "http.internal_error", error }) as { error: Record<string, unknown> };

    expect(serialized.name).toBe(`Bearer ${REDACTED} ${REDACTED} ${REDACTED}`);
    expect(JSON.stringify(serialized)).not.toContain("SENTINEL");
  });

  test("a thrown value that is no Error, cycles, deep objects, class instances and undefined", () => {
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    const deep = { l1: { l2: { l3: { l4: { l5: { l6: { l7: "x" } } } } } } };
    expect(
      redactEntry({ event: "x", thrown: `oops ${SECRETS.email}`, cyclic, deep, map: new Map([["k", "v"]]), gone: undefined, n: 1n }),
    ).toEqual({
      event: "x",
      thrown: `oops ${REDACTED}`,
      cyclic: { a: 1, self: { a: 1, self: { a: 1, self: { a: 1, self: { a: 1, self: "[Truncated]" } } } } },
      deep: { l1: { l2: { l3: { l4: { l5: "[Truncated]" } } } } },
      map: "[Map]",
      n: "1",
    });
  });
});
