import type { ComputerRuntime, ContainerSpec } from "./spec.ts";
import type { FileEntry, WorkspaceOperation } from "../../../packages/contracts/src/sandbox.ts";

export type WorkspaceRead = Extract<WorkspaceOperation, { action: "list" | "preview" }>;
export type WorkspaceReadResult = { entries: FileEntry[]; truncated: boolean } | Uint8Array;

export interface NetworkOptions {
  /** Internal: no gateway, no route out (the allowlist computer side). Otherwise a masqueraded bridge. */
  internal: boolean;
  /** The Linux bridge interface name the host firewall matches. */
  bridgeName: string;
}

export interface ReadOnlyVolumeCheck {
  name: string;
  files: Record<string, string | Uint8Array>;
  populate: boolean;
}

interface ReadOnlyVolumeVerification {
  image: string;
  helper: string;
  labels: Record<string, string>;
  volumes: ReadOnlyVolumeCheck[];
  destinations: Array<{ volume: string; entries: Array<{ name: string; file: boolean }> }>;
}

/**
 * The few Docker Engine operations the supervisor uses, by name. The real one talks to the Docker
 * socket (docker-engine.ts); tests use an in-memory engine. Nothing here pulls or builds images.
 */
export interface DockerEngine {
  ping(): Promise<void>;
  imageExists(reference: string): Promise<boolean>;
  inspectVolume(name: string): Promise<{ labels: Record<string, string> } | null>;
  createVolume(name: string, labels: Record<string, string>): Promise<void>;
  listVolumes(labels: Record<string, string>): Promise<string[]>;
  removeVolume(name: string): Promise<void>;
  /** Only the workspace volume is mounted into the networkless archive helper. */
  workspaceArchive?(image: string, volume: string, signal: AbortSignal, transfer:
    { export(bytes: AsyncIterable<Uint8Array>): Promise<void> } | { restore: AsyncIterable<Uint8Array> }): Promise<void>;
  readWorkspace?(image: string, volume: string, operation: WorkspaceRead, signal: AbortSignal): Promise<WorkspaceReadResult>;
  /** A short-lived, offline helper verifies both the files and the nested mount destinations. */
  verifyReadOnlyVolumes(spec: ReadOnlyVolumeVerification): Promise<void>;
  /** Check the mounted paths in the live container before handing out its endpoint. */
  verifyReadOnlyMounts(name: string, mounts: readonly { Target: string; VolumeOptions: { Subpath?: string }; directory?: true }[]): Promise<void>;
  inspectNetwork(name: string): Promise<{ labels: Record<string, string>; internal: boolean; bridgeName: string | null } | null>;
  /** A bridge without IPv6 for both internal and routed networks. */
  createNetwork(name: string, labels: Record<string, string>, options: NetworkOptions): Promise<void>;
  /** Runs the host firewall canary from a routed bot bridge. */
  verifyWebAccessFirewall(network: string, bridgeName: string, image: string, runtime?: ComputerRuntime): Promise<boolean>;
  hasRunsc?(): Promise<boolean>;
  removeNetwork(name: string): Promise<void>;
  /** Attaches a created container to one more network (before it starts). */
  connectNetwork(network: string, container: string): Promise<void>;
  /** ip: its first address; networks: its address on each network, by network name. */
  inspectContainer(name: string): Promise<{ instance: string; labels: Record<string, string>; running: boolean; ip: string | null; networks: Record<string, string> } | null>;
  createContainer(spec: ContainerSpec): Promise<void>;
  /**
   * Starts it; with `stdin`, writes it once on the container's stdin (attached before the start) and
   * closes it: how the computer gets its token without it ever being in an environment.
   */
  startContainer(name: string, stdin?: string): Promise<void>;
  /** Starts the fixed desktop entry point as the image's desktop user, with a bootstrap key on stdin. */
  startDesktop(name: string, key: string, closeKey: string): Promise<void>;
  /** Requests a clean browser exit using a fixed desktop command; bounded by signal. */
  closeBrowser(name: string, generation: number, key: string, signal: AbortSignal): Promise<boolean>;
  /** Kills and removes (its processes and connections go with it); volumes are kept. Gone already is fine. */
  removeContainer(name: string): Promise<void>;
  /** Containers carrying every label of `labels`. */
  listContainers(labels: Record<string, string>): Promise<Array<{ name: string; labels: Record<string, string>; state: string }>>;
}

/** Docker or the image is not usable: the caller answers "unavailable", never falls back. */
export class EngineUnavailableError extends Error {
  constructor() {
    super("docker is unavailable");
    this.name = "EngineUnavailableError";
  }
}
