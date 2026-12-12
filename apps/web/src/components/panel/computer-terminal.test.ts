import { spawn } from "node:child_process";
import { once } from "node:events";
import { expect, test, vi } from "vitest";
import { createElement } from "react";
import { button, click, mount, mountComponent, settled } from "../bots/connectors/test-dom";
import ComputerTerminal from "./computer-terminal";
import { ComputerOverlay, type ComputerOverlayProps } from "./computer-overlay";

const mock = vi.hoisted(() => ({
  openTerminal: vi.fn(),
  captureScreenshot: vi.fn(),
  saveFile: vi.fn(),
  dispose: vi.fn(),
  fit: vi.fn(),
  write: vi.fn(),
}));
vi.mock("./teach-task-panel", () => ({ TeachTaskPanel: () => null }));
vi.mock("./computer-files", () => ({ ComputerFiles: () => null }));
vi.mock("../../lib/save-file", () => ({ saveFile: mock.saveFile }));
vi.mock("../../lib/panel/computer-owner", () => ({ openTerminal: mock.openTerminal, captureScreenshot: mock.captureScreenshot }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit = mock.fit; } }));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 90;
    rows = 34;
    dispose = mock.dispose;
    write = mock.write;
    loadAddon() {}
    open() {}
    focus() {}
    onData() {}
    onBinary() {}
    onResize() {}
  },
}));

const overlayProps: ComputerOverlayProps = {
  botId: "bot", botName: "Bot", expanded: true, status: "running", generation: 1, statusMessage: "",
  session: { url: "https://screen.example.test/screen/control/embed.html", mode: "control", expiresAt: new Date().toISOString() },
  screen: null, error: null, busy: false, lifecyclePending: false, takeoverId: undefined,
  answer() {}, async takeControl() { return undefined; }, async releaseControl() { return undefined; },
  retry() {}, onStop() {}, onClose() {},
};
const renderOverlay = (changes: Partial<ComputerOverlayProps> = {}) => createElement(ComputerOverlay, { ...overlayProps, ...changes });

function allowDialog() {
  const dialog = window.HTMLDialogElement.prototype;
  Object.defineProperties(dialog, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false; } },
  });
  return () => {
    Reflect.deleteProperty(dialog, "showModal");
    Reflect.deleteProperty(dialog, "close");
  };
}

test("the terminal sends its fitted size, renders bytes and closes on unmount", async () => {
  const url = new URL("wss://screen.example.test/screen/capability/terminal");
  mock.openTerminal.mockResolvedValue(url);
  const send = vi.fn();
  const close = vi.fn();
  const disconnect = vi.fn();
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect = disconnect; });
  let socket: {
    onopen?: () => void;
    onmessage?: (message: { data: ArrayBuffer }) => void;
  } | undefined;
  vi.stubGlobal("WebSocket", class {
    static OPEN = 1;
    readyState = 1;
    onopen = undefined;
    onmessage = undefined;
    send = send;
    close = close;
    constructor(address: URL, protocol: string) {
      expect([address, protocol]).toEqual([url, "binary"]);
      socket = this;
    }
  });
  const mounted = await mountComponent(ComputerTerminal, { botId: "bot" });
  try {
    expect(socket).toBeDefined();
    await settled(() => socket?.onopen?.());
    expect(mock.fit).toHaveBeenCalled();
    expect(new Uint8Array(send.mock.calls[0]![0])).toEqual(Uint8Array.of(1, 0, 90, 0, 34));
    const bytes = Uint8Array.of(0xc3, 0xa9);
    socket?.onmessage?.({ data: bytes.buffer });
    expect(mock.write).toHaveBeenCalledWith(bytes);
  } finally {
    mounted.unmount();
    vi.unstubAllGlobals();
  }
  expect(close).toHaveBeenCalledOnce();
  expect(disconnect).toHaveBeenCalledOnce();
  expect(mock.dispose).toHaveBeenCalledOnce();
});

