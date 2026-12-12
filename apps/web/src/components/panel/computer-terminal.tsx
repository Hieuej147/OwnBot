import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { TERMINAL_MAX_INPUT_BYTES } from "@ownbot/contracts";
import { useEffect, useRef, useState } from "react";
import { openTerminal } from "../../lib/panel/computer-owner";
import { Button } from "../ui/button";

export default function ComputerTerminal({ botId, visible = true }: { botId: string; visible?: boolean }) {
  const container = useRef<HTMLDivElement>(null);
  const showing = useRef(visible);
  const fitAndFocus = useRef<(() => void) | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<"connecting" | "connected" | "closed" | "failed">("connecting");

  useEffect(() => {
    showing.current = visible;
    if (visible) fitAndFocus.current?.();
  }, [visible]);

  useEffect(() => {
    const element = container.current!;
    const terminal = new Terminal({ cursorBlink: true, fontSize: 13, scrollback: 2_000 });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(element);
    const observer = new ResizeObserver(() => { if (showing.current) fit.fit(); });
    observer.observe(element);
    const abort = new AbortController();
    let socket: WebSocket | undefined;
    const encoder = new TextEncoder();
    const sendInput = (bytes: Uint8Array) => {
      if (!socket || socket.readyState !== WebSocket.OPEN) return;
      for (let start = 0; start < bytes.length; start += TERMINAL_MAX_INPUT_BYTES) {
        const chunk = bytes.subarray(start, start + TERMINAL_MAX_INPUT_BYTES);
        const message = new Uint8Array(chunk.length + 1);
        message.set(chunk, 1);
        socket.send(message);
      }
    };
    const resize = ({ cols, rows }: { cols: number; rows: number }) => {
      if (socket?.readyState !== WebSocket.OPEN) return;
      const message = new DataView(new ArrayBuffer(5));
      message.setUint8(0, 1);
      message.setUint16(1, Math.min(cols, 1000));
      message.setUint16(3, Math.min(rows, 1000));
      socket.send(message.buffer);
    };
    fitAndFocus.current = () => {
      fit.fit();
      resize(terminal);
      if (socket?.readyState === WebSocket.OPEN) terminal.focus();
    };
    terminal.onData((data) => sendInput(encoder.encode(data)));
    terminal.onBinary((data) => sendInput(Uint8Array.from(data, (char) => char.charCodeAt(0))));
    terminal.onResize(resize);
    void openTerminal(botId, abort.signal).then((url) => {
      if (abort.signal.aborted) return;
      socket = new WebSocket(url, "binary");
      socket.binaryType = "arraybuffer";
      socket.onopen = () => {
        setStatus("connected");
        if (showing.current) fitAndFocus.current?.();
      };
      socket.onmessage = ({ data }) => terminal.write(new Uint8Array(data as ArrayBuffer));
      socket.onerror = () => setStatus("failed");
      socket.onclose = () => setStatus((previous) => previous === "failed" ? "failed" : "closed");
    }).catch(() => {
      if (!abort.signal.aborted) setStatus("failed");
    });
    return () => {
      abort.abort();
      fitAndFocus.current = null;
      observer.disconnect();
      if (socket) {
        socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
        socket.close();
      }
      terminal.dispose();
    };
  }, [botId, attempt]);

  return <>
    {status === "connecting" && <p role="status" className="text-sm text-muted-foreground">Opening terminal…</p>}
    {(status === "closed" || status === "failed") && <div className="flex items-center gap-2 text-sm">
      <span role="status">{status === "failed" ? "Could not connect to the terminal." : "Terminal disconnected."}</span>
      <Button size="sm" variant="outline" onClick={() => {
        setStatus("connecting");
        setAttempt(attempt + 1);
      }}>Reconnect</Button>
    </div>}
    <div ref={container} aria-label="Bot terminal" className="min-h-48 flex-1 overflow-hidden rounded-md bg-black p-2" />
  </>;
}
