import { startWorker } from "../../../apps/worker/src/index.ts";
import { framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import { scriptedRuntimeFrom, type ScriptedStep } from "./scripted-turns.ts";

const endpoint = process.argv[2]!;
const runtime = scriptedRuntimeFrom({ model: "emulator" }, async (body, signal) => {
  const reply = await fetch(endpoint, { method: "POST", body: JSON.stringify(body), signal });
  const { response, pause }: ScriptedStep & { pause?: "before" | "afterText" } = await reply.json();
  if (pause) {
    response[pause] = async (signal) => {
      const released = await fetch(endpoint, { signal });
      await released.text();
    };
  }
  return { response, close() {} };
});
await startWorker(framesOf(runtime));
