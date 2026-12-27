# Kubernetes deployment manifests

This folder contains a plain Kustomize base for the OwnBot control plane and its isolated sandbox namespace. The base includes the API, worker, optional credential gateway, and Caddy edge. Follow the [Kubernetes deployment guide](../../docs/self-host-kubernetes.md) to pin the app and edge images by digest and configure the hostname, storage, network policy, external Postgres, and authentication before applying an overlay. Each computer's pod, scoped proxy, workspace and revision PVCs, skill ConfigMaps, and NetworkPolicies are created by the sandbox provider.

The edge Service uses k3s ServiceLB for TCP 80/443 and UDP 443. Disable Traefik with `--disable traefik` or move it off those ports. Route external traffic to the node with the Ready edge pod so client IPs are preserved. Keep the `ownbot-edge-data` PVC for Caddy's certificates and configuration storage. The edge Deployment uses Compose's 256 MiB default memory limit. Set the kubelet's pod PID limit on edge nodes if you need Compose's 128-PID cap.

## Back up and update

[ops.py](ops.py) runs backup, restore, and release updates against an operator kubeconfig. See the [operator commands and restore procedure](../../docs/self-host-kubernetes.md#back-up-and-update).

For updates, use an outer Kustomize overlay with a JSON-formatted `kustomization.yaml`. Put your site Kustomization in its `site/` child directory and leave the five image mappings to the outer overlay. Use the `ownbot-app` image alias for the API, worker, and optional gateway. Keep the base's `ownbot-edge` Deployment, its `edge` container on the `ownbot-edge` image alias, and its `ownbot-edge-data` certificate PVC mounted at `/data`. Use the base's names for the gateway credential claims. Keep each resource's namespace explicit where it differs from the kubectl context default.

In the site's `ownbot-config` ConfigMap, use `ownbot-agent-computer:configure` and `ownbot-egress-proxy:configure` for `KUBERNETES_SANDBOX_COMPUTER_IMAGE` and `KUBERNETES_SANDBOX_PROXY_IMAGE`. The outer overlay's [image field configuration](ops-image-fields.yaml) lets Kustomize transform those values alongside the Deployment images. The supervisor release digest is recorded alongside the other four. Kubernetes provisions the computers and proxies through the API and worker.

Initialize the outer overlay from the installed release manifest. Set `OVERLAY` to the directory containing your prepared `site/`, and `RELEASE_MANIFEST` to your saved release asset. Run from the checkout root.

```bash
cp infra/kubernetes/ops-image-fields.yaml "$OVERLAY/"
PYTHONPATH=infra/updater:infra/compose python3 -B - "$OVERLAY" "$RELEASE_MANIFEST" <<'PY'
import json
from pathlib import Path
import sys
from release import Manifest, SERVICES

overlay, asset = map(Path, sys.argv[1:])
release = Manifest.parse(asset.read_text())
images = []
for service in SERVICES:
    image, digest = release.image(service).split("@")
    images.append({"name": f"ownbot-{service}", "newName": image, "digest": digest})

with (overlay / "kustomization.yaml").open("x") as out:
    json.dump({
        "apiVersion": "kustomize.config.k8s.io/v1beta1",
        "kind": "Kustomization",
        "resources": ["site"],
        "configurations": ["ops-image-fields.yaml"],
        "images": images,
    }, out, indent=2)
    out.write("\n")
PY
kubectl kustomize "$OVERLAY" >/dev/null
```

Use `kubectl apply -k "$OVERLAY"` for the site deployment after preparing its dependencies. Before using the updater, make sure the deployed objects match the overlay. Keep unrelated site edits out of release updates because both apply and rollback apply the entire overlay. The tool stores its recovery checkpoint in `$OVERLAY/.ownbot-ops/state.json` by default. Keep that directory outside version control, or set `--state` to a private path outside the overlay.

Run the fake-kubectl tests from the checkout root with `python3 -B -m unittest discover -s infra/kubernetes -p test_ops.py`.

## Disposable cluster

The disposable k3d cluster script (`dev-cluster.sh`) is for local integration checks. It needs Docker access, k3d, kubectl, and verified gVisor binaries. It uses its own kubeconfig and changes the firewall inside the disposable k3d nodes. Its `test` command runs the live test in the cluster and applies `dev-live-test-rbac.yaml`, which is not part of the base. After applying an overlay to the cluster, run `dev-cluster.sh smoke` to probe HTTPS `/health` through the edge Service.
