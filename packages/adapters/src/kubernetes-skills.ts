import type { V1ConfigMap, V1Pod } from "@kubernetes/client-node";
import {
  CLAUDE_SKILL_PLUGIN_NAME, CLAUDE_SKILLS_PATH, NativeSkillSnapshotSchema, PROVIDER_SKILLS_MODE, ProviderIdSchema,
  SandboxUnavailableError, skillsDigest, verifySkillPackage, type ProvisionRequest,
} from "@ownbot/adapter-kit";

const CHUNK_BYTES = 384 * 1024;
const MAP_BYTES = 768 * 1024;
const materialize = `
import base64, json
from pathlib import Path

for piece in sorted(Path("/snapshot").glob("part-*")):
    with piece.open() as source:
        for row in source:
            name, data = json.loads(row)
            parts = name.split("/")
            if any(part in ("", ".", "..") for part in parts):
                raise ValueError("Invalid snapshot path")
            target = Path("/skills").joinpath(*parts)
            target.parent.mkdir(parents=True, exist_ok=True)
            with target.open("ab") as output:
                output.write(base64.b64decode(data, validate=True))
`;

export function skillSnapshot(request: ProvisionRequest) {
  const id = ProviderIdSchema.safeParse(request.agentProvider);
  const mode = id.success ? PROVIDER_SKILLS_MODE[id.data] : "instructions";
  const invalid = () => new SandboxUnavailableError("skills_snapshot_invalid");
  if (mode === "instructions") {
    if (request.skills !== undefined) throw invalid();
    return;
  }
  const parsed = NativeSkillSnapshotSchema.safeParse(request.skills);
  if (!parsed.success || skillsDigest(parsed.data.skills) !== parsed.data.digest) throw invalid();
  const { skills, digest } = parsed.data;
  const slugs = new Set<string>();
  for (const skill of skills) {
    if (slugs.has(skill.slug) || !verifySkillPackage(skill)) throw invalid();
    slugs.add(skill.slug);
  }
  if (mode === "plugin" && skills.length === 0) return;

  const pieces: string[] = [];
  let part = "";
  let size = 0;
  const addFile = (name: string, bytes: Buffer) => {
    for (let offset = 0; offset < Math.max(1, bytes.length); offset += CHUNK_BYTES) {
      const row = JSON.stringify([name, bytes.subarray(offset, offset + CHUNK_BYTES).toString("base64")]) + "\n";
      const length = Buffer.byteLength(row);
      if (size + length > MAP_BYTES) {
        pieces.push(part);
        part = "";
        size = 0;
      }
      part += row;
      size += length;
    }
  };
  for (const skill of skills) {
    const root = `skills/${skill.slug}/`;
    addFile(root + "SKILL.md", Buffer.from(skill.content));
    for (const [path, bytes] of Object.entries(skill.files ?? {})) addFile(root + path, Buffer.from(bytes, "base64"));
  }
  if (mode === "plugin") addFile(".claude-plugin/plugin.json", Buffer.from(JSON.stringify({ name: CLAUDE_SKILL_PLUGIN_NAME })));
  if (part) pieces.push(part);
  return { mode, digest, pieces };
}

export function mountSkillSnapshot(pod: V1Pod, snapshot: NonNullable<ReturnType<typeof skillSnapshot>>, prefix: string): V1ConfigMap[] {
  const spec = pod.spec!;
  const computer = spec.containers[0]!;
  const maps = snapshot.pieces.map((part, i): V1ConfigMap => {
    const key = `part-${String(i).padStart(5, "0")}`;
    return { apiVersion: "v1", kind: "ConfigMap", immutable: true,
      metadata: { name: `${prefix}-${key}`, namespace: pod.metadata!.namespace }, data: { [key]: part } };
  });
  spec.volumes!.push({ name: "skills", emptyDir: {} });
  computer.volumeMounts!.push({ name: "skills", readOnly: true,
    mountPath: snapshot.mode === "plugin" ? CLAUDE_SKILLS_PATH : "/workspace/.agents" });
  if (snapshot.mode === "workspace") {
    spec.volumes!.push({ name: "skill-mask", emptyDir: {} });
    for (const suffix of [".agents", "skills"]) {
      computer.volumeMounts!.push({ name: "skill-mask", mountPath: "/opt/ownbot/provider-home/" + suffix, readOnly: true });
    }
  }
  if (maps.length) {
    spec.volumes!.push({ name: "skill-source", projected: { sources: maps.map(({ metadata }) => ({ configMap: { name: metadata!.name } })) } });
    (spec.initContainers ??= []).push({
      name: "skill-snapshot", image: computer.image, securityContext: computer.securityContext,
      resources: { limits: { cpu: "500m", memory: "64Mi" } },
      command: ["/usr/bin/python3", "-I", "-c", materialize],
      volumeMounts: [
        { name: "skill-source", mountPath: "/snapshot", readOnly: true },
        { name: "skills", mountPath: "/skills" },
      ],
    });
  }
  return maps;
}
