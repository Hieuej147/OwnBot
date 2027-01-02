# Run OwnBot on Kubernetes

Set `SANDBOX_PROVIDER=kubernetes` on the API and worker to run computers as pods. Use `SANDBOX_COMPUTER_MODE=private` for private computers or `team` to mount read-only Team files on the owner’s eligible computers. Both use the service account in the manifests or a trusted `KUBECONFIG`. The standard single-server deployment continues to use the Docker supervisor when Docker computers are enabled.

Follow the [two-node Kubernetes runbook](self-host-kubernetes-cluster.md) to pair a Contabo k3s server with an Oracle Cloud Ampere agent over WireGuard.

## Prepare k3s and storage

1. Install a pinned k3s release on the first server using the [k3s quick-start guide](https://docs.k3s.io/quick-start) and containerd. The server needs a routed IPv4 pod network, an IPv4 Service CIDR, and reachable Postgres. Keep k3s's network policy controller enabled when using its default Flannel setup. Keep ServiceLB enabled and disable Traefik with `--disable traefik` on every server, or move Traefik off TCP 80 and TCP/UDP 443 on the nodes that serve OwnBot. [K3s networking services](https://docs.k3s.io/networking/networking-services)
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

1. Set the images in a Kustomize overlay. For an overlay in `deploy-k8s/` at the checkout root, start with the following `kustomization.yaml`. Replace both digest placeholders with values from the release manifest. Use an edge image built with Kubernetes upstream support. Set the computer and proxy image digests in the app configuration.

   ```yaml
   apiVersion: kustomize.config.k8s.io/v1beta1
   kind: Kustomization
   resources:
     - ../infra/kubernetes
   images:
     - name: ownbot-app
       newName: ghcr.io/hieuej147/ownbot-app
       digest: sha256:<app-digest>
     - name: ownbot-edge
       newName: ghcr.io/hieuej147/ownbot-edge
       digest: sha256:<edge-digest>
   ```

2. From the checkout root, run `kubectl apply -f infra/kubernetes/namespaces.yaml`. Provision the `ownbot-config` ConfigMap and `ownbot-secrets` Secret in `ownbot` using your deployment's configuration and secret store. Configure external Postgres, authentication, and artifact storage as in the [configuration reference](configuration.md). Give the API and worker the same `SANDBOX_DEPLOYMENT` and sandbox settings. Add these settings to the ConfigMap, substituting your public hostname.

   ```yaml
   data:
     OWNBOT_HOST: bot.example.com
     OWNBOT_EDGE_PROXY: direct
     OWNBOT_PUBLIC_URL: https://bot.example.com
     BETTER_AUTH_URL: https://bot.example.com
     SANDBOX_SCREEN_ORIGIN: https://bot.example.com
     KUBERNETES_SANDBOX_SCREEN: "true"
     OWNBOT_COMPUTER_API_URL: http://ownbot-api.ownbot.svc:3000
   ```

   Set `SANDBOX_SCREEN_KEY` to a separate secret in `ownbot-secrets` alongside the sandbox master key and other credentials. `KUBERNETES_SANDBOX_SCREEN` enables screen viewing, control, Teach, screenshots, and owner uploads. The authenticated terminal can run with the screen viewer disabled. The edge reads only its hostname and proxy mode from the ConfigMap. Its Deployment selects `OWNBOT_EDGE_UPSTREAM=kubernetes`.

3. Give the edge's `ownbot-edge-data` PVC a ReadWriteOnce storage class writable by UID/GID 10001. The base uses the cluster default. Set `storageClassName` in the overlay if needed, and retain the claim across upgrades. Run `node packages/db/src/migrate-production.ts` in the app image with the database configuration before starting the API or worker. Apply the overlay.

   ```bash
   kubectl apply -k deploy-k8s
   kubectl -n ownbot get pods,svc,pvc
   kubectl -n ownbot get pods -l app.kubernetes.io/name=ownbot-edge -o wide
   ```

4. Point the hostname's DNS A record to the public address that routes to the node running the Ready edge pod. The edge Service uses `externalTrafficPolicy: Local` to preserve the client source address. On a multi-node cluster, direct traffic only to nodes with a local Ready edge endpoint and update routing if the endpoint moves. With NAT in front of ServiceLB, omit the k3s `node-external-ip` setting when using this policy. Allow inbound TCP 80/443 and UDP 443 for HTTP/3. [K3s ServiceLB](https://docs.k3s.io/networking/networking-services#service-load-balancer)
5. Once DNS and automatic TLS are ready, run `curl -fsS https://bot.example.com/health` from outside the cluster and confirm `{"status":"ok","db":"ok"}`. Open the web app, sign in, start a chat and verify live updates, then open a computer screen if enabled. Caddy serves the web build and forwards API and SSE traffic to port 3000 and `/screen/*` WebSocket upgrades to port 4301 on the API Service.

### Enable the Cloudflare proxy

1. Start with the record set to **DNS only** and verify public HTTPS so Caddy has already obtained a certificate.
2. Change `OWNBOT_EDGE_PROXY` in `ownbot-config` to `cloudflare` and run `kubectl -n ownbot rollout restart deployment/ownbot-edge`. Enable proxying for the DNS record when the edge restarts. Verify that your load-balancer path preserves Cloudflare's source IPs so Caddy can authenticate the proxy connection.
3. Set Cloudflare TLS to **Full (strict)**. Let `/.well-known/acme-challenge/*` through on port 80 without redirects, caching, or challenges so Caddy can renew the origin certificate. Keep caching and bot challenges off API paths. Repeat the public health, SSE, and screen checks through Cloudflare.

### Controller permissions

The Role grants the controller get/list/create/delete on pods, get/create on pod attach and exec, get/create/update/delete on PVCs, get/create on NetworkPolicies, and create on immutable skill ConfigMaps in one sandbox namespace. It has no cluster-wide Role. The sandbox pods, edge, and gateway have no mounted Kubernetes credential. When using a kubeconfig, use a dedicated account with the same Role and workload network access.

## Enforce the network boundary

Use a CNI that enforces ingress and egress NetworkPolicy. K3s ships a network policy controller for its default network. The sandbox namespace has a default deny policy. Each computer gets a per-computer policy that allows traffic only to its own proxy pod on TCP 4750. The computer uses the proxy pod address and has no direct DNS route. The proxy permits the provider hosts and bot allowlist when Web access is off, and public HTTP and HTTPS when Web access is on. Proxy DNS uses specific public IPv4 resolvers. Private, reserved, loopback, link-local, metadata, pod, service, LAN and node ranges are excluded from proxy connections. The proxy checks resolved destinations before dialing as well.

The edge policy permits egress to API pods on TCP 3000 and 4301, CoreDNS pods on TCP/UDP 53, and public IPv4 destinations on TCP 443 for ACME. In the overlay, add any pod, Service, LAN, and node CIDRs outside the base exclusions to the public HTTPS rule's `ipBlock.except`. Patch the DNS selectors if your cluster uses different DNS labels. Enforce node-destination exclusions on the edge with the node firewall or host-aware CNI policy where standard NetworkPolicy exempts node traffic.

Set `KUBERNETES_SANDBOX_EXCLUDED_CIDRS` to the complete pod and service CIDRs, the LAN ranges, and every public and private node address or covering CIDR. Update these ranges before admitting nodes. Keep the sandbox namespace dedicated to this deployment. Additional allow policies are additive and can weaken isolation. Confirm that your CNI enforces the policy before serving users. [Kubernetes NetworkPolicy](https://kubernetes.io/docs/concepts/services-networking/network-policies/)

Standard NetworkPolicy exempts a pod's local node. Use a host-aware CNI policy or node firewall to drop new sandbox-pod-to-node connections, including to kubelet, the API listener and host-local services, while allowing established replies and kubelet readiness probes. Also cover node addresses and metadata on all pod egress paths, including Service DNAT paths. Use dedicated nodes with a known pod source CIDR if your firewall can match only CIDRs. Set `KUBERNETES_SANDBOX_NODE_EGRESS_ISOLATED=true` after installing the policy. The computer also checks for direct connectivity to public resolvers, the kubelet and the API listener before serving work. Only an accepted connection counts as a route, because policy engines such as kube-router reject denied packets. Because a new pod's policy can take effect a few seconds after the pod starts, the computer repeats the check for up to 30 seconds and is refused if a route remains. PVC and NetworkPolicy objects are retained on stop. To change an installed policy's CIDRs or controller namespace, stop its computers and proxies, remove their per-computer policies using an operator account, and start them with the new configuration.

## Provide CLI runtimes and credentials

Provide a read-only runtime PVC in the sandbox namespace for each CLI you use, with the locked executable relative to the root of the claim. Set `KUBERNETES_SANDBOX_PROVIDER_RUNTIMES` to a JSON map from provider ID to `claim`, `version`, `entry`, `hosts` and an optional `signIn`. Generate the map from the release's provider pins, in a checkout of the deployed release with dependencies installed, with `node --experimental-transform-types apps/supervisor/src/kubernetes-provider-runtimes.ts codex=<claim> claude=<claim>` (append `@<version>` for an older pin), and verify the runtime artifacts against the same pins. Provision CLI installs and updates through an operator-controlled workflow. With `signIn`, the owner and members sign in from the app as with Docker: see [In-app CLI sign-in](#in-app-cli-sign-in). A provider without `signIn` returns `kubernetes_cli_signin_unavailable` for in-app sign-in; use gateway sign-in or an operator-provisioned home for it. Keep tokens inside the provider home PVCs. Homes are scoped to the owner provider, the specific member and credential generation, or a per-computer gateway relay. A member computer never receives an owner's provider home. Personal home and release provisioning is separate from the Docker supervisor's volumes.

The owner and members can connect their own accounts through the gateway. Codex and Kimi use device codes. Claude uses a setup token when enabled. Mistral Vibe, Pi, OpenCode, DeepSeek, OpenRouter, Inception, Copilot, and Antigravity use API keys. Paste a supported named provider key for Pi, such as `OPENAI_API_KEY=<key>`, an OpenCode Go key for OpenCode, an OpenAI API key for Copilot BYOK, and a Gemini API key for Antigravity. The gateway validates the key against the provider's model catalog and keeps it in the encrypted account store.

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
| In-app CLI sign-in | Gateway sign-in and direct sign-in to an isolated owner or personal CLI home. | Gateway sign-in, and the same commands, prompts and ten-minute limit in short-lived pods on the owner or member home, for each runtime with `signIn`. |

### In-app CLI sign-in

The API runs each sign-in in a pod named `ownbot-login-<hash>` in the sandbox namespace, labeled `ownbot.io/provider-sign-in` with `owner` or `personal`. The pod mounts the read-only runtime claim and the owner's or member's home claim, and runs the pinned sign-in command in a terminal under `timeout`, with auto-update and telemetry off. It reaches only an egress proxy limited to the provider's hosts, and accepts no connections. Output stays in a memory volume of the pod and is never written to the container log. The API reads it over exec and returns only the parsed challenge. A code from the browser is written once through exec stdin. The pod exits successfully only when the provider's home check passes. Then the API removes the pods and, for the owner, marks the home claim with `ownbot.io/signed-in`. API keys are written by a helper pod without network. Disconnect wipes the home with a helper pod.

Every API replica continues the same flow, because its state is kept in the pods and claim annotations. Each replica removes expired sign-in pods every 30 seconds and at startup, together with an expired member's unconfirmed home. The sign-in needs no Role changes: it uses pod create/get/list/delete, pod exec, PVC get/create/update/delete and NetworkPolicy get/create. A home already provisioned by an operator appears as signed out until the owner signs in or saves a key once in the app.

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

## Move from Compose

1. On the VPS, block incoming traffic, let active runs finish, and stop the API, worker, edge, supervisor, gateway, discovery service, and any computer, proxy, or provider containers that are running. Use the [Compose runbook](../infra/compose/README.md#pull-and-start) for your installed files and leave Postgres running. For an S3 or Garage installation, leave the object store available and copy the contents of the `artifacts/` prefix to an independent directory with `rclone copy` in the same maintenance window. From the VPS checkout, take the [Compose backup](self-hosting.md#back-up-data) while the writers are stopped.

   ```bash
   backup_dir=/srv/ownbot-backups
   bash apps/server/production/backup.sh "$backup_dir"
   ```

2. Copy the entire completed snapshot directory to private storage accessible from the cluster operator's machine. Copy the separate S3 object backup if applicable. Keep the age identity and the original deployment secrets in protected storage. The snapshot contains credential data. Use age encryption and allow enough private temporary disk space on the operator's machine to stage the plaintext.
3. Prepare a fresh cluster using the sections above. Use a release at least as new as the Compose source. Apply the site overlay with the API, worker, gateway and edge set to zero replicas, and leave the external Postgres database empty. The migration runs the production migration Job after loading the dump. Keep other database and storage writers stopped. The operator machine needs `kubectl`, a compatible `pg_restore`, and the project Node version with checkout dependencies installed. Use `age` for encrypted snapshots and `rclone` for S3.

   - Carry over `OWNBOT_SECRETS_KEY`, `BETTER_AUTH_SECRET` and the relevant identity provider settings via the protected site secrets. Use the existing public hostname and OAuth callback for cutover.
   - Use the same artifact storage kind on both installations. For local storage, mount a shared, empty PVC at the absolute `ARTIFACTS_DIR` on both API and worker. For S3, provision the target bucket with an empty `artifacts/` prefix. Configure an rclone remote to the same S3 endpoint with access to that bucket. The command takes the bucket name from the cluster's `S3_BUCKET`.
   - Configure sandbox storage accessible to the maintenance Jobs and to the nodes that will run the restored computers. Provision the CLI runtimes the bots use. The command creates workspace claims using the sandbox provider's naming and storage configuration. Enable `KUBERNETES_SANDBOX_SCREEN` to move saved browser profiles. If the snapshot contains gateway volumes, provision empty claims for Claude, Codex and the gateway account store as applicable. Keep `SANDBOX_DEPLOYMENT=production` on the API, worker and gateway to preserve gateway sign-ins. Copy the original `MODEL_GATEWAY_ACCOUNT_STORE_KEY` into the gateway-only `ownbot-gateway-accounts` Secret from your protected Compose settings.

4. Check out the release tag you installed, with Node.js 24 and `pnpm install --ignore-scripts --frozen-lockfile`, because the command computes workspace claim names with the sandbox provider's own code. From that checkout, set `SNAPSHOT` to the copied directory and run the dry run. The example uses local artifacts and an encrypted snapshot. Omit `--identity` for plaintext. Use `--source-artifact-store s3 --s3-artifacts "$OBJECT_BACKUP" --s3-remote "$TARGET_REMOTE"` for S3, with `OBJECT_BACKUP` pointing to the directory containing the copied contents of `artifacts/`, and `TARGET_REMOTE` set to the name of the configured rclone remote. Use `--rclone-config` if the remote is in a separate protected config file. Add `--restore-caddy` to move Caddy data to `ownbot-edge-data` for the same hostname. By default Caddy can obtain new certificates through ACME.

   ```bash
   python3 -B infra/kubernetes/ops.py --deployment production migrate-from-compose \
     --archive "$SNAPSHOT" --source-artifact-store local --identity /etc/ownbot/backup-identity.txt
   ```

   Review the mapping and rerun the same command with `--apply`. It checks that the target database and selected claims are empty. Members listed by UUID with skipped personal homes must reconnect through gateway sign-in. The command refuses data that lacks a destination, including Docker workspace revisions, Team storage, nonempty unsupported provider homes, and supervisor state such as workspace history. Export and preserve that data separately before preparing a snapshot compatible with the move.

5. Restore the intended replica counts through the site overlay. Verify health, sign-in, existing users and chats, bots, file downloads, workspace files, and gateway connections. Test against the new edge with your intended hostname using an operator-only DNS override when a valid certificate is already available. If ACME needs public DNS, finish the HTTPS checks as soon as the new certificate is issued after the switch.
6. Switch the public DNS records to the new edge and confirm HTTPS and sign-in publicly. Keep the VPS installation stopped with its database, volumes and configuration intact until the checks pass. If migration fails after a write, keep both installations quiesced and prepare empty destinations before retrying.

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

### Verify the edge on k3d

Use the disposable cluster's kubeconfig and follow [Apply the manifests](#apply-the-manifests) with test Postgres, credentials, and image digests. For a local Caddy certificate, set `OWNBOT_HOST=ownbot.localhost`, use `https://ownbot.localhost` for the app, auth, and screen origins, and leave the edge in direct mode. To build and import the app and edge locally, include `app` and `edge` in the image build and import above and use `pin_local_image` for their overlay pins.

```bash
infra/kubernetes/dev-cluster.sh smoke
kubectl -n ownbot port-forward svc/ownbot-edge 8443:443
```

The smoke command checks HTTPS `/health` through the edge Service from inside the cluster. It accepts Caddy's local certificate for localhost names. With the forward running, use `curl -kfsS --resolve ownbot.localhost:8443:127.0.0.1 https://ownbot.localhost:8443/health` for a local check from the host. Use the public health check in the apply steps to verify ServiceLB, DNS, and public TLS together.