test("parity keeps a running terminal across tabs and disconnects on close or loss of access", async () => {
  mock.openTerminal.mockClear().mockResolvedValue(new URL("wss://screen.example.test/screen/capability/terminal"));
  mock.write.mockClear();
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const close = vi.fn();
  const sockets: Array<{ onmessage?: (event: { data: ArrayBuffer }) => void }> = [];
  vi.stubGlobal("WebSocket", class {
    static OPEN = 1;
    readyState = 1;
    onmessage = undefined;
    send() {}
    close = close;
    constructor() { sockets.push(this); }
  });
  const restoreDialog = allowDialog();
  const mounted = await mount(renderOverlay());
  const child = spawn("/bin/cat");
  try {
    await click(button(mounted.container, "Terminal"));
    expect(sockets).toHaveLength(1);
    child.stdout.on("data", (data: Buffer) => {
      sockets[0]?.onmessage?.({ data: Uint8Array.from(data).buffer });
    });
    close.mockImplementationOnce(() => child.stdin.end());
    await click(button(mounted.container, "Screen"));
    expect(close).not.toHaveBeenCalled();
    const bytes = Uint8Array.of(12, 34);
    const echoed = once(child.stdout, "data", { signal: AbortSignal.timeout(5_000) });
    child.stdin.write(bytes);
    await echoed;
    expect(mock.write).toHaveBeenCalledWith(bytes);
    await click(button(mounted.container, "Terminal"));
    expect(mock.openTerminal).toHaveBeenCalledTimes(1);
    const exited = once(child, "exit", { signal: AbortSignal.timeout(5_000) });
    await mounted.rerender(renderOverlay({ expanded: false }));
    expect(close).toHaveBeenCalledTimes(1);
    expect(await exited).toEqual([0, null]);
    await mounted.rerender(renderOverlay());
    await click(button(mounted.container, "Terminal"));
    expect(sockets).toHaveLength(2);
    await click(button(mounted.container, "Close terminal"));
    expect(close).toHaveBeenCalledTimes(2);
    await click(button(mounted.container, "Open terminal"));
    expect(sockets).toHaveLength(3);
    await mounted.rerender(renderOverlay({ generation: 2 }));
    expect(close).toHaveBeenCalledTimes(3);
    expect(sockets).toHaveLength(3);
    await click(button(mounted.container, "Open terminal"));
    expect(sockets).toHaveLength(4);
    await mounted.rerender(renderOverlay({ generation: 2, status: "load_error", session: null }));
    expect(close).toHaveBeenCalledTimes(4);
  } finally {
    child.kill();
    mounted.unmount();
    restoreDialog();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

test("parity saves a fresh screenshot and aborts an unfinished save when the overlay closes", async () => {
  const restoreDialog = allowDialog();
  const blob = new Blob([Uint8Array.of(255, 216, 255, 217)], { type: "image/jpeg" });
  const frame = { blob, filename: "screen-2026-12-10-13-00-00.jpg" };
  let finishCapture!: (value: typeof frame) => void;
  const late = new Promise<typeof frame>((resolve) => { finishCapture = resolve; });
  mock.captureScreenshot.mockResolvedValueOnce(frame).mockReturnValueOnce(late);
  const mounted = await mount(renderOverlay());
  try {
    await click(button(mounted.container, "Save screenshot"));
    expect(mock.captureScreenshot).toHaveBeenCalledExactlyOnceWith("bot", overlayProps.session, expect.any(AbortSignal));
    expect(mock.saveFile).toHaveBeenCalledExactlyOnceWith(blob, frame.filename);
    await click(button(mounted.container, "Save screenshot"));
    const signal = mock.captureScreenshot.mock.calls[1]![2] as AbortSignal;
    await mounted.rerender(renderOverlay({ expanded: false }));
    expect(signal.aborted).toBe(true);
    await settled(() => finishCapture(frame));
    expect(mock.saveFile).toHaveBeenCalledTimes(1);
  } finally {
    mounted.unmount();
    restoreDialog();
  }
});
