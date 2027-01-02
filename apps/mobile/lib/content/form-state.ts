import {
  A2uiActionRequestSchema, a2uiActionBindings, a2uiModelWithLocalEdits, editA2uiLocalModel, retainA2uiFormEdits, retainA2uiLocalEdits,
  type A2uiActionRequest, type A2uiActionValue, type A2uiComposition, type A2uiLocalAction, type A2uiLocalEdits, type A2uiRenderNode,
} from "@ownbot/contracts";

type Model = { root: A2uiRenderNode; revision: number; preview: boolean };

export function createSurfaceForm() {
  let model: Model | undefined;
  let localEdits: A2uiLocalEdits = new Map();
  let edits = new Map<string, A2uiActionValue>();
  let sent = new Set<string>();
  const attempts = new Map<string, { key: string; complete: boolean }>();
  let pending = false;

  return {
    reconcile(next: Model, input?: A2uiComposition, checks?: Map<string, A2uiActionValue>) {
      if (model === next) return edits;
      if (model) {
        const changed = next.revision !== model.revision;
        const unsent = changed ? new Map([...edits].filter(([path]) => !sent.has(path))) : edits;
        edits = retainA2uiFormEdits(model.root, next.root, unsent);
        if (changed) {
          localEdits = input ? retainA2uiLocalEdits(input, localEdits, sent, model.root, next.root) : new Map();
          sent = new Set();
          attempts.clear();
        }
      }
      if (checks?.size) edits = new Map([...checks, ...edits]);
      model = next;
      return edits;
    },
    edit(path: string, value: A2uiActionValue) {
      sent.delete(path);
      edits = new Map(edits).set(path, value);
      if (localEdits.has(path)) localEdits = new Map([...localEdits].filter(([key]) => key !== path));
      return edits;
    },
    localData: (input: A2uiComposition, revision: number) => model?.revision === revision && localEdits.size
      ? a2uiModelWithLocalEdits(input.data, edits, localEdits) : undefined,
    invokeLocal(input: A2uiComposition, version: Model, componentId: string, action: A2uiLocalAction) {
      if (pending || version !== model || version.preview) return false;
      const data = a2uiModelWithLocalEdits(input.data, edits, localEdits);
      const next = editA2uiLocalModel(data, localEdits, componentId, action);
      if (next === localEdits) return false;
      localEdits = next;
      return true;
    },
    isPending: () => pending,
    async submit(input: A2uiComposition, version: Model, componentId: string, actionId: string,
      newKey: () => string, send: (request: A2uiActionRequest) => Promise<void>, onPending: () => void, shownValues = edits) {
      if (pending || version !== model || version.preview) return;
      const fields = a2uiActionBindings(input, componentId, actionId).filter(({ path }) => shownValues.has(path));
      const values = Object.fromEntries(fields.map(({ key, path }) => [key, shownValues.get(path)]));
      const body = { componentId, actionId, revision: version.revision, values };
      const payload = JSON.stringify(body);
      const attempt = attempts.get(payload) ?? { key: newKey(), complete: false };
      if (attempt.complete) return;
      const result = A2uiActionRequestSchema.safeParse({ ...body, idempotencyKey: attempt.key });
      if (!result.success) throw new Error("Check the form values and try again.");
      attempts.set(payload, attempt);
      pending = true;
      onPending();
      try {
        await send(result.data);
        attempt.complete = true;
        if (model === version || model?.revision === version.revision) {
          for (const { path } of fields) sent.add(path);
        }
      } finally {
        pending = false;
        onPending();
      }
    },
  };
}

export type SurfaceForm = ReturnType<typeof createSurfaceForm>;
