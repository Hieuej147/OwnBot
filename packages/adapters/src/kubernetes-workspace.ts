import type { V1PersistentVolumeClaim, V1Pod } from "@kubernetes/client-node";
import { z } from "zod";
import { SandboxUnavailableError, WorkspaceRevisionsSchema } from "@ownbot/adapter-kit";
import { COMPONENT, DEPLOYMENT, SCOPE } from "./kubernetes-resources.ts";
import type { KubernetesSandboxOptions } from "./kubernetes-settings.ts";

export const WORKSPACE_STATE = "ownbot.io/workspace-state";
const stateSchema = z.object({
  selected: z.string().uuid().optional(),
  revisions: WorkspaceRevisionsSchema,
  fence: z.number().int().nonnegative().safe(),
  generation: z.number().int().nonnegative().safe(),
  heldUntil: z.number().int().nonnegative().safe().optional(),
}).strict();
export type WorkspaceState = z.infer<typeof stateSchema>;

export function workspaceState(claim: V1PersistentVolumeClaim | undefined): WorkspaceState {
  const stored = claim?.metadata?.annotations?.[WORKSPACE_STATE];
  try {
    if (stored) return stateSchema.parse(JSON.parse(stored));
    return { revisions: [], fence: 0, generation: 0 };
  } catch {
    throw new SandboxUnavailableError("backup_failed");
  }
}

export function workspaceHelper(options: KubernetesSandboxOptions, scope: string, name: string, workspace: string,
  input: { readOnly: boolean; source?: string; nodeName?: string }): V1Pod {
  const source = input.source;
  return {
    apiVersion: "v1", kind: "Pod",
    metadata: { name, namespace: options.namespace, labels: { [DEPLOYMENT]: options.deployment, [SCOPE]: scope, [COMPONENT]: "ownbot-workspace-helper" } },
    spec: {
      automountServiceAccountToken: false, enableServiceLinks: false, restartPolicy: "Never", activeDeadlineSeconds: 180,
      terminationGracePeriodSeconds: 1, dnsPolicy: "None", dnsConfig: { nameservers: ["127.0.0.1"] },
      ...(input.nodeName ? { affinity: { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: {
        nodeSelectorTerms: [{ matchFields: [{ key: "metadata.name", operator: "In", values: [input.nodeName] }] }],
      } } } } : {}),
      securityContext: { fsGroup: 1000, fsGroupChangePolicy: "OnRootMismatch" },
      volumes: [
        { name: "workspace", persistentVolumeClaim: { claimName: workspace, readOnly: input.readOnly } },
        ...(source ? [{ name: "source", persistentVolumeClaim: { claimName: source, readOnly: true } }] : []),
      ],
      containers: [{
        name: "workspace", image: options.computerImage, command: ["/usr/bin/sleep", "infinity"],
        securityContext: {
          runAsUser: 1000, runAsGroup: 1000, runAsNonRoot: true, readOnlyRootFilesystem: true, privileged: false,
          allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] }, seccompProfile: { type: "RuntimeDefault" },
        },
        resources: { limits: { cpu: "1", memory: "256Mi" } },
        volumeMounts: [
          { name: "workspace", mountPath: "/workspace", readOnly: input.readOnly },
          ...(source ? [{ name: "source", mountPath: "/source", readOnly: true }] : []),
        ],
      }],
    },
  };
}

const archive = "/usr/bin/python3 -I /opt/ownbot/apps/agent-computer/src/workspace-archive.py";
export const copyWorkspaceCommand = ["/bin/bash", "-o", "pipefail", "-ec", `${archive} export /source | ${archive} restore`];
