import { expect, test } from "vitest";
import { sessionLabel } from "./session-label.ts";

const browser = (name: string | null) => ({ kind: "browser" as const, name });

test("a browser session names the browser and system instead of the raw user agent", () => {
  expect(sessionLabel(browser("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36")))
    .toBe("Chrome on Linux");
  expect(sessionLabel(browser("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0")))
    .toBe("Edge on Windows");
  expect(sessionLabel(browser("Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:140.0) Gecko/20100101 Firefox/140.0")))
    .toBe("Firefox on macOS");
  expect(sessionLabel(browser("Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1")))
    .toBe("Safari on iPhone");
  expect(sessionLabel(browser("Mozilla/5.0 (Linux; Android 9; Redmi Note 5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.7204.179 Mobile Safari/537.36")))
    .toBe("Chrome on Android");
});

test("an unknown or missing user agent stays readable", () => {
  expect(sessionLabel(browser("curl/8.9.1"))).toBe("curl/8.9.1");
  expect(sessionLabel(browser(null))).toBe("Browser session");
  expect(sessionLabel(browser("x".repeat(120)))).toBe("Browser session");
});

test("a device key keeps the name its owner gave it", () => {
  expect(sessionLabel({ kind: "device", name: "Test phone" })).toBe("Test phone");
  expect(sessionLabel({ kind: "device", name: null })).toBe("Device");
});
