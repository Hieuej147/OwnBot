import { BlockList, isIP, SocketAddress } from "node:net";
import { networkInterfaces } from "node:os";
import {
  fileTransferIdle, USER_COMPUTER_FORWARD_PATH, USER_COMPUTER_MAX_MESSAGE_BYTES,
  UserComputerForwardRequestSchema, UserComputerFrameSchema,
} from "@ownbot/contracts";
import { signUserComputerRequest, userComputerLines, USER_COMPUTER_SIGNATURE_HEADER } from "../../../../packages/contracts/src/user-computer.node.ts";
import type { ForwardComputer } from "../services/user-computers.ts";

const privateAddresses = new BlockList();
privateAddresses.addSubnet("127.0.0.0", 8);
privateAddresses.addSubnet("10.0.0.0", 8);
privateAddresses.addSubnet("172.16.0.0", 12);
privateAddresses.addSubnet("192.168.0.0", 16);
privateAddresses.addSubnet("100.64.0.0", 10);
privateAddresses.addAddress("::1", "ipv6");
privateAddresses.addSubnet("fc00::", 7, "ipv6");

export function isPrivateComputerAddress(address: string | undefined) {
  if (!address) return false;
  const family = isIP(address);
  if (family === 4) return privateAddresses.check(address);
  if (family !== 6) return false;
  const canonical = new SocketAddress({ address, family: "ipv6" }).address;
  if (canonical.startsWith("::ffff:")) return privateAddresses.check(canonical.slice(7));
  return privateAddresses.check(canonical, "ipv6");
}

function privateOrigin(value: string) {
  const url = URL.parse(value);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password ||
      url.href !== url.origin + "/" || !isPrivateComputerAddress(url.hostname.replace(/^\[|\]$/g, ""))) return;
  return url.origin;
}

function bridgeOrigin(subnet: string, port: string) {
  const [network, prefix, extra] = subnet.split("/");
  if (!network || isIP(network) !== 4 || !prefix || !/^\d+$/.test(prefix) || Number(prefix) > 32 || extra !== undefined) {
    throw new Error("OWNBOT_DESKTOP_FORWARD_SUBNET must be an IPv4 CIDR");
  }
  const range = new BlockList();
  range.addSubnet(network, Number(prefix));
  const addresses = Object.values(networkInterfaces()).flat().filter((entry) =>
    entry?.family === "IPv4" && !entry.internal && range.check(entry.address));
  if (addresses.length !== 1 || !addresses[0]) {
    throw new Error("The API must have one address on OWNBOT_DESKTOP_FORWARD_SUBNET");
  }
  return `http://${addresses[0].address}:${port}`;
}

export function readComputerForwarding(source: NodeJS.ProcessEnv) {
  const subnet = source.OWNBOT_DESKTOP_FORWARD_SUBNET;
  const key = source.USER_DEVICE_FORWARD_SECRET ?? (subnet ? source.OWNBOT_SECRETS_KEY : undefined);
  const configured = source.USER_DEVICE_FORWARD_ORIGIN?.trim() ||
    (subnet ? bridgeOrigin(subnet, source.PORT ?? "3000") : undefined);
  if (!configured && !key) return;
  const origin = configured && privateOrigin(configured);
  if (!origin) throw new Error("USER_DEVICE_FORWARD_ORIGIN must be an HTTP(S) origin with a private or loopback IP address");
  if (!key || key.length < 32) throw new Error("USER_DEVICE_FORWARD_SECRET must have at least 32 characters");
  return { origin, key };
}

export interface ComputerForwarding {
  key: string;
  send?: typeof fetch;
}

export function createComputerForwarder({ key, send = fetch }: ComputerForwarding): ForwardComputer {
  return async function* (origin, envelope, signal, input) {
    const address = privateOrigin(origin);
    if (!address) {
      yield { type: "error", code: "offline" };
      return;
    }
    if (signal.aborted) return;
    const header = JSON.stringify(UserComputerForwardRequestSchema.parse(envelope));
    if (Buffer.byteLength(header) > USER_COMPUTER_MAX_MESSAGE_BYTES) {
      yield { type: "error", code: "invalid_data" };
      return;
    }
    const stop = new AbortController();
    const idle = fileTransferIdle(AbortSignal.any([signal, stop.signal]), envelope.request && envelope.request.type !== "ping" ? 120_000 : 20_000);
    const encoder = new TextEncoder();
    async function* outgoing(source: NonNullable<typeof input>) {
      yield encoder.encode(header + "\n");
      for await (const frame of source(idle.signal)) {
        idle.progress();
        yield encoder.encode(JSON.stringify(frame) + "\n");
      }
    }
    let terminal = false;
    try {
      const streaming = input && outgoing(input);
      const body = streaming ? new ReadableStream<Uint8Array>({
        async pull(controller) {
          const next = await streaming.next();
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        },
        async cancel() {
          await streaming.return(undefined);
        },
      }) : header;
      const options = {
        method: "POST", body, signal: idle.signal, redirect: "error",
        ...(streaming && { duplex: "half" }),
        headers: {
          "content-type": streaming ? "application/x-ndjson" : "application/json",
          [USER_COMPUTER_SIGNATURE_HEADER]: signUserComputerRequest(key, USER_COMPUTER_FORWARD_PATH, header),
        },
      } satisfies RequestInit & { duplex?: "half" };
      const response = await send(new URL(USER_COMPUTER_FORWARD_PATH, address), options);
      if (!response.ok || !response.body || response.headers.get("content-type") !== "application/x-ndjson") {
        await response.body?.cancel();
        if (response.status !== 404) throw new Error("Desktop forwarding failed");
        yield { type: "error", code: "offline" };
        return;
      }
      for await (const line of userComputerLines(response.body, USER_COMPUTER_MAX_MESSAGE_BYTES, idle.signal)) {
        idle.progress();
        const frame = UserComputerFrameSchema.parse(JSON.parse(line));
        // Each API emits its own heartbeat while waiting for the next frame.
        if (frame.type === "working") continue;
        terminal = !["command.waiting", "command.started", "stdout", "stderr", "data", "screen.image.chunk"].includes(frame.type) &&
          (frame.type !== "screen.session" || frame.state === "ended");
        yield frame;
      }
    } catch {
      // A broken hop can leave the result unknown. The selected command is sent only once.
    } finally {
      stop.abort();
      idle.close();
    }
    if (!terminal && !signal.aborted) yield { type: "error", code: "timeout" };
  };
}
