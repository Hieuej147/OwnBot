#!/usr/bin/env bash
set -euo pipefail
export PATH="$HOME/.local/bin:$PATH"
umask 077

name=ownbot-s5
state="${OWNBOT_K3D_STATE_DIR:-${TMPDIR:-/tmp}/ownbot-s5-$(id -u)}"
root="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

case "${1:-}" in
  create)
    runsc="${OWNBOT_RUNSC_BINARY:-$(command -v runsc || true)}"
    shim="${OWNBOT_RUNSC_SHIM_BINARY:-$(command -v containerd-shim-runsc-v1 || true)}"
    if [[ ! -f "$runsc" || ! -x "$runsc" || ! -f "$shim" || ! -x "$shim" ]]; then
      echo "Set OWNBOT_RUNSC_BINARY and OWNBOT_RUNSC_SHIM_BINARY to verified executable gVisor binaries." >&2
      exit 1
    fi
    runsc="$(realpath "$runsc")"
    shim="$(realpath "$shim")"
    # runsc loads its sidecar helpers (gvisor_sentry and others) from gvisor-bin beside itself.
    helpers="$(dirname "$runsc")/gvisor-bin"
    if [[ ! -x "$helpers/gvisor_sentry" ]]; then
      echo "Install the gvisor-bin helpers from the verified release archive next to runsc." >&2
      exit 1
    fi
    # The state and cluster names are fixed to this fixture. Existing clusters are left alone.
    clusters="$(k3d cluster list --no-headers)"
    if awk -v name="$name" '$1 == name { found = 1 } END { exit !found }' <<< "$clusters"; then
      echo "The disposable cluster already exists." >&2
      exit 1
    fi
    # The live test runs inside the cluster, where the host has a pod route. It reads a checkout
    # that is mounted read-only at the same absolute path on every node.
    source_volume=()
    if [[ -n "${OWNBOT_K3D_SOURCE_DIR:-}" ]]; then
      source_dir="$(realpath -e -- "$OWNBOT_K3D_SOURCE_DIR")"
      [[ -d "$source_dir" && -f "$source_dir/pnpm-workspace.yaml" ]] || { echo "OWNBOT_K3D_SOURCE_DIR must be an OwnBot checkout." >&2; exit 1; }
      source_volume=(--volume "$source_dir:$source_dir:ro@all")
    fi
    mkdir -m 0700 -p "$state"
    # pod_annotations forwards only gVisor volume sharing (the computer's desktop socket directory).
    cat > "$state/config-v3.toml.tmpl" <<'TOML'
{{ template "base" . }}
[plugins.'io.containerd.cri.v1.runtime'.containerd.runtimes.runsc]
  runtime_type = "io.containerd.runsc.v1"
  pod_annotations = ["dev.gvisor.spec.mount.*"]
TOML
    k3d cluster create "$name" --image "${OWNBOT_K3D_IMAGE:-rancher/k3s:v1.34.2-k3s1}" \
      --agents 1 --api-port "127.0.0.1:${OWNBOT_K3D_API_PORT:-6550}" --wait --timeout 120s --kubeconfig-update-default=false --kubeconfig-switch-context=false \
      --k3s-arg '--disable=traefik@server:*' \
      --k3s-arg '--disable=metrics-server@server:*' \
      --volume "$runsc:/usr/local/bin/runsc:ro@all" \
      --volume "$helpers:/usr/local/bin/gvisor-bin:ro@all" \
      --volume "$shim:/usr/local/bin/containerd-shim-runsc-v1:ro@all" \
      --volume "$state/config-v3.toml.tmpl:/var/lib/rancher/k3s/agent/etc/containerd/config-v3.toml.tmpl:ro@all" \
      "${source_volume[@]}"
    k3d kubeconfig get "$name" > "$state/kubeconfig"
    export KUBECONFIG="$state/kubeconfig"
    # Standard NetworkPolicy exempts local-node traffic. This fixture allows reply traffic and
    # drops pod-initiated connections to either k3d node, using its own network namespace.
    # Connections addressed to the kubernetes Service (10.43.0.1:443) stay allowed: kube-proxy
    # delivers them to the local API server, and CoreDNS and local-path need it.
    for node in "k3d-$name-server-0" "k3d-$name-agent-0"; do
      docker exec "$node" iptables -I INPUT 1 -s 10.42.0.0/16 -m conntrack --ctstate NEW -j DROP
      docker exec "$node" iptables -I INPUT 1 -s 10.42.0.0/16 -p tcp -m conntrack --ctstate NEW \
        --ctorigdst 10.43.0.1/32 --ctorigdstport 443 -j ACCEPT
    done
    kubectl label nodes "k3d-$name-server-0" "k3d-$name-agent-0" ownbot.io/runsc=true
    kubectl apply -f "$root/namespaces.yaml" -f "$root/rbac.yaml" -f "$root/runtimeclass.yaml" -f "$root/network-policies.yaml"
    printf 'KUBECONFIG=%s\n' "$KUBECONFIG"
    ;;
  test)
    # Runs the k3d live test inside the cluster, where pod IPs are routable. It needs a cluster
    # created with OWNBOT_K3D_SOURCE_DIR set to this checkout, and the pinned image settings.
    # `test runc` removes the gvisor RuntimeClass for the run and restores it afterwards.
    mode="${2:-gvisor}"
    [[ $mode == gvisor || $mode == runc ]] || { echo "Usage: $0 test [gvisor|runc]" >&2; exit 2; }
    : "${KUBERNETES_SANDBOX_COMPUTER_IMAGE:?Set the digest-pinned computer image}" "${KUBERNETES_SANDBOX_PROXY_IMAGE:?Set the digest-pinned proxy image}"
    checkout="$(cd "$root/../.." && pwd)"
    node="k3d-$name-agent-0"
    docker exec "$node" test -f "$checkout/pnpm-workspace.yaml" || { echo "Create the cluster with OWNBOT_K3D_SOURCE_DIR=$checkout." >&2; exit 1; }
    export KUBECONFIG="$state/kubeconfig"
    k3d_cidr="$(docker network inspect "k3d-$name" --format '{{(index .IPAM.Config 0).Subnet}}')"
    master_key="$(openssl rand -hex 32)"
    kubectl apply -f "$root/dev-live-test-rbac.yaml" > /dev/null
    if [[ $mode == runc ]]; then
      trap 'kubectl apply -f "$root/runtimeclass.yaml" > /dev/null' EXIT
      kubectl delete -f "$root/runtimeclass.yaml" --ignore-not-found > /dev/null
    else
      kubectl apply -f "$root/runtimeclass.yaml" > /dev/null
    fi
    kubectl -n ownbot delete pod ownbot-live-test --ignore-not-found --wait=true > /dev/null
    # Vitest writes its config bundle under node_modules, so those two directories are writable.
    kubectl apply -f - > /dev/null <<YAML
