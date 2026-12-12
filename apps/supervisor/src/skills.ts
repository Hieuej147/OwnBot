import { CLAUDE_SKILLS_PATH, CLAUDE_SKILL_PLUGIN_NAME, type NativeSkillSnapshot } from "../../../packages/contracts/src/skills.ts";
import { skillsDigest, verifySkillPackage } from "../../../packages/contracts/src/skills.node.ts";
import { PROVIDER_SKILLS_MODE, ProviderIdSchema } from "../../../packages/contracts/src/providers.ts";
import { PROVIDER_HOME, providerVolumeNames, type inspectProviderRelease } from "./provider-lock.ts";
import type { DockerEngine, ReadOnlyVolumeCheck } from "./engine.ts";
import { ensureReadOnlyVolumes, readOnlyMount, type ReadOnlyVolumePlan } from "./read-only-volumes.ts";
import { ownerLabels, resourceNames, type SupervisorConfig } from "./spec.ts";

export class SkillSnapshotError extends Error {
  constructor() {
    super("The read-only skill snapshot could not be verified or mounted.");
    this.name = "SkillSnapshotError";
  }
}

/** The snapshot of a computer that carries no skills: native skill modes still need one so their skill paths stay masked. */
export function emptySkillSnapshot(provider: string): NativeSkillSnapshot | undefined {
  const parsed = ProviderIdSchema.safeParse(provider);
  if (!parsed.success || PROVIDER_SKILLS_MODE[parsed.data] === "instructions") return undefined;
  return { digest: skillsDigest([]), skills: [] };
}

export function planSkillMounts(config: SupervisorConfig, ownerKey: string, botId: string, provider: string | undefined, snapshot?: NativeSkillSnapshot) {
  const parsed = ProviderIdSchema.safeParse(provider);
  const mode = parsed.success ? PROVIDER_SKILLS_MODE[parsed.data] : "instructions";
  if (mode === "instructions") {
    if (snapshot !== undefined) throw new SkillSnapshotError();
    return undefined;
  }
  if (!snapshot || skillsDigest(snapshot.skills) !== snapshot.digest) throw new SkillSnapshotError();
  const slugs = new Set<string>();
  for (const skill of snapshot.skills) {
    if (slugs.has(skill.slug) || !verifySkillPackage(skill)) throw new SkillSnapshotError();
    slugs.add(skill.slug);
  }
  if (mode === "plugin" && !snapshot.skills.length) return undefined;
  const prefix = `ownbot-${config.deployment}-skills-${ownerKey}-${botId.toLowerCase()}-`;
  const name = `${prefix}${mode}-${snapshot.digest}`;
  const files: ReadOnlyVolumeCheck["files"] = {};
  for (const skill of snapshot.skills) {
    const root = `skills/${skill.slug}/`;
    files[`${root}SKILL.md`] = skill.content;
    for (const [path, bytes] of Object.entries(skill.files ?? {})) files[root + path] = Buffer.from(bytes, "base64");
  }
  if (mode === "plugin") files[".claude-plugin/plugin.json"] = JSON.stringify({ name: CLAUDE_SKILL_PLUGIN_NAME });
  const volumes = [{ name, files }];
  const mounts = [readOnlyMount(name, mode === "plugin" ? CLAUDE_SKILLS_PATH : "/workspace/.agents")];
  if (mode === "workspace") {
    const mask = prefix + "empty";
    volumes.push({ name: mask, files: {} });
    mounts.push(readOnlyMount(mask, `${PROVIDER_HOME}/.agents`), readOnlyMount(mask, `${PROVIDER_HOME}/skills`));
  }
  return { mounts, volumes };
}

export async function ensureSkillVolumes(engine: DockerEngine, config: SupervisorConfig, ownerKey: string, botId: string, release: NonNullable<ReturnType<typeof inspectProviderRelease>>, plan: ReadOnlyVolumePlan, names = resourceNames(config, botId)) {
  const labels = ownerLabels(config, ownerKey, botId, "skills");
  try {
    await ensureReadOnlyVolumes(engine, config.image, `${names.container}-skills`, labels, plan,
      providerVolumeNames(config.deployment, release).home, names.volume);
  } catch {
    throw new SkillSnapshotError();
  }
}
