# Run OwnBot computers on Kubernetes

Set `SANDBOX_PROVIDER=kubernetes` on the API and worker to run computers as pods. Use `SANDBOX_COMPUTER_MODE=private` for private computers or `team` to mount read-only Team files on the owner’s eligible computers. Both use the service account in the manifests or a trusted `KUBECONFIG`. The standard single-server deployment continues to use the Docker supervisor when Docker computers are enabled.

Follow the [two-node Kubernetes runbook](self-host-kubernetes-cluster.md) to pair a Contabo k3s server with an Oracle Cloud Ampere agent over WireGuard.

## Prepare k3s and storage

1. Install a pinned k3s release on the first server using the [k3s quick-start guide](https://docs.k3s.io/quick-start) and containerd. The server needs a routed IPv4 pod network, an IPv4 Service CIDR, and reachable Postgres. Keep k3s's network policy controller enabled when using its default Flannel setup.
2. On each gVisor node, install the verified `runsc` and `containerd-shim-runsc-v1` binaries and the `gvisor-bin` helpers from the same [gVisor release](https://gvisor.dev/docs/user_guide/install/). Put both binaries on the k3s service's PATH and the helpers in `gvisor-bin` next to `runsc`. For k3s with containerd 2, extend `/var/lib/rancher/k3s/agent/etc/containerd/config-v3.toml.tmpl`. Then restart the k3s service on the node. On containerd 1.7, use the v2 template and the `plugins."io.containerd.grpc.v1.cri".containerd.runtimes.runsc` table. [K3s containerd configuration](https://docs.k3s.io/advanced#configuring-containerd)
 
   ```toml
   {{ template "base" . }}
   [plugins.'io.containerd.cri.v1.runtime'.containerd.runtimes.runsc]
     runtime_type = "io.containerd.runsc.v1"
     pod_annotations = ["dev.gvisor.spec.mount.*"]
   ```

   The `pod_annotations` line forwards gVisor's volume-sharing annotations to the runtime. A desktop computer shares its broker socket directory between two containers. Without the annotations, gVisor gives each container its own view of the volume, and the desktop never starts.

3. Verify the runtime with an isolated test pod and label each verified node with `kubectl label node NODE ownbot.io/runsc=true`. The example RuntimeClass is `gvisor`, backed by the `runsc` handler and limited to those nodes. Member computers default to gVisor. The owner defaults to the cluster's standard runc handler. A missing RuntimeClass or unusable runtime prevents the computer from starting. The runc pod sets `RuntimeDefault` seccomp. For gVisor, keep the guest seccomp default disabled on these nodes so the namespace shell jail can start. The gVisor host filter still applies. Set the kubelet pod PID limit on the sandbox nodes. Kubernetes memory-backed temporary volumes use Kubernetes mount defaults, and the required shell jail remains the execution boundary.
4. Choose a CSI storage class. Workspaces, workspace revisions, browser profiles, and per-computer gateway relay homes use ReadWriteOnce. Owner and personal CLI homes and Team files use ReadWriteMany. A node-local class such as k3s `local-path` works for the tool and gateway relay fixtures. Use a class supporting both access modes for Team files and direct CLI homes. Node-local PVCs pin their workloads to the original node. Configure a shared artifact store for API and worker, such as the existing S3-compatible artifact backend.

## Apply the manifests

Apply [the namespace, RBAC, RuntimeClass and network policy manifests](../infra/kubernetes/). Use a Kustomize overlay to supply these deployment-specific values before applying the workloads.

- Pin `ownbot-app` to a release image digest and set the computer and proxy image digests in the configuration. Use images built from a release containing Kubernetes support.
- Create the `ownbot-config` ConfigMap and `ownbot-secrets` Secret in the `ownbot` namespace. Configure external Postgres, authentication, public origin, and artifact storage as in [Configuration](configuration.md). Use the same `SANDBOX_DEPLOYMENT` and sandbox settings for API and worker. Keep the sandbox master key and screen key in the Secret. Run the app image's production migration command against the database before starting the API or worker.
- Route the edge's API and SSE traffic to the API Service port 3000. Route `/screen/*` and its WebSocket upgrades to port 4301. Set `SANDBOX_SCREEN_ORIGIN` to the public HTTPS origin and `SANDBOX_SCREEN_KEY` to a separate secret. Set `KUBERNETES_SANDBOX_SCREEN=true` for screen viewing, control, Teach, screenshots, and owner uploads. The authenticated terminal can run with the screen viewer disabled.
- The Role grants the controller get/list/create/delete on pods, get/create on pod attach and exec, get/create/update/delete on PVCs, get/create on NetworkPolicies, and create on immutable skill ConfigMaps in one sandbox namespace. It has no cluster-wide Role. The sandbox pods and gateway have no mounted Kubernetes credential. When using a kubeconfig, use a dedicated account with the same Role and workload network access.

## Enforce the network boundary

Use a CNI that enforces ingress and egress NetworkPolicy. K3s ships a network policy controller for its default network. The sandbox namespace has a default deny policy. Each computer gets a per-computer policy that allows traffic only to its own proxy pod on TCP 4750. The computer uses the proxy pod address and has no direct DNS route. The proxy permits the provider hosts and bot allowlist when Web access is off, and public HTTP and HTTPS when Web access is on. Proxy DNS uses specific public IPv4 resolvers. Private, reserved, loopback, link-local, metadata, pod, service, LAN and node ranges are excluded from proxy connections. The proxy checks resolved destinations before dialing as well.

Set `KUBERNETES_SANDBOX_EXCLUDED_CIDRS` to the complete pod and service CIDRs, the LAN ranges, and every public and private node address or covering CIDR. Update these ranges before admitting nodes. Keep the sandbox namespace dedicated to this deployment. Additional allow policies are additive and can weaken isolation. Confirm that your CNI enforces the policy before serving users. [Kubernetes NetworkPolicy](https://kubernetes.io/docs/concepts/services-networking/network-policies/)

Standard NetworkPolicy exempts a pod's local node. Use a host-aware CNI policy or node firewall to drop new sandbox-pod-to-node connections, including to kubelet, the API listener and host-local services, while allowing established replies and kubelet readiness probes. Also cover node addresses and metadata on all pod egress paths, including Service DNAT paths. Use dedicated nodes with a known pod source CIDR if your firewall can match only CIDRs. Set `KUBERNETES_SANDBOX_NODE_EGRESS_ISOLATED=true` after installing the policy. The computer also checks for direct connectivity to public resolvers, the kubelet and the API listener before serving work. Only an accepted connection counts as a route, because policy engines such as kube-router reject denied packets. Because a new pod's policy can take effect a few seconds after the pod starts, the computer repeats the check for up to 30 seconds and is refused if a route remains. PVC and NetworkPolicy objects are retained on stop. To change an installed policy's CIDRs or controller namespace, stop its computers and proxies, remove their per-computer policies using an operator account, and start them with the new configuration.

## Provide CLI runtimes and credentials

Provide a read-only runtime PVC in the sandbox namespace for each CLI you use, with the locked executable relative to the root of the claim. Set `KUBERNETES_SANDBOX_PROVIDER_RUNTIMES` to a JSON map from provider ID to `claim`, `version`, `entry`, and `hosts`. Verify the runtime artifacts using the deployment's provider pins. Provision CLI installs, configuration, updates and login files through an operator-controlled workflow. In-app sign-in for a direct owner or personal CLI home returns `kubernetes_cli_signin_unavailable`. Use gateway sign-in for Codex and, when enabled, Claude. Keep tokens inside the provider home PVCs. Homes are scoped to the owner provider, the specific member and credential generation, or a per-computer gateway relay. A member computer never receives an owner's provider home. Personal home and release provisioning is separate from the Docker supervisor's volumes.

The optional model gateway terminates private TLS on `ownbot-model-gateway.ownbot.svc:4443`. The existing computer relay sends framed requests over agent stdio. The worker forwards them to the gateway with the existing short-lived HMAC capabilities and database authorization checks. The gateway network policy admits only API and worker pods with the controller label in the control namespace. Sandbox pods cannot reach or mount the gateway or its credentials.

For gateway deployments, provision the `ownbot-gateway-tls` TLS Secret with a certificate for the Service hostname, an `ownbot-gateway-ca` ConfigMap containing `ca.crt`, and credential PVCs named `ownbot-gateway-claude` and `ownbot-gateway-codex`. Give the gateway UID 1000 access to its credential files and allow write access for OAuth refresh. Set `MODEL_GATEWAY_ENABLED=true`, `MODEL_GATEWAY_URL=https://ownbot-model-gateway.ownbot.svc:4443` and `MODEL_GATEWAY_CA_FILE=/run/ownbot-gateway-ca/ca.crt` for the API and worker, and give the API, worker and gateway the same `MODEL_GATEWAY_KEY` secret. Set the matching deployment name in the gateway. Keep the Service internal.

Provision the gateway-only Secret `ownbot-gateway-accounts` with `MODEL_GATEWAY_ACCOUNT_STORE_KEY` generated by `openssl rand -hex 32`. Keep the key separate from the relay key and back it up securely. Losing it loses every stored sign-in. Set `MODEL_GATEWAY_CLAUDE_SETUP_TOKEN=true` on the gateway only after approval from Anthropic.

The base includes the `ownbot-gateway-accounts` ReadWriteMany (RWX) claim. It uses the cluster default storage class unless the overlay sets `spec.storageClassName`. Select a storage class that supports RWX across gateway nodes. Give gateway UID and GID 1000 write access and use shared storage for the mounted owner credential claims when spreading gateways across nodes. Once storage and TLS are ready, set the gateway replica count in the overlay. Every replica uses the same Postgres database, account-store claim, and key. A subsequent device poll can resume an unexpired flow on another replica after the previous poll lease expires.

## Computer features

| Feature | Docker | Kubernetes |
| --- | --- | --- |
| Desktop control, automation, and Teach | Supervisor arbitrates control and recording, including agent-requested takeover. | A lease in the computer pod arbitrates owner control, recording and protected input across API replicas. Desktop tools use the same broker. Agent-requested takeover returns `kubernetes_takeover_unavailable` because the supervisor’s pending-request and handback protocol is local to Docker. |
| Uploads | Governed run attachments and streamed owner uploads during an active control lease. | Same guarded workspace writer, with the control lease and pod instance checked for owner uploads. |
| Background commands | Start, status, and cancel in the current computer generation. | Same jailed job runner and signed status/cancel calls. Jobs end when their pod ends. |
| Team files and native skill snapshots | Team volume and read-only native skill mounts. | Read-only Team share at `/team/shared` and read-only verified skill mounts for Claude and Codex. The owner’s bot workspace is also visible at its own `/team/bots/<bot-id>` path. |
| Workspace backups and restore | Workspace archives and atomic volume selection through the supervisor. | Up to five workspace revisions on PVCs. Update, reset, and recover use isolated helpers and atomically publish successful restores. Graceful stops attempt a checkpoint. |
| In-app CLI sign-in | Isolated owner or personal home under the supervisor’s writer and login flow. | Gateway sign-in supports Codex and Kimi device codes, Mistral Vibe API keys, and gated Claude setup tokens. Direct owner and personal homes require operator provisioning. |

Kubernetes Team mode creates an RWX claim named `ownbot-team-<first 44 hex characters of the Team key>`. Identify the claim in the sandbox namespace using its `ownbot.io/claim-kind=team` label and deployment label. Seed files from an operator-controlled workload with write access to that claim. The computer mounts the claim read-only. Team CLI computers require a gateway relay because Kubernetes does not mount an owner login into Team computers.

Skill sources are immutable ConfigMaps owned by the computer pod. An init container materializes verified files into a volume mounted read-only by the computer. Treat those ConfigMaps as workspace data and restrict namespace access accordingly.

Workspace helpers mount only the relevant PVCs and have no Kubernetes credential or allowed network path. Recover copies a revision to a fresh PVC and changes the selected workspace only after the copy succeeds. A revision uses a full workspace claim. Size the storage class for revision and staging headroom. Revisions share the storage backend’s failure domain, so include the claims and their selection metadata in deployment backups. Inspect storage after an interrupted operation because its unpublished claim may require operator cleanup.

The terminal and governed shell and file tools are available independently of the desktop. OwnBot Desktop uses its local integration.

## Add or drain a node

Join a new k3s agent using the server URL and the join credential stored by your deployment. Install the gVisor runtime and node firewall, label the node after verification, and update any CIDR policy that must cover the node before scheduling computers. [K3s agent setup](https://docs.k3s.io/cli/agent)

For maintenance, cordon the node and use OwnBot to stop its computers after active work finishes. Then run `kubectl drain NODE --ignore-daemonsets --delete-emptydir-data`. The bare sandbox pods are intentionally unmanaged. If the drain reports one, verify its owner, finish or stop the work, and remove it through the provider. Uncordon the node after maintenance. PVC-backed workspace state remains with its storage class. A local PVC stays on the original node and cannot be moved by this provider.

## Back up and update

Run these commands from the OwnBot checkout on one maintenance host with Python 3.10 or later and an operator kubeconfig. The account needs permission to apply the site overlay, watch Deployment rollouts, exec into workers, and manage maintenance Jobs and read claims and pods in both namespaces. Workspace recovery also needs permission to patch the selected PVC annotations. Keep Secret provisioning separate from this overlay. For the release overlay layout and edge requirements, see [Kubernetes operator setup](../infra/kubernetes/README.md#back-up-and-update).

```bash
OVERLAY=/srv/ownbot-k8s
BACKUPS=/srv/ownbot-backups
export OWNBOT_BACKUP_AGE_RECIPIENTS_FILE=/etc/ownbot/backup-recipients.txt

python3 -B infra/kubernetes/ops.py --overlay "$OVERLAY" backup --backup-dir "$BACKUPS"
python3 -B infra/kubernetes/ops.py --overlay "$OVERLAY" check
python3 -B infra/kubernetes/ops.py --overlay "$OVERLAY" update v0.2.3 --backup-dir "$BACKUPS"
```

Choose an actual published version for `update`. `apply` also accepts an optional version and defaults to the latest stable release. The updater uses the Compose manifest parser and checks the five GHCR version tags and digest-qualified references. Use the same context, overlay and state file for subsequent operations. Keep the local state file out of the resources applied to Kubernetes.

An update waits up to 30 minutes for active runs by default, takes a local backup, runs the production migration command in the new app image, and checks the API, worker, gateway when installed, and edge rollouts. New computer and proxy pods use the new ConfigMap pins. Stop existing computers through OwnBot during maintenance if they must all switch together. If the switch fails, the tool reapplies the previous pins and attempts to release its drain. Run `python3 -B infra/kubernetes/ops.py --overlay "$OVERLAY" rollback` to recover an interrupted switch or finish drain cleanup. Review the release migration notes before updating. An image rollback leaves database migrations in place.

### Take and retain a backup

The Postgres client Job reads `DATABASE_URL` from `ownbot-secrets`. The default client is the Postgres 16 image used by Compose. For a newer external Postgres server, specify a compatible digest-pinned image with `--postgres-image` before the subcommand. Use a pgvector Debian image with the PostgreSQL client tools and GNU tar. Ensure that the Job can reach the database and that the connection's TLS requirements can be met from the Job.

The snapshot includes the database dump and provisioned gateway and edge claims. Add `--include-workspaces` to include this deployment's computer workspace, revision, and desktop claims. Pause writes to backed-up PVCs for a consistent archive. Stop gateway replicas for a coordinated database and account-store backup. Save the account-store Secret separately and restore its original key with the volume. Stop computers through OwnBot before taking workspace backups. The tool mounts each claim read-only in its own Job. Stop its consumer first if the storage driver requires exclusive attachment. Back up external artifact storage such as Garage, Team files, direct CLI homes, runtime inputs, Kubernetes Secrets, and the PVC definitions through their own workflows.

Each completed snapshot has a `SHA256SUMS` file. Set the recipients file as shown above or pass `--recipients` to encrypt the snapshot with `age`. Store the corresponding identity separately. With no recipients, the backup directory contains plaintext database and credential data. Use a private backup destination with enough room for staged plaintext and, when configured, encrypted data.

### Restore a backup

Block incoming requests and stop all writers to the target database and backed-up claims. Scale the API and worker to zero and wait for their pods to stop before restoring to an empty external database. Stop the gateway, edge and computers that mount any destination claim. Provision empty PVCs with the same names and, for workspace claims, the original OwnBot labels and scope annotations. Keep the workloads stopped until the whole restore has been verified.

An in-place database restore can also run while the API and worker are up under an existing host drain with zero active runs. Keep incoming requests and other database writers blocked for the entire maintenance window. This mode replaces dumped database objects in a single transaction, retaining the destination's drain until the operator releases it. Use an empty database with the workloads scaled down when recovering across schema versions. Both modes require empty destination PVCs.

```bash
python3 -B infra/kubernetes/ops.py --overlay "$OVERLAY" restore \
  /srv/ownbot-backups/ownbot-YYYYMMDDTHHMMSSZ-ID --identity /etc/ownbot/backup-identity.txt
```

Use the completed snapshot directory. Supply `--identity` for encrypted snapshots. Restore verifies the snapshot before writing and refuses unrecognized claims. The database transaction and PVC writes complete independently. If restore fails after a write, keep the workloads stopped and prepare empty destinations before retrying.

## Disposable cluster

Put k3d and kubectl on PATH or in `~/.local/bin`. Export `OWNBOT_RUNSC_BINARY` and `OWNBOT_RUNSC_SHIM_BINARY` if the verified executables are outside PATH. The `gvisor-bin` helpers must sit next to `runsc`. Set `OWNBOT_K3D_SOURCE_DIR` to this checkout to mount it read-only on the nodes for the live test, then run `infra/kubernetes/dev-cluster.sh create`. Use the printed kubeconfig for the new cluster, and `infra/kubernetes/dev-cluster.sh delete` when finished. The script uses Docker without invoking sudo. Its node firewall drops new pod-to-node connections except those addressed to the `kubernetes` Service, which CoreDNS and the storage provisioner need. Sandbox NetworkPolicies still reject that path for computers and proxies. The fixture disables metrics-server.

Build local images from the checkout with Docker and Buildx. Import both tags into the fixture nodes, then give containerd matching digest-qualified names. Use the manifest digest from the node’s image list.

```bash
for service in agent-computer egress-proxy; do
  bash apps/server/production/build-image.sh "$service" \
    --load --provenance=false --tag "ownbot-local-$service:dev"
done
k3d image import --cluster ownbot-s5 ownbot-local-agent-computer:dev ownbot-local-egress-proxy:dev

pin_local_image() {
  local source="docker.io/library/ownbot-local-$1:dev" digest pinned node
  digest=$(docker exec k3d-ownbot-s5-server-0 ctr --namespace k8s.io images list |
    awk -v name="$source" '$1 == name {print $3; exit}')
  [[ $digest =~ ^sha256:[0-9a-f]{64}$ ]] || return 1
  pinned="${source%:dev}@$digest"
  for node in k3d-ownbot-s5-server-0 k3d-ownbot-s5-agent-0; do
    docker exec "$node" ctr --namespace k8s.io images tag --force "$source" "$pinned" >&2 || return 1
  done
  printf '%s\n' "$pinned"
}
export KUBERNETES_SANDBOX_COMPUTER_IMAGE="$(pin_local_image agent-computer)"
export KUBERNETES_SANDBOX_PROXY_IMAGE="$(pin_local_image egress-proxy)"
```

The host has no route to the pod CIDR, so `infra/kubernetes/dev-cluster.sh test` runs the test in a labeled control-namespace pod. It reads the mounted checkout, so install the workspace first. The runner grants the controller account the fixture permissions in `dev-live-test-rbac.yaml`: read RuntimeClasses and create, read, and delete a private fixture pod in the control namespace. It sets the network ranges, storage class and a fresh fixture key. `test runc` removes the `gvisor` RuntimeClass for one run and restores it.

```bash
infra/kubernetes/dev-cluster.sh test
infra/kubernetes/dev-cluster.sh test runc
```

The fixture checks proxy isolation, read-only skill files, run and control-gated uploads, screen capture, and a workspace backup and restore through a new pod generation. Delete the disposable cluster when finished.