apiVersion: v1
kind: Pod
metadata:
  name: ownbot-live-test
  namespace: ownbot
  labels:
    ownbot.io/computer-client: "true"
spec:
  serviceAccountName: ownbot-controller
  restartPolicy: Never
  securityContext:
    runAsUser: 1000
    runAsGroup: 1000
  containers:
    - name: test
      image: $KUBERNETES_SANDBOX_COMPUTER_IMAGE
      workingDir: $checkout
      command: [/usr/local/bin/node, node_modules/vitest/vitest.mjs, run, packages/adapters/src/kubernetes-sandbox.k3d.test.ts]
      env:
        - { name: HOME, value: /tmp }
        - { name: VERIFY_KUBERNETES_SANDBOX, value: "1" }
        - { name: KUBERNETES_SANDBOX_COMPUTER_IMAGE, value: "$KUBERNETES_SANDBOX_COMPUTER_IMAGE" }
        - { name: KUBERNETES_SANDBOX_PROXY_IMAGE, value: "$KUBERNETES_SANDBOX_PROXY_IMAGE" }
        - { name: KUBERNETES_SANDBOX_EXCLUDED_CIDRS, value: "10.42.0.0/16,10.43.0.0/16,$k3d_cidr" }
        - { name: KUBERNETES_SANDBOX_NODE_EGRESS_ISOLATED, value: "true" }
        - { name: KUBERNETES_SANDBOX_STORAGE_CLASS, value: local-path }
        - { name: KUBERNETES_SANDBOX_MASTER_KEY, value: "$master_key" }
      volumeMounts:
        - { name: checkout, mountPath: $checkout, readOnly: true }
        - { name: tmp, mountPath: /tmp }
        - { name: vite, mountPath: $checkout/node_modules/.vite }
        - { name: vite-temp, mountPath: $checkout/node_modules/.vite-temp }
  volumes:
    - { name: checkout, hostPath: { path: $checkout, type: Directory } }
    - { name: tmp, emptyDir: {} }
    - { name: vite, emptyDir: {} }
    - { name: vite-temp, emptyDir: {} }
YAML
    deadline=$((SECONDS + 600))
    until phase="$(kubectl -n ownbot get pod ownbot-live-test -o jsonpath='{.status.phase}')" && [[ $phase == Succeeded || $phase == Failed ]]; do
      (( SECONDS < deadline )) || { echo "The live test did not finish in time." >&2; exit 1; }
      sleep 5
    done
    kubectl -n ownbot logs ownbot-live-test
    kubectl -n ownbot delete pod ownbot-live-test --wait=false > /dev/null
    [[ $phase == Succeeded ]]
    ;;
  smoke)
    export KUBECONFIG="$state/kubeconfig"
    kubectl -n ownbot rollout status deployment/ownbot-api --timeout=120s
    kubectl -n ownbot rollout status deployment/ownbot-edge --timeout=120s
    host="$(kubectl -n ownbot get configmap ownbot-config -o jsonpath='{.data.OWNBOT_HOST}')"
    # Use the Service IP path with the site's hostname for TLS SNI and HTTP routing.
    kubectl -n ownbot exec -i deployment/ownbot-api -- node --input-type=module - "$host" <<'JS'
import { get } from "node:https";

const hostname = process.argv[2];
const options = {
  hostname: "ownbot-edge.ownbot.svc",
  servername: hostname,
  headers: { Host: hostname },
  path: "/health",
  rejectUnauthorized: hostname !== "localhost" && !hostname.endsWith(".localhost"),
  signal: AbortSignal.timeout(10000),
};
const request = get(options, async (response) => {
  if (response.statusCode !== 200) {
    console.error(`Edge /health returned HTTP ${response.statusCode}`);
    process.exitCode = 1;
    response.resume();
    return;
  }
  response.setEncoding("utf8");
  let body = "";
  for await (const chunk of response) body += chunk;
  const health = JSON.parse(body);
  if (health.status !== "ok" || health.db !== "ok") throw new Error("Edge /health did not report a healthy API and database");
  console.log("Edge /health is healthy.");
});
request.on("error", (error) => {
  console.error(error.message);
  process.exitCode = 1;
});
JS
    ;;
  delete)
    k3d cluster delete "$name"
    rm -f -- "$state/kubeconfig" "$state/config-v3.toml.tmpl"
    ;;
  *)
    printf 'Usage: %s create|test [gvisor|runc]|smoke|delete\n' "$0" >&2
    exit 2
    ;;
esac
