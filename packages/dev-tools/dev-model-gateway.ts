// Runs the model gateway for development when MODEL_GATEWAY_ENABLED=true, and does nothing otherwise.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadHostEnv } from "./host-env.ts";
import { DEV_GATEWAY_CONTAINER, devGatewayAccountsDir, devGatewayDockerArgs, ownerHomeVolumes } from "./model-gateway-docker.ts";

loadHostEnv();
if (process.env.MODEL_GATEWAY_ENABLED !== "true") {
  console.log("The model gateway is off. Set MODEL_GATEWAY_ENABLED=true to run it.");
  process.exit(0);
}
const repo = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
const socketPath = process.env.MODEL_GATEWAY_SOCKET!;
mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });
const accountsDir = devGatewayAccountsDir(repo);
mkdirSync(accountsDir, { recursive: true, mode: 0o700 });
const volumes = ownerHomeVolumes(process.env.SANDBOX_DEPLOYMENT ?? "dev");
// Mount only homes that exist, so the gateway never creates an empty owner home.
const homes = Object.fromEntries(Object.entries(volumes).filter(([, volume]) =>
  spawnSync("docker", ["volume", "inspect", volume], { stdio: "ignore" }).status === 0));
spawnSync("docker", ["rm", "--force", DEV_GATEWAY_CONTAINER], { stdio: "ignore" });
const child = spawn("docker", devGatewayDockerArgs({ repo, socketPath, uid: process.getuid!(), gid: process.getgid!(), homes, accountsDir }), { stdio: "inherit" });
const stop = () => { spawnSync("docker", ["stop", "--time", "5", DEV_GATEWAY_CONTAINER], { stdio: "ignore" }); };
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
child.once("exit", (code) => { process.exitCode = code ?? 1; });
