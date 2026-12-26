import { DEFAULT_FILE_FREE_SPACE_RESERVE_BYTES, fileTransferIdle } from "../../../packages/contracts/src/artifacts.ts";
import Docker from "dockerode";
import { finished } from "node:stream/promises";
import { once } from "node:events";
import { createHash } from "node:crypto";
import type { Duplex } from "node:stream";
import { verifyWebAccessFirewall, type EgressProbeTimeouts } from "./egress-probe.ts";
import { type DockerEngine, EngineUnavailableError } from "./engine.ts";
import { COMPUTER_UID, DESKTOP_UID, PROXY_UID, labelsMatch, runtimeProfile, type RuntimeProfile } from "./spec.ts";
import { CHECK_READ_ONLY_MOUNTS, readOnlyMountChecks } from "./read-only-volumes.ts";
import { WORKSPACE_PREVIEW_MAX_BYTES, OwnerFileListSchema } from "../../../packages/contracts/src/sandbox-owner.ts";
import { WorkspaceBackupError } from "./workspace-backups.ts";

// Runs in an isolated helper using the pinned computer image. Its only writable mounts are new
// snapshot volumes. Existing volumes must match the entire tree byte for byte before reuse.
const CHECK_VOLUMES = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const stat = (file) => fs.lstatSync(file, { throwIfNoEntry: false });
async function verifySnapshots() {
  const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const records = lines[Symbol.asyncIterator]();
  const checks = JSON.parse((await records.next()).value);
  for (const [index, entries] of checks.destinations.entries()) {
    for (const { name, file } of entries) {
      const existing = stat(path.join("/destination-" + index, name));
      if (existing && !(file ? existing.isFile() : existing.isDirectory())) throw Error("Invalid read-only mount destination");
    }
  }
  const volumes = checks.populate.map((populate, index) => {
    const root = "/snapshot-" + index;
    const expected = new Map();
    if (populate && fs.readdirSync(root).length) throw Error("New snapshot volume is not empty");
    return { root, expected, populate };
  });
  for await (const record of { [Symbol.asyncIterator]: () => records }) {
    const [index, name, encoded] = JSON.parse(record);
    const { root, expected, populate } = volumes[index];
    expected.set(name, "file");
    const parts = name.split("/");
    parts.pop();
    let parent = root;
    let relative = "";
    for (const part of parts) {
      relative += part;
      parent = path.join(parent, part);
      if (!expected.has(relative)) {
        if (populate && !stat(parent)) fs.mkdirSync(parent, { mode: 0o755 });
        if (!stat(parent)?.isDirectory()) throw Error("Invalid snapshot directory");
        expected.set(relative, "directory");
      }
      relative += "/";
    }
    const file = path.join(root, name);
    const bytes = Buffer.from(encoded, "base64");
    if (populate) fs.writeFileSync(file, bytes, { flag: "wx", mode: 0o444 });
    const found = stat(file);
    if (!found?.isFile() || found.nlink !== 1 || (found.mode & 0o7777) !== 0o444 ||
        found.size !== bytes.length || !fs.readFileSync(file).equals(bytes)) {
      throw Error("Unexpected snapshot volume entry");
    }
  }
  for (const { root, expected } of volumes) {
    function verify(dir, prefix) {
      for (const leaf of fs.readdirSync(dir)) {
        const file = path.join(dir, leaf);
        const name = prefix + leaf;
        const found = fs.lstatSync(file);
        const wanted = expected.get(name);
        expected.delete(name);
        if (wanted === "directory" && found.isDirectory()) verify(file, name + "/");
        else if (wanted !== "file" || !found.isFile()) {
          throw Error("Unexpected snapshot volume entry");
        }
      }
    }
    verify(root, "");
    if (expected.size) throw Error("Incomplete snapshot volume");
  }
}
verifySnapshots().catch(() => { process.stdin.destroy(); process.exitCode = 1; });
`;

/** A Docker API error's HTTP status (dockerode sets statusCode), or undefined for a transport failure. */
const statusOf = (error: unknown): number | undefined => (error as { statusCode?: unknown } | null)?.statusCode as number | undefined;

/** Not found is null; a transport failure (no socket, daemon down) is EngineUnavailableError; anything else is rethrown. */
async function orNull<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    if (statusOf(error) === 404) return null;
    if (statusOf(error) === undefined) throw new EngineUnavailableError();
    throw error;
  }
}

async function engineCall<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (statusOf(error) === undefined) throw new EngineUnavailableError();
    throw error;
  }
}

function sameOptions(options: string[] | undefined, expected: readonly string[]): boolean {
  return options?.length === expected.length && options.every((option, index) => option === expected[index]);
}

/** Defense in depth for the specs created by the computer and proxy services. */
function checkManagedContainer(options: Docker.ContainerCreateOptions, runtime: RuntimeProfile, memberRuntime?: RuntimeProfile): void {
  const host = options.HostConfig;
  // A bot computer follows the configured runtime, or the member runtime for a private member computer.
  // The egress proxy always runs on runc.
  const expected = options.User !== COMPUTER_UID ? runtimeProfile("runc")
    : memberRuntime && memberRuntime.runtime === host?.Runtime ? memberRuntime : runtime;
  if (!host || (options.User !== COMPUTER_UID && options.User !== PROXY_UID) ||
    host.Runtime !== expected.runtime ||
    host.Privileged !== false || host.ReadonlyRootfs !== true || !host.CapDrop?.includes("ALL") || host.CapAdd?.length ||
    !sameOptions(host.SecurityOpt, expected.securityOpt) ||
    host.Binds?.length || host.VolumesFrom?.length || host.Devices?.length || host.DeviceRequests?.length ||
    host.Mounts?.some((mount) => mount.Type !== "volume" || !/^[a-z0-9][a-z0-9_.-]+$/i.test(mount.Source ?? "") || mount.VolumeOptions?.DriverConfig) ||
    !host.NetworkMode?.startsWith("ownbot-") || host.IpcMode !== "private" ||
    host.PidMode === "host" || host.UsernsMode === "host" ||
    host.PublishAllPorts !== false || Object.keys(host.PortBindings ?? {}).length) {
    throw new EngineUnavailableError();
  }
}

/** Docker frames non-TTY output with an eight-byte header. Forward stdout without buffering a frame. */
async function* dockerOutput(stream: Duplex) {
  let header = Buffer.alloc(0);
  let remaining = 0;
  let stdout = false;
  for await (const value of stream) {
    let chunk = value as Buffer;
    while (chunk.length > 0) {
      if (remaining === 0) {
        const length = Math.min(8 - header.length, chunk.length);
        header = Buffer.concat([header, chunk.subarray(0, length)]);
        chunk = chunk.subarray(length);
        if (header.length < 8) break;
        stdout = header[0] === 1;
        remaining = header.readUInt32BE(4);
        header = Buffer.alloc(0);
      }
      const length = Math.min(remaining, chunk.length);
      if (stdout && length) yield chunk.subarray(0, length);
      remaining -= length;
      chunk = chunk.subarray(length);
    }
  }
  if (header.length || remaining) throw new Error("Incomplete Docker workspace stream");
}

type WorkspaceTransfer = Parameters<NonNullable<DockerEngine["workspaceArchive"]>>[3];

async function workspaceHelper(docker: Docker, image: string, volume: string, signal: AbortSignal,
  entrypoint: string[], args: string[], transfer: WorkspaceTransfer, reading = false, reserveBytes = DEFAULT_FILE_FREE_SPACE_RESERVE_BYTES) {
  const exporting = "export" in transfer;
  const base = volume.replace(/-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/, "");
  const name = `ownbot-archive-${createHash("sha256").update(base).digest("hex").slice(0, 32)}`;
  const labels = { "ownbot.workspace-archive": base };
  const previous = docker.getContainer(name);
  const found = await orNull(() => previous.inspect({ abortSignal: signal }));
  if (found) {
    if (!labelsMatch(found.Config.Labels, labels)) throw new EngineUnavailableError();
    await previous.remove({ force: true, abortSignal: signal });
  }
  const container = await docker.createContainer({
    name, Labels: labels, Image: image, User: COMPUTER_UID, Entrypoint: entrypoint,
    Cmd: args, Env: [`FILE_FREE_SPACE_RESERVE_BYTES=${reserveBytes}`], OpenStdin: !exporting, StdinOnce: !exporting,
    AttachStdout: exporting, AttachStdin: !exporting, NetworkDisabled: true, abortSignal: signal,
    HostConfig: {
      NetworkMode: "none", ReadonlyRootfs: true, CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges:true"],
      Mounts: [{ Type: "volume", Source: volume, Target: "/workspace", ReadOnly: exporting }],
      Memory: 256 * 1024 ** 2, MemorySwap: 256 * 1024 ** 2, PidsLimit: 16, LogConfig: { Type: "none", Config: {} },
    },
  });
  const idle = fileTransferIdle(signal);
  signal = idle.signal;
  try {
    const stream = await container.attach({ stream: true, stdout: exporting, stdin: !exporting, hijack: true, abortSignal: signal }) as Duplex;
    const abort = () => stream.destroy(new Error("Workspace transfer expired"));
    signal.addEventListener("abort", abort, { once: true });
    stream.on("error", () => stream.destroy());
    try {
      signal.throwIfAborted();
      await container.start({ abortSignal: signal });
      const wait = async () => {
        const { StatusCode: code } = await container.wait({ abortSignal: signal });
        if (reading && code === 2) throw new WorkspaceBackupError("not_found");
        if (reading && code === 3) throw new WorkspaceBackupError("too_large");
        if (!exporting && code === 4) throw new WorkspaceBackupError("insufficient_space");
        if (code !== 0) throw new WorkspaceBackupError("backup_failed");
      };
      if (exporting) {
        await transfer.export((async function* () {
          for await (const chunk of dockerOutput(stream)) { idle.progress(); yield chunk; }
          await wait();
        })());
      } else {
        stream.resume();
        for await (const bytes of transfer.restore) {
          signal.throwIfAborted();
          idle.progress();
          if (!stream.write(bytes)) await once(stream, "drain", { signal });
        }
        stream.end();
        await wait();
      }
    } finally {
      signal.removeEventListener("abort", abort);
      stream.destroy();
    }
  } finally {
    idle.close();
    await orNull(() => container.remove({ force: true, abortSignal: AbortSignal.timeout(5_000) }));
  }
}

export async function verifyComputerRuntime(docker: Pick<Docker, "info">, { runtime, mustBeRegistered }: RuntimeProfile): Promise<void> {
  if (!mustBeRegistered) return;
  let info: { Runtimes?: Record<string, unknown> } | undefined;
  try {
    info = await docker.info();
  } catch {
    throw new Error(`SUPERVISOR_RUNTIME=${runtime} requires Docker runtime verification, but docker info failed`);
  }
  if (!Object.hasOwn(info?.Runtimes ?? {}, runtime)) {
    throw new Error(`SUPERVISOR_RUNTIME=${runtime} requires the Docker daemon to register the ${runtime} runtime`);
  }
}

/**
 * The DockerEngine over the local Docker socket. Only the supervisor holds the socket.
 * Images are never pulled or built here, and removing a container keeps its volumes.
 */
export function createDockerEngine(
  docker: Docker = new Docker(), egressProbeTimeouts?: Readonly<EgressProbeTimeouts>, reserveBytes?: number,
  runtime: RuntimeProfile = runtimeProfile(), beforeProxyRemove?: (container: Docker.Container) => Promise<void>,
  memberRuntime?: RuntimeProfile,
): DockerEngine {
  return {
    hasRunsc: async () => Object.hasOwn((await docker.info()).Runtimes ?? {}, "runsc"),
    ping: () => engineCall(async () => void (await docker.ping())),
    imageExists: async (reference) => (await orNull(() => docker.getImage(reference).inspect())) !== null,
    async inspectVolume(name) {
      const found = await orNull(() => docker.getVolume(name).inspect());
      return found ? { labels: found.Labels ?? {} } : null;
    },
    createVolume: (name, labels) => engineCall(async () => void (await docker.createVolume({ Name: name, Driver: "local", Labels: labels }))),
    listVolumes: (labels) => engineCall(async () => ((await docker.listVolumes({
      filters: JSON.stringify({ label: Object.entries(labels).map(([key, value]) => `${key}=${value}`) }),
    })).Volumes ?? []).map(({ Name }) => Name)),
    removeVolume: async (name) => void (await orNull(() => docker.getVolume(name).remove())),
    workspaceArchive(image, volume, signal, transfer) {
      return workspaceHelper(docker, image, volume, signal,
        ["/usr/bin/python3", "-I", "/opt/ownbot/apps/agent-computer/src/workspace-archive.py"],
        ["export" in transfer ? "export" : "restore"], transfer, false, reserveBytes);
    },
    async readWorkspace(image, volume, operation, signal) {
      const parts: Uint8Array[] = [];
      const limit = operation.action === "list" ? 64 * 1024 : WORKSPACE_PREVIEW_MAX_BYTES;
      await workspaceHelper(docker, image, volume, signal,
        ["/usr/local/bin/node", "--disable-warning=ExperimentalWarning", "/opt/ownbot/apps/agent-computer/src/workspace-read.ts"],
        [operation.action, operation.path], {
          async export(stream) {
            let length = 0;
            for await (const part of stream) {
              length += part.length;
              if (length > limit) throw new WorkspaceBackupError("too_large");
              parts.push(part);
            }
          },
        }, true);
      const bytes = Buffer.concat(parts);
      return operation.action === "preview" ? bytes : OwnerFileListSchema.parse(JSON.parse(bytes.toString("utf8")));
    },
    async verifyReadOnlyVolumes({ image, helper, labels, volumes, destinations }) {
      const old = docker.getContainer(helper);
      const found = await orNull(() => old.inspect());
      if (found) {
        if (!labelsMatch(found.Config.Labels, labels)) throw new Error("Read-only volume helper name is in use.");
        await old.remove({ force: true });
      }
      const mount = (Source: string, Target: string, ReadOnly: boolean) =>
        ({ Type: "volume" as const, Source, Target, ReadOnly, VolumeOptions: { NoCopy: true } });
      const mounts = volumes.map(({ name, populate }, index) => mount(name, `/snapshot-${index}`, !populate));
      mounts.push(...destinations.map(({ volume }, index) => mount(volume, `/destination-${index}`, true)));
      const signal = AbortSignal.timeout(20_000);
      const container = await docker.createContainer({
        name: helper, Image: image, Labels: labels, User: "0:0", Entrypoint: ["/usr/local/bin/node"], Cmd: ["-e", CHECK_VOLUMES],
        OpenStdin: true, StdinOnce: true, AttachStdin: true, NetworkDisabled: true, abortSignal: signal,
        HostConfig: {
          NetworkMode: "none", ReadonlyRootfs: true, Mounts: mounts, CapDrop: ["ALL"],
          CapAdd: destinations.length ? ["DAC_OVERRIDE"] : [], SecurityOpt: ["no-new-privileges:true"],
          Memory: 256 * 1024 ** 2, MemorySwap: 256 * 1024 ** 2, PidsLimit: 32,
          LogConfig: { Type: "none" },
        },
      } as Docker.ContainerCreateOptions);
      try {
        const stream = await container.attach({ stream: true, stdin: true, hijack: true, abortSignal: signal }) as Duplex;
        try {
          stream.on("error", () => stream.destroy());
          stream.resume();
          await container.start({ abortSignal: signal });
          const send = async (record: unknown) => {
            signal.throwIfAborted();
            if (!stream.write(`${JSON.stringify(record)}\n`)) await once(stream, "drain", { signal });
          };
          await send({ populate: volumes.map(({ populate }) => populate), destinations: destinations.map(({ entries }) => entries) });
          for (const [index, volume] of volumes.entries()) {
            for (const [name, data] of Object.entries(volume.files)) {
              await send([index, name, Buffer.from(data).toString("base64")]);
            }
          }
          stream.end();
          if ((await container.wait({ abortSignal: signal })).StatusCode !== 0) throw new Error("Read-only volume verification failed.");
        } finally {
          stream.destroy();
        }
      } finally {
        await orNull(() => container.remove({ force: true, abortSignal: AbortSignal.timeout(5_000) }));
      }
    },
    async verifyReadOnlyMounts(name, mounts) {
      const abortSignal = AbortSignal.timeout(5_000);
      const check = await docker.getContainer(name).exec({
        Cmd: ["/usr/local/bin/node", "-e", CHECK_READ_ONLY_MOUNTS, readOnlyMountChecks(mounts)],
        User: "1000:1000", Privileged: false, AttachStdout: true, abortSignal,
      });
      const stream = await check.start({ hijack: true, stdin: false, abortSignal });
      const done = finished(stream, { signal: abortSignal, writable: false });
      stream.resume();
      try {
        await done;
        if ((await check.inspect({ abortSignal })).ExitCode !== 0) throw new Error("Read-only mount verification failed.");
      } finally {
        stream.destroy();
      }
    },
    async inspectNetwork(name) {
      const found = await orNull(() => docker.getNetwork(name).inspect());
      return found ? { labels: found.Labels ?? {}, internal: found.Internal === true, bridgeName: found.Options?.["com.docker.network.bridge.name"] ?? null } : null;
    },
    createNetwork: (name, labels, options) =>
      engineCall(async () =>
        void (await docker.createNetwork({
          Name: name,
          Driver: "bridge",
          Internal: options.internal,
          EnableIPv6: false,
          Labels: labels,
          Options: {
            "com.docker.network.bridge.name": options.bridgeName,
            // Routed bridges are masqueraded; internal ones have no route out.
            "com.docker.network.bridge.enable_ip_masquerade": options.internal ? "false" : "true",
          },
        })),
      ),
    verifyWebAccessFirewall: (network, bridgeName, image, computerRuntime) =>
      verifyWebAccessFirewall(docker, network, bridgeName, image, egressProbeTimeouts, computerRuntime ?? runtime.runtime),
    removeNetwork: async (name) => void (await orNull(() => docker.getNetwork(name).remove())),
    connectNetwork: (network, container) => engineCall(async () => void (await docker.getNetwork(network).connect({ Container: container }))),
    async inspectContainer(name) {
      const found = await orNull(() => docker.getContainer(name).inspect());
      if (!found) return null;
      const networks = Object.fromEntries(
        Object.entries(found.NetworkSettings?.Networks ?? {}).flatMap(([network, settings]) => (settings.IPAddress ? [[network, settings.IPAddress]] : [])),
      );
      const instance = createHash("sha256").update(`${found.Id}:${found.State?.StartedAt}`).digest("hex");
      return { instance, labels: found.Config?.Labels ?? {}, running: found.State?.Running === true, ip: Object.values(networks)[0] ?? null, networks };
    },
    createContainer: (spec) => engineCall(async () => {
      const options = { name: spec.name, ...spec.body } as Docker.ContainerCreateOptions;
      checkManagedContainer(options, runtime, memberRuntime);
      await docker.createContainer(options);
    }),
    startContainer: (name, stdin) =>
      engineCall(async () => {
        const container = docker.getContainer(name);
        if (stdin === undefined) return void (await container.start());
        // Attached before the start, so nothing the process reads first is missed; closed after one write.
        const stream = await container.attach({ stream: true, stdin: true, hijack: true });
        await container.start();
        await new Promise<void>((resolve) => stream.end(stdin, () => resolve()));
      }),
    startDesktop: (name, key, closeKey) => engineCall(async () => {
      const exec = await docker.getContainer(name).exec({
        Cmd: ["/usr/local/bin/ownbot-desktop"], WorkingDir: "/var/lib/ownbot-desktop/home",
        User: DESKTOP_UID, Privileged: false, AttachStdin: true, AttachStdout: false, AttachStderr: false,
      });
      const stream = await exec.start({ hijack: true, stdin: true });
      stream.on("error", () => stream.destroy());
      stream.end(`${key}\n${closeKey}\n`);
    }),
    async closeBrowser(name, generation, key, signal) {
      const exec = await docker.getContainer(name).exec({
        Cmd: ["/usr/local/bin/node", "--disable-warning=ExperimentalWarning", "/opt/ownbot/apps/agent-computer/src/close-desktop.ts", String(generation)],
        User: DESKTOP_UID, Privileged: false, AttachStdin: true, AttachStdout: true, AttachStderr: false,
        abortSignal: signal,
      });
      const stream = await exec.start({ hijack: true, stdin: true, abortSignal: signal });
      try {
        const done = finished(stream, { signal, writable: false });
        stream.resume();
        stream.end(`${key}\n`);
        await done;
        return (await exec.inspect({ abortSignal: signal })).ExitCode === 0;
      } finally {
        stream.destroy();
      }
    },
    async removeContainer(name) {
      const container = docker.getContainer(name);
      if (beforeProxyRemove && /^ownbot-.*-p-/.test(name)) await beforeProxyRemove(container);
      await orNull(() => container.remove({ force: true, v: false }));
    },
    listContainers: (labels) =>
      engineCall(async () =>
        (await docker.listContainers({ all: true, filters: { label: Object.entries(labels).map(([key, value]) => `${key}=${value}`) } })).map((entry) => ({
          name: (entry.Names[0] ?? "").replace(/^\//, ""),
          labels: entry.Labels ?? {},
          state: entry.State,
        })),
      ),
  };
}
