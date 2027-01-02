# Run OwnBot on Contabo and Oracle Cloud

This runbook builds one IPv4 k3s cluster with a Contabo VPS as the server and an Oracle Cloud Ampere A1 VM as the agent. Use fresh Ubuntu 24.04 hosts and an OwnBot checkout on each host. Run Kubernetes commands from the Contabo checkout with an operator kubeconfig. Keep the Bash session on each host so variables carry between steps, and resolve any failed verification before continuing. The [Kubernetes deployment guide](self-host-kubernetes.md) describes the OwnBot settings and isolation model.

## 1. Size the nodes and open the network

| Node | Starting size | Placement |
| --- | --- | --- |
| Contabo amd64 | 4 vCPU, 8 GiB RAM, more if bundling Postgres | k3s server, API, worker, optional gateway, Caddy edge and optional Postgres |
| Oracle arm64 | 4 OCPU, 24 GiB RAM where available | Owner and member computers |
| Both | SSD space for images and a full replica of the Longhorn volumes | Core services, Longhorn and eligible proxy pods |

Plan for 1 GiB per tool computer and 2 GiB per CLI computer at default limits. Allow extra RAM for gVisor, the desktop sidecar, memory-backed volumes, proxies, k3s and Longhorn. Measure a representative browser and office workload before setting concurrency. Budget 10 GiB for each default workspace, another claim of that size for each retained revision, and space for browser profiles and staging. Each node needs room for a replica of the persistent data in addition to its own local disk use. The two providers share one failure-sensitive network path. Oracle can reclaim idle Always Free instances. [Oracle Always Free resources](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm)

Reserve stable public IPv4 addresses. The examples reserve `10.77.0.1` and `10.77.0.2` for WireGuard, `10.42.0.0/16` for pods and `10.43.0.0/16` for Services. Check both node route tables and the OCI VCN CIDR for overlap before choosing these ranges. Use a DNS-only A record for the OwnBot hostname pointing to Contabo. Publish an AAAA record only after setting up and verifying the IPv6 edge separately.

| Inbound rule | Contabo | Oracle |
| --- | --- | --- |
| TCP 22 | Administrator CIDR | Administrator CIDR |
| UDP 51820 | Oracle public IPv4 /32 | Contabo public IPv4 /32 |
| TCP 80, 443 and UDP 443 | Public IPv4 for ACME, HTTPS and HTTP/3 | Closed |
| TCP 6443 | Oracle WireGuard IP through `wg0` | Closed |
| UDP 8472 and TCP 10250 | Oracle WireGuard IP through `wg0` | Contabo WireGuard IP through `wg0` |

