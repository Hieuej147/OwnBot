# Kubernetes deployment manifests

This folder contains a plain Kustomize base for the OwnBot control plane and its isolated sandbox namespace. Follow the [Kubernetes deployment guide](../../docs/self-host-kubernetes.md) to set images, storage, network policy, external Postgres, and authentication before applying an overlay. The base includes the API, worker, and optional credential gateway. Each computer's pod, scoped proxy, workspace and revision PVCs, skill ConfigMaps, and NetworkPolicies are created by the sandbox provider.

The disposable k3d cluster script (`dev-cluster.sh`) is for local integration checks. It needs Docker access, k3d, kubectl, and verified gVisor binaries. It uses its own kubeconfig and changes the firewall inside the disposable k3d nodes. Its `test` command runs the live test in the cluster and applies `dev-live-test-rbac.yaml`, which is not part of the base.
