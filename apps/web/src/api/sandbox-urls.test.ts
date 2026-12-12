import { afterEach, expect, test, vi } from "vitest";
import { configureApiClient } from "./client";
import { openTerminal } from "./sandbox-owner";
import { postScreenAction, refreshScreen } from "./sandbox-screen";
import { startTeaching } from "./teach-task";

const origin = "https://app.example.test";
const screen = { mode: "control" as const, expiresAt: "2026-12-10T12:00:00.000Z", url: `${origin}/screen/capability/embed.html` };
const signal = new AbortController().signal;

afterEach(() => {
  configureApiClient({});
  vi.unstubAllEnvs();
});

test("production only accepts screen and terminal URLs from the app origin", async () => {
  vi.stubEnv("PROD", true);
  const response = vi.fn()
    .mockResolvedValueOnce(Response.json(screen))
    .mockResolvedValueOnce(Response.json({ ...screen, url: "https://app.example.test:444/screen/capability/embed.html" }))
    .mockResolvedValueOnce(Response.json({ url: "wss://app.example.test/screen/capability/terminal" }))
    .mockResolvedValueOnce(Response.json({ url: "wss://other.example.test/screen/capability/terminal" }));
  configureApiClient({ origin, fetch: response });
  await expect(postScreenAction("bot", "control")).resolves.toEqual(screen);
  await expect(postScreenAction("bot", "control")).rejects.toThrow("Invalid computer screen URL");
  await expect(openTerminal("bot", signal)).resolves.toHaveProperty("origin", "wss://app.example.test");
  await expect(openTerminal("bot", signal)).rejects.toThrow("Invalid terminal URL");
});

test("production validates capabilities before sending a renewal or teaching request", async () => {
  vi.stubEnv("PROD", true);
  const fetch = vi.fn(async () => Response.json(screen));
  configureApiClient({ origin, fetch });
  const foreign = { ...screen, url: "https://other.example.test/screen/capability/embed.html" };
  await expect(refreshScreen("bot", foreign)).rejects.toThrow("Invalid computer screen URL");
  await expect(startTeaching("bot", "Goal", foreign)).rejects.toThrow("Invalid computer screen URL");
  expect(fetch).not.toHaveBeenCalled();
});

test("development accepts the separate loopback relay", async () => {
  const loopback = { ...screen, url: "http://127.0.0.1:4301/screen/capability/embed.html" };
  configureApiClient({ origin: "http://localhost:5173", fetch: async () => Response.json(loopback) });
  await expect(postScreenAction("bot", "control")).resolves.toEqual(loopback);
});
