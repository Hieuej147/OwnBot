import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { alerts, button, click, mount, settled, type Mounted } from "../connectors/test-dom.ts";
import SandboxSection, { normalizeHost } from "./sandbox-section.tsx";

const botId = "33333333-3333-4333-8333-333333333333";
const CEILING = new Set(["api.example.com", "xn--bcher-kva.example"]);
let mounted: Mounted | undefined;
let webAccess: boolean;
const patches: unknown[] = [];
let stored: { enabled: boolean; hosts: string[]; revision: number };
const puts: unknown[] = [];

const view = () => ({
  available: true,
  webAccess,
  enabled: stored.enabled,
  hosts: stored.hosts,
  revision: stored.revision,
  effectiveHosts: stored.enabled ? stored.hosts.filter((host) => CEILING.has(host)) : [],
  blockedByOperator: stored.hosts.filter((host) => !CEILING.has(host)),
  updatedAt: null,
});
const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  expect(String(input)).toBe(`/api/bots/${botId}/sandbox/egress`);
  if (init?.method === "PATCH") {
    const body = JSON.parse(String(init.body)) as { webAccess: boolean };
    patches.push(body);
    webAccess = body.webAccess;
  }
  if (init?.method === "PUT") {
    const body = JSON.parse(String(init.body)) as { enabled: boolean; hosts: string[] };
    puts.push(body);
    stored = { ...body, revision: stored.revision + 1 };
  }
  return { ok: true, status: 200, json: async () => ({ egress: view() }) } as Response;
});

beforeEach(() => {
  stored = { enabled: true, hosts: ["api.example.com", "evil.example.net"], revision: 4 };
  puts.length = 0;
  patches.length = 0;
  webAccess = true;
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
  fetchMock.mockClear();
  vi.unstubAllGlobals();
});

/** Types into the host field and submits it, as a person adding a host does. */
async function addHost(container: HTMLElement, value: string) {
  const input = container.querySelector<HTMLInputElement>('form[aria-label="Add host"] input')!;
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!;
  await settled(() => {
    setter.call(input, value);
    input.dispatchEvent(new input.ownerDocument.defaultView!.Event("input", { bubbles: true }));
  });
  await settled(() => input.form!.dispatchEvent(new input.ownerDocument.defaultView!.Event("submit", { bubbles: true, cancelable: true })));
}

describe("Bot settings → Sandbox → Network", () => {
  test("shows the owner's hosts, what is reachable now and what the operator blocks", async () => {
    mounted = await mount(createElement(SandboxSection, { botId }));
    const text = mounted.container.textContent ?? "";
    expect(text).toContain("Allowed list in restricted mode (revision 4)");
    expect(mounted.container.querySelector('[aria-label="Effective network"]')?.textContent).toContain("api.example.com");
    expect(text).toContain("Blocked by the operator: evil.example.net");
    expect(mounted.container.querySelector<HTMLInputElement>('input[type="checkbox"]:not([role="switch"])')?.checked).toBe(true);
    expect(button(mounted.container, "Save").disabled).toBe(true);
  });

  test("adding an exact host (international names in their ASCII form), removing one, then Save sends exactly that list", async () => {
    mounted = await mount(createElement(SandboxSection, { botId }));
    await addHost(mounted.container, "  Bücher.Example ");
    await click(button(mounted.container, "Remove evil.example.net"));
    expect(button(mounted.container, "Save").disabled).toBe(false);
    await click(button(mounted.container, "Save"));
    expect(puts).toEqual([{ enabled: true, hosts: ["api.example.com", "xn--bcher-kva.example"] }]);
    expect(mounted.container.textContent).toContain("Allowed list in restricted mode (revision 5)");
    expect(button(mounted.container, "Save").disabled).toBe(true);
  });

  test("wildcards, IPs, ports, URLs and duplicates are refused before anything is sent", async () => {
    mounted = await mount(createElement(SandboxSection, { botId }));
    for (const value of ["*.example.com", "10.0.0.1", "api.example.com:443", "https://api.example.com/", "localhost", "api.example.com"]) {
      await addHost(mounted.container, value);
      expect(alerts(mounted.container).length, value).toBe(1);
    }
    expect(button(mounted.container, "Save").disabled).toBe(true);
    expect(puts).toEqual([]);
  });

  test("turning access off is saved, and nothing is reachable then", async () => {
    mounted = await mount(createElement(SandboxSection, { botId }));
    await click(mounted.container.querySelector<HTMLInputElement>('input[type="checkbox"]:not([role="switch"])')!);
    await click(button(mounted.container, "Save"));
    expect(puts).toEqual([{ enabled: false, hosts: ["api.example.com", "evil.example.net"] }]);
    expect(mounted.container.textContent).toContain("The allowed list is off.");
  });

  test("Web access is on by default and saves separately from the allowed list", async () => {
    mounted = await mount(createElement(SandboxSection, { botId }));
    const control = mounted.container.querySelector<HTMLInputElement>('[role="switch"]')!;
    expect(control.checked).toBe(true);
    expect(mounted.container.textContent).toContain("LAN, private addresses, and the Docker host are always blocked.");
    await click(control);
    expect(control.checked).toBe(false);
    expect(patches).toEqual([{ webAccess: false }]);
    expect(puts).toEqual([]);
  });

  test("normalizeHost keeps only exact host names", () => {
    expect(normalizeHost(" API.Example.com ")).toBe("api.example.com");
    expect(normalizeHost("bücher.example")).toBe("xn--bcher-kva.example");
    for (const value of ["*.example.com", "1.2.3.4", "example.com:80", "http://example.com", "a b.example.com", ""]) expect(normalizeHost(value), value).toBeNull();
  });
});
