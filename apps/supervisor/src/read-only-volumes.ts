import type { DockerEngine, ReadOnlyVolumeCheck } from "./engine.ts";
import { PROVIDER_HOME } from "./provider-lock.ts";
import { labelsMatch } from "./spec.ts";

export type ReadOnlyMount = {
  Type: "volume";
  Source: string;
  Target: string;
  ReadOnly: true;
  VolumeOptions: { NoCopy: true; Subpath?: string };
};

export interface ReadOnlyVolumePlan {
  mounts: ReadOnlyMount[];
  volumes: Array<Omit<ReadOnlyVolumeCheck, "populate">>;
}

// Check the resolved mountpoint and type in the container itself. Docker's create options alone
// cannot detect a destination redirected through an old symlink or an unsupported file subpath.
export const CHECK_READ_ONLY_MOUNTS = String.raw`
const fs = require("node:fs");
const mounts = new Map(fs.readFileSync("/proc/self/mountinfo", "utf8").trim().split("\n").map((line) => {
  const fields = line.split(" ");
  return [fields[4], fields[5].split(",").includes("ro")];
}));
for (const [target, file] of JSON.parse(process.argv[1])) {
  const stat = fs.lstatSync(target);
  if (mounts.get(target) !== true || !(file ? stat.isFile() : stat.isDirectory())) process.exit(1);
}
`;

export function readOnlyMountChecks(mounts: readonly { Target: string; VolumeOptions: { Subpath?: string }; directory?: true }[]): string {
  return JSON.stringify(mounts.map(({ Target, VolumeOptions, directory }) => [Target, !directory && VolumeOptions.Subpath !== undefined]));
}

export function readOnlyMount(Source: string, Target: string, subpath?: string): ReadOnlyMount {
  return { Type: "volume", Source, Target, ReadOnly: true, VolumeOptions: { NoCopy: true, ...(subpath ? { Subpath: subpath } : {}) } };
}

export async function ensureReadOnlyVolumes(engine: DockerEngine, image: string, helper: string, labels: Record<string, string>, plan: ReadOnlyVolumePlan, home: string, workspace?: string) {
  const volumes: ReadOnlyVolumeCheck[] = [];
  try {
    for (const volume of plan.volumes) {
      const existing = await engine.inspectVolume(volume.name);
      if (existing && !labelsMatch(existing.labels, labels)) throw new Error("Read-only volume name is in use.");
      if (!existing) await engine.createVolume(volume.name, labels);
      volumes.push({ ...volume, populate: !existing });
    }
    const destinations = [[PROVIDER_HOME, home], ["/workspace", workspace]].flatMap(([root, volume]) => {
      if (!volume) return [];
      const prefix = root + "/";
      const entries = plan.mounts.filter(({ Target }) => Target.startsWith(prefix)).map(({ Target, VolumeOptions }) => {
        const name = Target.slice(prefix.length);
        // A writable ancestor could move a nested mount away from its configured path.
        if (name.includes("/")) throw new Error("Read-only mount must be directly under its writable volume.");
        return { name, file: VolumeOptions.Subpath !== undefined };
      });
      return entries.length ? [{ volume, entries }] : [];
    });
    await engine.verifyReadOnlyVolumes({ image, helper, labels, volumes, destinations });
  } catch (error) {
    await Promise.allSettled(volumes.map(({ name }) => engine.removeVolume(name)));
    throw error;
  }
}
