import { describe, expect, test, vi } from "vitest";
import { ShellNavigator } from "./shell-navigator";

const onNewChat = () => "/c/new";
const at = (pathname: string, search = "", key = pathname + search, state: unknown = null) => ({ pathname, search, key, state });

describe("ShellNavigator", () => {
  test("a new chat that gets its thread after the page unmounted does not navigate", () => {
    const navigate = vi.fn();
    const navigator = new ShellNavigator(at("/c/new", "?bot=bot-a"), navigate, onNewChat);
    // The chat unmounts before it can observe the Providers page.
    navigator.detach();
    navigator.writeThread("thread-1");
    expect(navigate).not.toHaveBeenCalled();
  });

  test("a new chat takes its thread URL in place, keeping the history state", () => {
    const navigate = vi.fn();
    const navigator = new ShellNavigator(at("/c/new", "?bot=bot-a", "k", { from: "sidebar" }), navigate, onNewChat);
    navigator.writeThread("thread-1");
    expect(navigate).toHaveBeenCalledWith("/c/thread-1", { replace: true, state: { from: "sidebar" } });
  });

  test("a computer deep link survives creation of the thread", () => {
    const navigate = vi.fn();
    new ShellNavigator(at("/c/new", "?bot=bot-a&panel=computer"), navigate, onNewChat).writeThread("thread-1");
    expect(navigate).toHaveBeenCalledWith("/c/thread-1?panel=computer", { replace: true, state: null });
  });

  test("the thread is not written once the observed location left the new chat", () => {
    for (const next of ["/settings/providers", "/c/other-thread", "/bots"]) {
      const navigate = vi.fn();
      const navigator = new ShellNavigator(at("/c/new"), navigate, onNewChat);
      navigator.observe(at(next));
      navigator.writeThread("thread-1");
      expect(navigate, next).not.toHaveBeenCalled();
    }
  });

  test("a thread that arrives while a route transition is pending does not navigate", () => {
    const navigate = vi.fn();
    // The address bar already shows Providers while the chat still renders its old location.
    const navigator = new ShellNavigator(at("/c/new"), navigate, () => "/settings/providers");
    navigator.writeThread("thread-1");
    expect(navigate).not.toHaveBeenCalled();
  });
});
