#!/usr/bin/env bash
# Run on the Docker host with an active Web access computer and a reachable LAN TCP service.
set -euo pipefail

if (($# != 3)); then
  printf 'Usage: %s <computer-container> <LAN IPv4 address> <LAN TCP port>\n' "$0" >&2
  exit 2
fi

container=$1
network=$(docker inspect --format '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}}{{end}}' "$container")
bridge=$(docker network inspect --format '{{index .Options "com.docker.network.bridge.name"}}' "$network")
[[ "$bridge" == ownbot-cr* ]] || { printf '%s\n' 'Expected a running Web access computer.' >&2; exit 2; }
gateway=$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.Gateway}}{{end}}' "$container")

docker exec -e NODE_USE_ENV_PROXY=0 "$container" node -e '
const { get } = require("node:https");
const { connect, isIPv4 } = require("node:net");
const [lan, portText, gateway] = process.argv.slice(1);
const port = Number(portText);
if (!isIPv4(lan) || !isIPv4(gateway) || !Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("Expected a LAN IPv4 address, TCP port, and Docker gateway");
}

function expectDrop(label, host, port) {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port, family: 4, timeout: 3000 });
    socket.once("connect", () => { socket.destroy(); reject(new Error(label + " accepted a connection")); });
    socket.once("error", (error) => reject(new Error(label + " returned " + error.code + " instead of timing out")));
    socket.once("timeout", () => { socket.destroy(); console.log("PASS " + label + " dropped"); resolve(); });
  });
}

const publicRequest = new Promise((resolve, reject) => {
  const request = get("https://example.com/", { family: 4, agent: false, timeout: 10000 }, (response) => {
    response.resume();
    if (response.statusCode >= 200 && response.statusCode < 400) {
      console.log("PASS public HTTPS");
      resolve();
    } else {
      reject(new Error("Public HTTPS returned " + response.statusCode));
    }
  });
  request.once("error", reject);
  request.once("timeout", () => request.destroy(new Error("Public HTTPS timed out")));
});

Promise.allSettled([
  publicRequest,
  expectDrop("cloud metadata", "169.254.169.254", 80),
  expectDrop("LAN", lan, port),
  expectDrop("Docker host gateway", gateway, 1),
]).then((results) => {
  for (const result of results) {
    if (result.status === "rejected") {
      console.error("FAIL " + result.reason.message);
      process.exitCode = 1;
    }
  }
});
' -- "$2" "$3" "$gateway"
