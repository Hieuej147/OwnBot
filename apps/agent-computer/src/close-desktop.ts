import { request } from "node:http";
import { DESKTOP_SOCKET } from "../../../packages/contracts/src/sandbox-desktop.node.ts";
import { hardenProcess, loadGuard } from "./guard.ts";
import { readBootstrapKey } from "./bootstrap-key.ts";

async function closeDesktop(): Promise<boolean> {
  const generation = process.argv[2];
  if (process.getuid?.() !== 1001 || process.getgid?.() !== 1001 ||
      !generation || !/^[1-9][0-9]*$/.test(generation) || generation !== process.env.OWNBOT_GENERATION) return false;
  hardenProcess(loadGuard());
  const key = await readBootstrapKey();
  if (!key) return false;
  return new Promise((resolve) => {
    const call = request({
      socketPath: DESKTOP_SOCKET, path: `/close/${generation}`, method: "POST",
      headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(7_000),
    }, (response) => {
      response.resume();
      response.on("end", () => resolve(response.statusCode === 204));
      response.on("error", () => resolve(false));
    });
    call.on("error", () => resolve(false));
    call.end();
  });
}

void closeDesktop().then((closed) => { process.exitCode = closed ? 0 : 1; }, () => { process.exitCode = 1; });