Apply the public rules in the Contabo control panel and attach the firewall to the VPS. Add the SSH rule before activation. In the OCI console, open **Networking → Virtual Cloud Networks → subnet → Security Lists** and use stateful rules with destination ports from the table. Check any attached network security group and other lists on the subnet for broader rules. OCI needs a public IP, internet gateway and subnet route to it. Apply matching allows in each instance firewall. Keep VXLAN, the Kubernetes API, kubelet, NodePorts, NFS, iSCSI and Postgres off the public interfaces. Leave outbound DNS, HTTPS and peer WireGuard available, plus access to your database and artifact store from the appropriate workloads. [Contabo Firewall](https://docs.contabo.com/docs/network-services/firewall/) · [OCI security rules](https://docs.oracle.com/en-us/iaas/Content/Network/Concepts/securityrules.htm) · [K3s port requirements](https://docs.k3s.io/installation/requirements#networking)

On **both nodes**, from a shell that remains open while configuring the firewall, install the host tools. Check the existing INPUT and FORWARD rules, especially Oracle's stock terminal REJECT rules. Use the provider console to verify the cloud rules and retain console access while changing the host firewall.

```bash
sudo apt-get update
sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y \
  wireguard-tools iptables-persistent bzip2 curl git dnsutils openssl \
  open-iscsi nfs-common
uname -m
free -h
df -h /
ip -br -4 addr
ip -4 route
sudo iptables -S INPUT
sudo iptables -S FORWARD
dig +short A bot.example.com  # Replace with the A record you created.
```

## 2. Bring up WireGuard and join k3s

Use a plain WireGuard tunnel so the Kubernetes API, kubelet and node traffic use stable private addresses across providers. Flannel runs VXLAN over `wg0` to carry pod traffic. Only WireGuard crosses the public link for cluster traffic. The extra encapsulation reduces pod MTU. The example sets a conservative 1380-byte MTU on `wg0` and lets Flannel subtract its own overhead. [K3s Flannel options](https://docs.k3s.io/installation/network-options)

On both nodes, set the variables for that host. Use the peer's actual public IPv4 address, including on OCI where the address seen inside the VM is usually private.

```bash
# Contabo
ROLE=server
NODE=contabo
WG_IP=10.77.0.1
PEER_WG=10.77.0.2
read -r -p 'Oracle public IPv4: ' PEER_PUBLIC
```

```bash
# Oracle
ROLE=agent
NODE=oracle
WG_IP=10.77.0.2
PEER_WG=10.77.0.1
read -r -p 'Contabo public IPv4: ' PEER_PUBLIC
```

On both nodes, generate a key and exchange only the public key over your authenticated SSH sessions.

```bash
sudo sh -eu -c 'umask 077; test -s /etc/wireguard/ownbot.key ||
  wg genkey > /etc/wireguard/ownbot.key
  wg pubkey < /etc/wireguard/ownbot.key'
```

On both nodes, allow WireGuard from the peer and traffic addressed to the local tunnel IP. Run these commands before starting k3s on a fresh host. The inserts precede Oracle's default REJECT. Keep the existing OCI metadata and boot-volume firewall rules. On a host with an existing firewall manager, implement the equivalent rules there.

```bash
sudo iptables -I INPUT -s "$PEER_PUBLIC/32" -p udp --dport 51820 -j ACCEPT
sudo iptables -I INPUT -i wg0 -s "$PEER_WG/32" -d "$WG_IP/32" -p icmp -j ACCEPT
sudo iptables -I INPUT -i wg0 -s "$PEER_WG/32" -d "$WG_IP/32" -p udp --dport 8472 -j ACCEPT
sudo iptables -I INPUT -i wg0 -s "$PEER_WG/32" -d "$WG_IP/32" -p tcp --dport 10250 -j ACCEPT
if [[ $ROLE == server ]]; then
  sudo iptables -I INPUT -i wg0 -s "$PEER_WG/32" -d "$WG_IP/32" -p tcp --dport 6443 -j ACCEPT
  sudo iptables -I INPUT -p tcp -m multiport --dports 80,443 -j ACCEPT
  sudo iptables -I INPUT -p udp --dport 443 -j ACCEPT
fi

# Permit CNI forwarding on hosts with an existing terminal FORWARD reject.
# k3s installs its policy chains ahead of these rules when it starts.
for nic in cni0 flannel.1; do
  sudo iptables -I FORWARD -i "$nic" -s 10.42.0.0/16 -j ACCEPT
  sudo iptables -I FORWARD -o "$nic" -d 10.42.0.0/16 \
    -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
done
sudo netfilter-persistent save
sudo iptables -S INPUT
sudo iptables -S FORWARD
```

Save the host rules now, before k3s creates dynamic chains. For later persistent firewall edits, change the saved host rules through your firewall manager. Saving the whole running k3s ruleset would capture transient Kubernetes rules.

Configure and start the tunnel on both nodes.

```bash
read -r -p 'Peer WireGuard public key: ' PEER_KEY
sudo bash -s -- "$WG_IP" "$PEER_KEY" "$PEER_WG" "$PEER_PUBLIC" <<'BASH'
set -eu
umask 077
{
  printf '[Interface]\nAddress = %s/24\nListenPort = 51820\nMTU = 1380\nPrivateKey = ' "$1"
  cat /etc/wireguard/ownbot.key
  printf '\n[Peer]\nPublicKey = %s\nAllowedIPs = %s/32\nEndpoint = %s:51820\nPersistentKeepalive = 25\n' "$2" "$3" "$4"
} > /etc/wireguard/wg0.conf
BASH
sudo systemctl enable --now wg-quick@wg0
ping -c 3 "$PEER_WG"
sudo wg show wg0
```

Install the same pinned k3s release on both nodes, with containerd 2 support. This example uses `v1.34.12+k3s1`. Run the following on each node before starting its service. The service boot dependency keeps k3s behind WireGuard on restart. [K3s v1.34 release notes](https://docs.k3s.io/release-notes/v1.34.X)

```bash
K3S_VERSION='v1.34.12+k3s1'
K3S_UNIT=k3s
[[ $ROLE == server ]] || K3S_UNIT=k3s-agent
INSTALLER=$(mktemp)
curl -fsSL "https://raw.githubusercontent.com/k3s-io/k3s/$K3S_VERSION/install.sh" -o "$INSTALLER" &&
  sudo env INSTALL_K3S_VERSION="$K3S_VERSION" INSTALL_K3S_SKIP_START=true sh "$INSTALLER" "$ROLE" &&
  rm -f -- "$INSTALLER"
sudo install -d /etc/rancher/k3s "/etc/systemd/system/$K3S_UNIT.service.d"
sudo tee "/etc/systemd/system/$K3S_UNIT.service.d/wireguard.conf" >/dev/null <<'CONF'
[Unit]
Requires=wg-quick@wg0.service
After=wg-quick@wg0.service
CONF
sudo systemctl daemon-reload
sudo k3s --version
systemctl show "$K3S_UNIT" -p Requires -p After
```

On Contabo, configure k3s with ServiceLB enabled and Traefik disabled so the edge can bind the public ports. Disable the bundled metrics-server because the node firewall in step 5 blocks pod-initiated kubelet connections. Use a distinct agent-only credential. Retain the same token file if repeating this step.

```bash
sudo sh -eu -c 'umask 077; test -s /etc/rancher/k3s/agent-token ||
  openssl rand -hex 32 > /etc/rancher/k3s/agent-token'
sudo tee /etc/rancher/k3s/config.yaml >/dev/null <<'YAML'
node-name: contabo
node-ip: 10.77.0.1
tls-san: [10.77.0.1]
agent-token-file: /etc/rancher/k3s/agent-token
flannel-iface: wg0
flannel-backend: vxlan
cluster-cidr: 10.42.0.0/16
service-cidr: 10.43.0.0/16
disable: [traefik, metrics-server]
secrets-encryption: true
kubelet-arg: [pod-max-pids=2048]
YAML
sudo systemctl enable --now k3s
sudo k3s kubectl wait node/contabo --for=condition=Ready --timeout=180s
install -d -m 0700 "$HOME/.kube"
export KUBECONFIG="$HOME/.kube/ownbot-k3s.yaml"
sudo install -o "$(id -u)" -g "$(id -g)" -m 0600 /etc/rancher/k3s/k3s.yaml "$KUBECONFIG"
kubectl get nodes -o wide
```

From Contabo, stream the generated **secure agent token** to a root-only file on Oracle over SSH. Substitute your existing SSH target. This leaves the token out of shell arguments and terminal output.

```bash
read -r -p 'Oracle SSH target (user@host): ' ORACLE_SSH
sudo cat /var/lib/rancher/k3s/server/agent-token |
  ssh "$ORACLE_SSH" 'sudo install -d /etc/rancher/k3s &&
    sudo sh -eu -c "umask 077; cat > /etc/rancher/k3s/join-token" &&
    sudo test -s /etc/rancher/k3s/join-token'
```

On Oracle, join with the private API address. On Contabo, verify both nodes and restrict ServiceLB to the Contabo edge pool. Kubernetes sets the architecture labels automatically.

```bash
# Oracle
sudo tee /etc/rancher/k3s/config.yaml >/dev/null <<'YAML'
server: https://10.77.0.1:6443
token-file: /etc/rancher/k3s/join-token
node-name: oracle
node-ip: 10.77.0.2
flannel-iface: wg0
kubelet-arg: [pod-max-pids=2048]
YAML
sudo systemctl enable --now k3s-agent
systemctl is-active k3s-agent
```

```bash
# Contabo
kubectl wait node/oracle --for=condition=Ready --timeout=180s
kubectl label node contabo ownbot.io/role=control-plane ownbot.io/computers=false \
  svccontroller.k3s.cattle.io/enablelb=true svccontroller.k3s.cattle.io/lbpool=ownbot-edge --overwrite
kubectl label node oracle ownbot.io/role=compute ownbot.io/computers=false --overwrite
kubectl get nodes -o wide -L kubernetes.io/arch,ownbot.io/role,ownbot.io/computers
```

Expect the displayed InternalIPs to be the two WireGuard addresses. On each host `ip -d link show flannel.1` should show VXLAN using the local tunnel IP, and `sudo iptables -S FORWARD` should show the k3s NetworkPolicy jump before the broad CNI accepts. Resolve either discrepancy before deploying computers.

## 3. Register and test gVisor

From the checkout on each node, run the helper for its role. It selects x86_64 or aarch64, checks the pinned gVisor archive against the upstream SHA-512 file, installs both binaries and their helpers, and adds the k3s containerd v3 template with OwnBot's shared desktop volume annotations. `--check` verifies the installed file hashes, template and sysctls without changing the node. See [gVisor runtime](computers.md#gvisor-runtime).

```bash
sudo infra/kubernetes/node-prep.sh "$ROLE"
sudo infra/kubernetes/node-prep.sh "$ROLE" --check
sudo systemctl restart "$K3S_UNIT"
systemctl is-active "$K3S_UNIT"
sudo /usr/local/bin/runsc --version
sudo k3s crictl info | grep -F 'io.containerd.runsc.v1'
```

On Contabo, provision the namespaces and use the base RuntimeClass to test both nodes before admitting computers. Each test pod specifies a hostname through its selector so that normal scheduling still applies. Expect both pods to complete and print a gVisor kernel banner.

```bash
kubectl apply -f infra/kubernetes/namespaces.yaml -f infra/kubernetes/runtimeclass.yaml
kubectl label nodes contabo oracle ownbot.io/runsc=true --overwrite
for node in contabo oracle; do
  kubectl apply -f - <<YAML
apiVersion: v1
kind: Pod
metadata: {name: gvisor-check-$node, namespace: ownbot}
spec:
  runtimeClassName: gvisor
  automountServiceAccountToken: false
  nodeSelector: {kubernetes.io/hostname: $node}
  restartPolicy: Never
  containers:
    - {name: check, image: "busybox:1.37.0", command: [dmesg]}
YAML
  kubectl -n ownbot wait "pod/gvisor-check-$node" --for=jsonpath='{.status.phase}'=Succeeded --timeout=120s
  kubectl -n ownbot logs "gvisor-check-$node" | grep -F 'Starting gVisor'
done
kubectl -n ownbot get pods -o wide
kubectl -n ownbot delete pod gvisor-check-contabo gvisor-check-oracle
kubectl label node oracle ownbot.io/computers=true --overwrite
kubectl get runtimeclass gvisor
kubectl get nodes -L ownbot.io/runsc,ownbot.io/computers
```

The site overlay below adds `ownbot.io/computers=true` to the RuntimeClass selector and sets both owner and member computers to gVisor. Contabo stays out of computer scheduling. The proxy uses the standard runtime and may land on either node. Keep gVisor's guest seccomp default disabled for the namespace shell jail. The gVisor host filter still applies.

## 4. Install replicated storage

On each node, enable iSCSI for Longhorn's V1 data engine and check NFSv4 support. If using a separate SSD, mount it persistently at `/var/lib/longhorn` before installing Longhorn. Dedicated disks need enough free space for two-node replication, snapshots and rebuilds.

```bash
sudo systemctl enable --now iscsid
sudo modprobe iscsi_tcp
sudo modprobe nfsv4
sudo install -d /var/lib/longhorn
systemctl is-active iscsid
grep -w nfs4 /proc/filesystems
df -h /var/lib/longhorn
```

On Contabo, use Helm 3 with the same kubeconfig as kubectl. This example pins Longhorn 1.13.0 and its V1 engine. The custom storage class places one replica on each node and keeps the backing volume on claim deletion. k3s's existing `local-path` stays available for disposable node-local scratch. Specify `ownbot-longhorn` for durable OwnBot data. [Longhorn prerequisites](https://longhorn.io/docs/1.13.0/deploy/install/) · [Longhorn RWX volumes](https://longhorn.io/docs/1.13.0/nodes-and-volumes/volumes/rwx-volumes/)

```bash
helm repo add longhorn https://charts.longhorn.io
helm repo update
helm upgrade --install longhorn longhorn/longhorn --version 1.13.0 \
  --namespace longhorn-system --create-namespace \
  --set defaultSettings.v1DataEngine=true --set defaultSettings.v2DataEngine=false \
  --wait --timeout 10m
kubectl apply -f - <<'YAML'
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata: {name: ownbot-longhorn}
provisioner: driver.longhorn.io
reclaimPolicy: Retain
allowVolumeExpansion: true
parameters:
  numberOfReplicas: "2"
  dataEngine: v1
  replicaSoftAntiAffinity: "disabled"
YAML
kubectl -n longhorn-system get nodes.longhorn.io,pods
kubectl get storageclass ownbot-longhorn local-path
```

Longhorn exposes each RWX claim through an in-cluster NFSv4 share-manager pod. Use RWX for the gateway credential store, provider runtime PVCs, direct CLI homes and Team files. Use Longhorn RWO for workspaces, revisions, browser profiles and the edge certificate claim so they can detach and reattach to another node when eligible. The optional bundled database below uses Longhorn RWO while its workload stays pinned to Contabo.

Verify an RWX mount across both architectures before trusting any data to it.

```bash
kubectl apply -f - <<'YAML'
apiVersion: v1
kind: PersistentVolumeClaim
metadata: {name: rwx-check, namespace: ownbot}
spec:
  storageClassName: ownbot-longhorn
  accessModes: [ReadWriteMany]
  resources: {requests: {storage: 1Gi}}
YAML
for node in contabo oracle; do
  kubectl apply -f - <<YAML
apiVersion: v1
kind: Pod
metadata: {name: rwx-check-$node, namespace: ownbot}
spec:
  automountServiceAccountToken: false
  nodeSelector: {kubernetes.io/hostname: $node}
  containers:
    - name: check
      image: busybox:1.37.0
      command: [sleep, "3600"]
      volumeMounts: [{name: data, mountPath: /data}]
  volumes:
    - name: data
      persistentVolumeClaim: {claimName: rwx-check}
YAML
done
kubectl -n ownbot wait pod/rwx-check-contabo pod/rwx-check-oracle --for=condition=Ready --timeout=300s
kubectl -n ownbot exec rwx-check-contabo -- sh -c 'echo rwx-ok > /data/check'
kubectl -n ownbot exec rwx-check-oracle -- grep -x rwx-ok /data/check
kubectl -n longhorn-system get volumes.longhorn.io,sharemanagers.longhorn.io
```

Expect the test volume to become healthy with both replicas. Delete the test pods and claim after verifying. With this class's `Retain` policy, capture the bound PV name first so you can remove the released PV and its corresponding test volume in Longhorn. Check the exact name before reclaiming storage.

```bash
TEST_PV=$(kubectl -n ownbot get pvc rwx-check -o jsonpath='{.spec.volumeName}')
kubectl -n ownbot delete pod rwx-check-contabo rwx-check-oracle
kubectl -n ownbot delete pvc rwx-check
kubectl get pv "$TEST_PV"
```

## 5. Configure node exclusions and CLI runtime storage

Inventory **every** node address, including public addresses NATed by the providers, NIC private addresses, WireGuard addresses and any IPv4 aliases. Run the inventory on each VM and compare it with the provider consoles. Include LAN and VCN subnets as canonical CIDRs.

```bash
ip -br -4 addr
ip -4 route
sudo wg show wg0 allowed-ips
# On Contabo
kubectl get nodes -o wide
```

On each host, protect node destinations before Service DNAT. The example blocks new pod-initiated connections to local addresses, peer addresses, the site LANs, and link-local metadata. It leaves normal cluster Service routing, established replies and host-initiated probes available. Keep the k3s NetworkPolicy controller enabled and the sandbox namespace default-deny policy in place. Apply the firewall file on **both** hosts using the same site inventory. Use only the two actual public IPs in the prompts. Include any additional LAN ranges and private IPs in the third prompt, with commas between CIDRs.

```bash
read -r -p 'Contabo public IPv4: ' CONTABO_PUBLIC
read -r -p 'Oracle public IPv4: ' ORACLE_PUBLIC
read -r -p 'Additional node /32s and LAN/VCN CIDRs (comma-separated, no spaces): ' LAN_CIDRS
NODE_CIDRS="$CONTABO_PUBLIC/32,$ORACLE_PUBLIC/32,10.77.0.0/24${LAN_CIDRS:+,$LAN_CIDRS}"
EXCLUDED_CIDRS="10.42.0.0/16,10.43.0.0/16,$NODE_CIDRS"

sudo apt-get install -y nftables
sudo tee /etc/ownbot-host-guard.nft >/dev/null <<CONF
destroy table ip ownbot_host_guard
table ip ownbot_host_guard {
  chain pod_ingress {
    type filter hook prerouting priority mangle; policy accept;
    ip saddr 10.42.0.0/16 ct state new fib daddr type local counter drop
    ip saddr 10.42.0.0/16 ct state new ip daddr { $NODE_CIDRS, 169.254.0.0/16 } counter drop
  }
}
CONF
sudo tee /etc/systemd/system/ownbot-host-guard.service >/dev/null <<CONF
[Unit]
Description=Protect OwnBot node addresses from pod traffic
Before=$K3S_UNIT.service

[Service]
Type=oneshot
ExecStart=/usr/sbin/nft -f /etc/ownbot-host-guard.nft
RemainAfterExit=yes

[Install]
RequiredBy=$K3S_UNIT.service
CONF
sudo nft -c -f /etc/ownbot-host-guard.nft
sudo systemctl daemon-reload
sudo systemctl enable --now ownbot-host-guard
sudo nft list table ip ownbot_host_guard
```

Retain `EXCLUDED_CIDRS` in the Contabo shell for the site configuration. Verify the firewall from the sandbox namespace on each node. Apply the default-deny policy first. Both nodes must reject direct connections to the local kubelet and Contabo API, and the sandbox must have no direct public DNS route. Check the guard counters on each host after the probes.

```bash
kubectl apply -f infra/kubernetes/network-policies.yaml
for target in contabo:10.77.0.1 oracle:10.77.0.2; do
  node=${target%:*}
  ip=${target#*:}
  kubectl -n ownbot-sandboxes run "guard-check-$node" --image=bash:5.2.37 --restart=Never \
    --overrides="{\"spec\":{\"automountServiceAccountToken\":false,\"nodeSelector\":{\"kubernetes.io/hostname\":\"$node\"}}}" \
    --command -- sh -ec '
      if timeout 4 bash -c '\''exec 3<>"/dev/tcp/$1/$2"'\'' probe "$1" 10250 ||
        timeout 4 bash -c '\''exec 3<>"/dev/tcp/$1/$2"'\'' probe 10.77.0.1 6443 ||
        nslookup example.com 1.1.1.1; then
        exit 1
      fi
      echo isolated
    ' check "$ip"
  kubectl -n ownbot-sandboxes wait "pod/guard-check-$node" --for=jsonpath='{.status.phase}'=Succeeded --timeout=120s
  kubectl -n ownbot-sandboxes logs "guard-check-$node"
  kubectl -n ownbot-sandboxes delete pod "guard-check-$node"
done
sudo nft list table ip ownbot_host_guard
kubectl get --raw /readyz
```

For tool-only computers, use `PROVIDER_RUNTIMES='{}'`. For each CLI you enable, create a separate versioned runtime claim in `ownbot-sandboxes`. Mounts in computers are read-only. Tokens stay in the provider home claims. Generate the runtime map with its `signIn` entries from the pins so the owner and members can sign in from the app. [CLI runtime and credential provisioning](self-host-kubernetes.md#provide-cli-runtimes-and-credentials)

For example, provision Codex for the Oracle arm64 node. Use the version, ARM download and SHA-256 pin in [the release's provider lock](../apps/supervisor/src/provider-lock.ts). If a later node uses another architecture, include both verified distributions and use an architecture-dispatching executable as the configured entry. Use a new claim and config version for each release.

```bash
PROVIDER_RUNTIMES='{}'
# Run the rest of this block only for the Codex example.
read -r -p 'Codex version from the deployed release lock: ' CODEX_VERSION
read -r -p 'Codex arm64 archive URL from the lock: ' CODEX_ARM_URL
read -r -p 'Codex arm64 SHA-256 from the lock: ' CODEX_ARM_SHA
CODEX_STAGE=$(mktemp -d)
CODEX_RUNTIME_DIR="$CODEX_STAGE/runtime"
install -d -m 0755 "$CODEX_RUNTIME_DIR"
curl -fsSL "$CODEX_ARM_URL" -o "$CODEX_STAGE/codex.tar.gz" &&
  printf '%s  %s\n' "$CODEX_ARM_SHA" "$CODEX_STAGE/codex.tar.gz" | sha256sum -c - &&
  tar -xzf "$CODEX_STAGE/codex.tar.gz" -C "$CODEX_RUNTIME_DIR" &&
  test -x "$CODEX_RUNTIME_DIR/bin/codex"
```

After the checksum and executable checks pass, seed the claim and verify the entry as an unprivileged user.

```bash
CLAIM="codex-runtime-${CODEX_VERSION//./-}"
kubectl apply -f - <<YAML
apiVersion: v1
kind: PersistentVolumeClaim
metadata: {name: $CLAIM, namespace: ownbot-sandboxes}
spec:
  storageClassName: ownbot-longhorn
  accessModes: [ReadWriteMany]
  resources: {requests: {storage: 2Gi}}
---
apiVersion: v1
kind: Pod
metadata: {name: seed-codex-runtime, namespace: ownbot-sandboxes}
spec:
  automountServiceAccountToken: false
  restartPolicy: Never
  nodeSelector: {kubernetes.io/hostname: oracle}
  containers:
    - name: seed
      image: busybox:1.37.0
      command: [sleep, "3600"]
      volumeMounts: [{name: runtime, mountPath: /runtime}]
  volumes:
    - name: runtime
      persistentVolumeClaim: {claimName: $CLAIM}
YAML
kubectl -n ownbot-sandboxes wait pod/seed-codex-runtime --for=condition=Ready --timeout=300s
tar -C "$CODEX_RUNTIME_DIR" -cf - . |
  kubectl -n ownbot-sandboxes exec -i seed-codex-runtime -- tar -xf - -C /runtime
kubectl -n ownbot-sandboxes exec seed-codex-runtime -- su -s /bin/sh nobody -c 'test -x /runtime/bin/codex'
kubectl -n ownbot-sandboxes delete pod seed-codex-runtime
kubectl -n ownbot-sandboxes get pvc "$CLAIM"
rm -rf -- "$CODEX_STAGE"
# Run from a checkout of the deployed release with dependencies installed.
PROVIDER_RUNTIMES=$(node --experimental-transform-types apps/supervisor/src/kubernetes-provider-runtimes.ts "codex=$CLAIM@$CODEX_VERSION")
```

## 6. Provision Postgres, deploy and sign in

For an existing Compose installation, follow [Move from Compose](self-host-kubernetes.md#move-from-compose). Prepare the database and site below, apply the overlay with workloads at zero replicas, and let the migration command load the dump before running production migrations.

### Choose the application database

Both choices give OwnBot a PostgreSQL database separate from k3s's own datastore. Use a dedicated database and role with ownership of that database, pgvector enabled, and direct or session-capable connections. Use a shared private S3-compatible artifact bucket reachable by the API and worker.

Prepare private directories on Contabo. These commands assume a fresh deployment. Retain and reuse the original secret material for recovery.

```bash
umask 077
PRIVATE="$HOME/.config/ownbot-k8s"
OVERLAY="$HOME/ownbot-k8s"
BACKUPS="$HOME/ownbot-backups"
install -d -m 0700 "$PRIVATE" "$OVERLAY/site/base" "$BACKUPS"
test -w "$PRIVATE" && test -w "$OVERLAY/site" && test -w "$BACKUPS"
```

For **managed Postgres**, enable pgvector using the provider's administrative role and require TLS verification. Give the OwnBot role ownership of its database. Allow database ingress from Contabo and any node that may run an ops maintenance Job, using your provider's private network or narrowly scoped endpoint rules. Save the application connection URI in `$PRIVATE/database-url` with the password URL-encoded. For a publicly trusted CA, use `sslmode=verify-full&sslrootcert=/etc/ssl/certs/ca-certificates.crt`. For a private CA, make its certificate available to the app and maintenance containers at the path in `sslrootcert`. Use a secure file editor or a masked prompt.

```bash
read -r -s -p 'Managed DATABASE_URL: ' DATABASE_URL; printf '\n'
printf '%s\n' "$DATABASE_URL" > "$PRIVATE/database-url"
unset DATABASE_URL
test -s "$PRIVATE/database-url"
```

For **bundled Postgres**, run the following on Contabo instead. This example uses the same digest-pinned pgvector image as the ops backup client. The existing Compose initializer creates the application role and enables pgvector on an empty claim. A failure of Contabo still takes the database offline.

```bash
PG_IMAGE=$(PYTHONPATH=infra/kubernetes:infra/updater:infra/compose python3 -B -c 'from ops import POSTGRES_IMAGE; print(POSTGRES_IMAGE)')
PG_ADMIN_PASSWORD=$(openssl rand -hex 32)
PG_APP_PASSWORD=$(openssl rand -hex 32)
printf 'POSTGRES_PASSWORD=%s\nOWNBOT_DB_PASSWORD=%s\n' "$PG_ADMIN_PASSWORD" "$PG_APP_PASSWORD" \
  > "$PRIVATE/postgres.env"
printf 'postgresql://ownbot:%s@ownbot-postgres.ownbot.svc:5432/ownbot\n' "$PG_APP_PASSWORD" \
  > "$PRIVATE/database-url"
unset PG_ADMIN_PASSWORD PG_APP_PASSWORD
kubectl -n ownbot create secret generic ownbot-postgres --from-env-file="$PRIVATE/postgres.env"
kubectl -n ownbot create configmap ownbot-postgres-init \
  --from-file=10-ownbot.sh=apps/server/production/init-postgres.sh
kubectl apply -f - <<YAML
apiVersion: v1
kind: Service
metadata: {name: ownbot-postgres, namespace: ownbot}
spec:
  selector: {app: ownbot-postgres}
  ports: [{port: 5432}]
---
apiVersion: apps/v1
kind: StatefulSet
metadata: {name: ownbot-postgres, namespace: ownbot}
spec:
  serviceName: ownbot-postgres
  replicas: 1
  selector: {matchLabels: {app: ownbot-postgres}}
  template:
    metadata: {labels: {app: ownbot-postgres}}
    spec:
      automountServiceAccountToken: false
      nodeSelector: {ownbot.io/role: control-plane, kubernetes.io/arch: amd64}
      containers:
        - name: postgres
          image: $PG_IMAGE
          envFrom: [{secretRef: {name: ownbot-postgres}}]
          env:
            - {name: POSTGRES_DB, value: ownbot}
            - {name: PGDATA, value: /var/lib/postgresql/data/pgdata}
          readinessProbe:
            exec: {command: [pg_isready, -h, 127.0.0.1, -d, ownbot]}
          volumeMounts:
            - {name: pgdata, mountPath: /var/lib/postgresql/data}
            - {name: init, mountPath: /docker-entrypoint-initdb.d}
      volumes:
        - name: init
          configMap: {name: ownbot-postgres-init, defaultMode: 0755}
  volumeClaimTemplates:
    - metadata: {name: pgdata}
      spec:
        storageClassName: ownbot-longhorn
        accessModes: [ReadWriteOnce]
        resources: {requests: {storage: 20Gi}}
YAML
kubectl -n ownbot rollout status statefulset/ownbot-postgres --timeout=300s
kubectl -n ownbot exec ownbot-postgres-0 -- psql -U postgres -d ownbot -Atc \
  "select extversion from pg_extension where extname = 'vector'"
```

### Create the site secrets and overlay

The example uses Google OAuth. Create the client and register `https://YOUR_HOST/api/auth/callback/google`. For another identity provider use [its matching settings and callback](self-hosting.md#configure-sign-in). Use the verified email of the intended owner.

```bash
read -r -p 'OwnBot hostname (the A record): ' OWNBOT_HOST
read -r -p 'Verified owner email: ' OWNER_EMAIL
read -r -p 'S3 endpoint (HTTPS): ' S3_ENDPOINT
read -r -p 'S3 region: ' S3_REGION
read -r -p 'S3 bucket: ' S3_BUCKET
read -r -p 'Google OAuth client ID: ' OAUTH_ID
read -r -s -p 'Google OAuth client secret: ' OAUTH_SECRET; printf '\n'
read -r -s -p 'S3 access key ID: ' S3_ACCESS_KEY; printf '\n'
read -r -s -p 'S3 secret access key: ' S3_SECRET_KEY; printf '\n'
{
  printf 'DATABASE_URL=%s\n' "$(cat "$PRIVATE/database-url")"
  printf 'GOOGLE_OAUTH_CLIENT_ID=%s\nGOOGLE_OAUTH_CLIENT_SECRET=%s\n' "$OAUTH_ID" "$OAUTH_SECRET"
  printf 'S3_ACCESS_KEY_ID=%s\nS3_SECRET_ACCESS_KEY=%s\n' "$S3_ACCESS_KEY" "$S3_SECRET_KEY"
  for key in BETTER_AUTH_SECRET OWNBOT_SECRETS_KEY KUBERNETES_SANDBOX_MASTER_KEY SANDBOX_SCREEN_KEY MODEL_GATEWAY_KEY; do
    printf '%s=%s\n' "$key" "$(openssl rand -hex 32)"
  done
} > "$PRIVATE/ownbot-secrets.env"
unset OAUTH_ID OAUTH_SECRET S3_ACCESS_KEY S3_SECRET_KEY
kubectl -n ownbot create secret generic ownbot-secrets --from-env-file="$PRIVATE/ownbot-secrets.env"
kubectl -n ownbot get secret ownbot-secrets
```

The overlay needs the Kubernetes edge Deployment, Service, edge and API NetworkPolicies, and an edge image that supports `OWNBOT_EDGE_UPSTREAM=kubernetes`. Use a checkout with the edge feature. With a K3 checkout, the commands below read the manifests from the local `feat/k8s-edge` ref while leaving the worktree alone. Select a release image containing the edge feature in either case.

```bash
cp infra/kubernetes/{namespaces,rbac,runtimeclass,workloads}.yaml "$OVERLAY/site/base/"
if [[ -f infra/kubernetes/edge.yaml ]]; then
  cp infra/kubernetes/{edge,network-policies}.yaml "$OVERLAY/site/base/"
else
  git show feat/k8s-edge:infra/kubernetes/edge.yaml > "$OVERLAY/site/base/edge.yaml"
  git show feat/k8s-edge:infra/kubernetes/network-policies.yaml > "$OVERLAY/site/base/network-policies.yaml"
fi
cat > "$OVERLAY/site/base/kustomization.yaml" <<'YAML'
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources: [namespaces.yaml, rbac.yaml, runtimeclass.yaml, network-policies.yaml, workloads.yaml, edge.yaml]
YAML
kubectl kustomize "$OVERLAY/site/base" >/dev/null
```

Put the site configuration in the overlay. The storage class is shared by API and worker. The node firewall verification in step 5 is required before setting the isolation flag. This example uses S3 virtual-host addressing. Set `S3_PATH_STYLE=true` for a backend that requires path-style addressing.

```bash
: "${EXCLUDED_CIDRS:?Set and verify all node and network exclusions in step 5}"
PROVIDER_RUNTIMES=${PROVIDER_RUNTIMES:-'{}'}
cat > "$OVERLAY/site/site.env" <<CONF
NODE_ENV=production
OWNBOT_HOST=$OWNBOT_HOST
OWNBOT_EDGE_PROXY=direct
OWNBOT_PUBLIC_URL=https://$OWNBOT_HOST
BETTER_AUTH_URL=https://$OWNBOT_HOST
INITIAL_ADMIN_EMAILS=$OWNER_EMAIL
OWNBOT_SINGLE_USER=false
OWNBOT_COMPUTER_API_URL=http://ownbot-api.ownbot.svc:3000
SANDBOX_SCREEN_ORIGIN=https://$OWNBOT_HOST
ARTIFACT_STORE=s3
S3_ENDPOINT=$S3_ENDPOINT
S3_REGION=$S3_REGION
S3_BUCKET=$S3_BUCKET
SANDBOX_PROVIDER=kubernetes
SANDBOX_DEPLOYMENT=ownbot
SANDBOX_COMPUTER_MODE=private
KUBERNETES_SANDBOX_SCREEN=true
KUBERNETES_SANDBOX_OWNER_RUNTIME=runsc
KUBERNETES_SANDBOX_MEMBER_RUNTIME=runsc
KUBERNETES_SANDBOX_STORAGE_CLASS=ownbot-longhorn
KUBERNETES_SANDBOX_EXCLUDED_CIDRS=$EXCLUDED_CIDRS
KUBERNETES_SANDBOX_NODE_EGRESS_ISOLATED=true
KUBERNETES_SANDBOX_PROVIDER_RUNTIMES=$PROVIDER_RUNTIMES
KUBERNETES_SANDBOX_COMPUTER_IMAGE=ownbot-agent-computer:configure
KUBERNETES_SANDBOX_PROXY_IMAGE=ownbot-egress-proxy:configure
CONF
cat > "$OVERLAY/site/kustomization.yaml" <<'YAML'
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources: [base]
generatorOptions:
  disableNameSuffixHash: true
configMapGenerator:
  - name: ownbot-config
    namespace: ownbot
    envs: [site.env]
patches:
  - target: {kind: Deployment, name: 'ownbot-(api|worker|model-gateway|edge)', namespace: ownbot}
    patch: |-
      - op: add
        path: /spec/template/spec/nodeSelector
        value: {ownbot.io/role: control-plane, kubernetes.io/arch: amd64}
  - target: {kind: Deployment, name: ownbot-edge, namespace: ownbot}
    patch: |-
      - op: replace
        path: /spec/template/spec/containers/0/name
        value: edge
  - target: {kind: Service, name: ownbot-edge, namespace: ownbot}
    patch: |-
      - op: add
        path: /metadata/labels
        value: {svccontroller.k3s.cattle.io/lbpool: ownbot-edge}
  - target: {kind: PersistentVolumeClaim, name: ownbot-edge-data, namespace: ownbot}
    patch: |-
      - op: add
        path: /spec/storageClassName
        value: ownbot-longhorn
  - target: {kind: RuntimeClass, name: gvisor}
    patch: |-
      - op: add
        path: /scheduling/nodeSelector/ownbot.io~1computers
        value: "true"
YAML
kubectl kustomize "$OVERLAY/site" >/dev/null
```

The edge container name must be `edge` for `ops.py`. ServiceLB selects Contabo, and `externalTrafficPolicy: Local` requires a Ready edge pod there. Keep `node-external-ip` unset. Public DNS points to Contabo's public IP even when the Service reports its private tunnel IP. [K3s ServiceLB](https://docs.k3s.io/networking/networking-services#service-load-balancer)

If enabling the optional model gateway, create both RWX claims before scaling the gateway. Populate them through an operator-only workload with the provider files readable and writable by UID 1000. Keep the gateway stopped while staging credentials. Use [the gateway provisioning instructions](self-host-kubernetes.md#provide-cli-runtimes-and-credentials) for the TLS files, CA and shared settings.

```bash
for provider in claude codex; do
  kubectl apply -f - <<YAML
apiVersion: v1
kind: PersistentVolumeClaim
metadata: {name: ownbot-gateway-$provider, namespace: ownbot}
spec:
  storageClassName: ownbot-longhorn
  accessModes: [ReadWriteMany]
  resources: {requests: {storage: 2Gi}}
YAML
done
# Use paths to a keypair for ownbot-model-gateway.ownbot.svc and its issuing CA.
kubectl -n ownbot create secret tls ownbot-gateway-tls --cert="$GATEWAY_CERT" --key="$GATEWAY_KEY"
kubectl -n ownbot create configmap ownbot-gateway-ca --from-file=ca.crt="$GATEWAY_CA"
cat >> "$OVERLAY/site/site.env" <<'CONF'
MODEL_GATEWAY_ENABLED=true
MODEL_GATEWAY_URL=https://ownbot-model-gateway.ownbot.svc:4443
MODEL_GATEWAY_CA_FILE=/run/ownbot-gateway-ca/ca.crt
CONF
cat >> "$OVERLAY/site/kustomization.yaml" <<'YAML'
  - target: {kind: Deployment, name: ownbot-model-gateway, namespace: ownbot}
    patch: |-
      - op: replace
        path: /spec/replicas
        value: 1
YAML
kubectl -n ownbot get pvc ownbot-gateway-claude ownbot-gateway-codex
kubectl -n ownbot get secret ownbot-gateway-tls
kubectl kustomize "$OVERLAY/site" >/dev/null
```

### Pin the release and run migrations

Select a published release with multi-platform image indexes containing `linux/amd64` and `linux/arm64`. Inspect the digest-qualified refs with `docker buildx imagetools inspect IMAGE@sha256:DIGEST` from a workstation with Buildx or an equivalent registry client. This covers the app image used by maintenance Jobs as well as the sandbox images on Oracle. See [release image verification](releasing.md#check-the-publish-run).

`ops.py update` needs running API and worker Deployments at a known-good release to check pins, drain, and back up. Bootstrap a fresh site from the first release manifest, run the migration Job, and then apply the overlay. Start with a database reachable from the migration Job on Contabo and from future ops Jobs on either node. For managed Postgres, a successful migration verifies that pgvector, database privileges and TLS are usable from the app image.

```bash
read -r -p 'Initial published OwnBot release tag: ' RELEASE
cp infra/kubernetes/ops-image-fields.yaml "$OVERLAY/"
APP_IMAGE=$(PYTHONPATH=infra/updater:infra/compose python3 -B - "$OVERLAY" "$RELEASE" <<'PY'
import json
from pathlib import Path
import sys
from release import SERVICES, fetch, verify_images

overlay, version = sys.argv[1:]
release = fetch(version)
verify_images(release)
images = []
for service in SERVICES:
    repo, digest = release.image(service).split("@")
    images.append({"name": f"ownbot-{service}", "newName": repo, "digest": digest})
kustomization = {
    "apiVersion": "kustomize.config.k8s.io/v1beta1",
    "kind": "Kustomization",
    "resources": ["site"],
    "configurations": ["ops-image-fields.yaml"],
    "images": images,
}
with (Path(overlay) / "kustomization.yaml").open("x") as out:
    json.dump(kustomization, out, indent=2)
    out.write("\n")
print(release.image("app"))
PY
)
kubectl kustomize "$OVERLAY" >/dev/null
kubectl apply --dry-run=server -k "$OVERLAY"
kubectl apply -f - <<YAML
apiVersion: batch/v1
kind: Job
metadata: {name: ownbot-migrate, namespace: ownbot}
spec:
  backoffLimit: 0
  template:
    spec:
      restartPolicy: Never
      automountServiceAccountToken: false
      nodeSelector: {ownbot.io/role: control-plane, kubernetes.io/arch: amd64}
      containers:
        - name: migrate
          image: $APP_IMAGE
          command: [node, packages/db/src/migrate-production.ts]
          env:
            - name: DATABASE_URL
              valueFrom:
                secretKeyRef: {name: ownbot-secrets, key: DATABASE_URL}
YAML
kubectl -n ownbot wait job/ownbot-migrate --for=condition=Complete --timeout=900s
kubectl -n ownbot delete job ownbot-migrate
```

After the migration completes, apply the overlay and check the rollouts. Confirm that the edge is on Contabo and its certificate claim is bound. If enabled, check the gateway rollout too.

```bash
kubectl apply -k "$OVERLAY"
kubectl -n ownbot rollout status deployment/ownbot-api --timeout=300s
kubectl -n ownbot rollout status deployment/ownbot-worker --timeout=300s
kubectl -n ownbot rollout status deployment/ownbot-edge --timeout=300s
kubectl -n ownbot get pods,svc,pvc -o wide
kubectl -n kube-system get pods -o wide | grep svclb-ownbot-edge
python3 -B infra/kubernetes/ops.py --overlay "$OVERLAY" check "$RELEASE"
```

From a client outside the cluster, wait for DNS and TLS and check public health with `curl -fsS "https://$OWNBOT_HOST/health"`. Expect healthy API and database status. Open the same HTTPS URL and sign in with the verified email in `INITIAL_ADMIN_EMAILS`. Confirm owner access in **Settings**, send a chat and check live streaming. Start one computer and inspect `kubectl -n ownbot-sandboxes get pods -o wide` from Contabo. Its computer pod should run on Oracle. If using CLI, screen or desktop features, verify one real session on Ampere before inviting members.

For an existing deployment, choose the next published compatible tag and use the update procedure below. Keep the same overlay and privately retain its operator state.

## 7. Back up, update and maintain the cluster

### Back up and update with ops.py

Run from the Contabo checkout using the same operator kubeconfig. Install `age`, put your public recipients in a file, and keep the private identity separately. Quiesce writes to the claims being backed up, including computers and the gateway credential writer if enabled. Follow the [backup and restore procedure](self-host-kubernetes.md#back-up-and-update) for maintenance mode, independent backups and restoration.

```bash
export OWNBOT_BACKUP_AGE_RECIPIENTS_FILE="$PRIVATE/backup-recipients.txt"
test -s "$OWNBOT_BACKUP_AGE_RECIPIENTS_FILE"
python3 -B infra/kubernetes/ops.py --overlay "$OVERLAY" backup \
  --backup-dir "$BACKUPS" --include-workspaces
read -r -p 'Completed snapshot directory printed by ops.py: ' SNAPSHOT
(cd "$SNAPSHOT" && sha256sum -c SHA256SUMS)
```

Copy verified, encrypted snapshots off Contabo. Keep separate backups of the site overlay, Kubernetes Secrets, S3 data, provider runtime and direct home claims, Team shares and the k3s SQLite datastore with its server token. Longhorn replicas alone do not provide point-in-time recovery. [K3s datastore backup and restore](https://docs.k3s.io/datastore/backup-restore)

```bash
read -r -p 'Next published OwnBot release tag: ' NEXT_RELEASE
python3 -B infra/kubernetes/ops.py --overlay "$OVERLAY" check "$NEXT_RELEASE"
python3 -B infra/kubernetes/ops.py --overlay "$OVERLAY" update "$NEXT_RELEASE" \
  --backup-dir "$BACKUPS" --include-workspaces
kubectl -n ownbot get deploy,pods -o wide
curl -fsS "https://$OWNBOT_HOST/health"
```

The update handles the run drain, backup, migrations and digest switch. Stop computers gracefully before the update if they need to switch images together. An image rollback leaves applied migrations in place. Use the linked recovery procedure if the update reports an interrupted switch.

### Add an agent

1. Reserve a unique WireGuard IP and a public endpoint, extend the cloud and host firewall rules, and give each node a WireGuard peer entry with the new peer's /32. Use a full mesh with the VXLAN setup in this guide. Verify `ping -c 3 NEW_WG_IP` and `sudo wg show wg0` on each existing host.
2. Quiesce active computers. Add every new node address and LAN range to both the host guard and the overlay's `KUBERNETES_SANDBOX_EXCLUDED_CIDRS` before the agent joins. Reload the host guard with `sudo systemctl restart ownbot-host-guard` on each existing node, apply the overlay, and run `kubectl -n ownbot rollout restart deployment/ownbot-api deployment/ownbot-worker`. Verify both rollouts with `kubectl -n ownbot rollout status deployment/ownbot-api` and `kubectl -n ownbot rollout status deployment/ownbot-worker`. Recreate stopped computers and their per-computer NetworkPolicies as described in the [network boundary procedure](self-host-kubernetes.md#enforce-the-network-boundary).
3. Repeat the agent host commands from steps 1–5 using the same k3s pin, Flannel interface and agent credential, with a unique node name and IP. Verify the new node's readiness, host isolation, release images and Longhorn mounts on its architecture. For the gVisor probe, use a copy of the base RuntimeClass under a temporary name and target the new hostname. After those checks, label the node with `kubectl label node NEW_NODE ownbot.io/role=compute ownbot.io/runsc=true ownbot.io/computers=true --overwrite` and verify with `kubectl get nodes -o wide -L kubernetes.io/arch,ownbot.io/computers`.

### Drain an agent

Cordon Oracle first, finish active runs, and stop the computers using OwnBot so their checkpoints and PVCs are handled through the provider. Related bare pods should be stopped through the same workflow. With only one eligible computer node, computers cannot start again until Oracle is available or another verified computer node is enabled.

```bash
kubectl cordon oracle
kubectl -n ownbot-sandboxes get pods -o wide --field-selector spec.nodeName=oracle
kubectl -n longhorn-system get volumes.longhorn.io
kubectl drain oracle --ignore-daemonsets --delete-emptydir-data
kubectl get node oracle
```

Check Longhorn disk and replica health before shutting down. A two-replica volume may run degraded during maintenance. If Longhorn blocks the drain, restore healthy replicas or add storage capacity before proceeding. If an unmanaged sandbox pod blocks it, stop the owning computer through OwnBot. Draining Contabo interrupts the pinned edge, API, worker, and bundled database. Schedule an outage and verify recovery before reopening traffic.

After maintenance, check WireGuard and the node, then uncordon and wait for storage health before resuming computers.

```bash
kubectl wait node/oracle --for=condition=Ready --timeout=180s
kubectl uncordon oracle
kubectl -n longhorn-system get volumes.longhorn.io
kubectl get nodes -o wide
```

### Recover from a tunnel outage

A tunnel outage can cut Oracle off from the API and kubelet control traffic and sever computer-to-proxy traffic across the nodes. Expect failed or stalled runs, desktop sessions and provisioning on Oracle, followed by a node readiness failure. Longhorn replication can degrade, RWO volumes may stay attached, and RWX mounts can stall if the share manager or backing storage is on the other side of the link. A healthy HTTPS edge on Contabo can coexist with a failed computer path. A Contabo failure also takes the sole control plane and edge offline.

Check the peer handshake and path from both hosts, then inspect node readiness, storage and sandbox pods from Contabo.

```bash
sudo wg show wg0
ping -c 3 "$PEER_WG"
kubectl get nodes -o wide
kubectl -n ownbot-sandboxes get pods -o wide
kubectl -n longhorn-system get volumes.longhorn.io,sharemanagers.longhorn.io
```

Restore reachability and wait for Kubernetes and Longhorn to settle. Avoid forcing volume detaches while the isolated node might still be writing. Once the nodes and storage are healthy, stop and restart affected computers through OwnBot and verify a fresh run.
