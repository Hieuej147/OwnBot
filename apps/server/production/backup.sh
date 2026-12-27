#!/usr/bin/env bash
set -euo pipefail
umask 077

phase=configuration
raw=
staging=
resume=()
drain_owner=
drain_pid=
drain_command=(node apps/server/src/scripts/host-drain.ts)
resume_services() {
  if ((${#resume[@]})); then
    "${stack[@]}" start --wait --wait-timeout 240 "${resume[@]}" || return
    resume=()
  fi
}
cleanup() {
  local status=$?
  if [[ -n "$drain_pid" ]]; then
    kill "$drain_pid" 2>/dev/null || true
    wait "$drain_pid" 2>/dev/null || true
  fi
  if ! resume_services; then
    printf '%s\n' 'Could not restart OwnBot services after backup.' >&2
    status=1
  fi
  if [[ -n "$drain_owner" ]] && ! "${compose[@]}" exec -T worker "${drain_command[@]}" end --owner "$drain_owner" &&
    ! "${compose[@]}" run --rm --no-deps --pull never -T worker "${drain_command[@]}" end --owner "$drain_owner"; then
    printf '%s\n' 'Could not clear the OwnBot backup drain. It will expire automatically.' >&2
    if ((status == 0)); then phase='drain cleanup'; status=1; fi
  fi
  [[ -z "$raw" || "$raw" == "$staging" ]] || rm -rf -- "$raw" || status=1
  [[ -z "$staging" ]] || rm -rf -- "$staging" || status=1
  if ((status)); then
    printf 'OwnBot backup failed during %s (exit %d).\n' "$phase" "$status" >&2
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Docker diagnostics may contain deployment details. Failure messages name the operation.
docker() { command docker "$@" 2>/dev/null; }

quiesce=false
if [[ ${1:-} == --quiesce ]]; then
  quiesce=true
  shift
fi
if [[ $# -gt 1 || ${1:-${OWNBOT_BACKUP_DIR:-}} != /* ]]; then
  printf '%s\n' 'Usage: bash apps/server/production/backup.sh [--quiesce] [/absolute/backup/directory]' >&2
  exit 2
fi
target=${1:-$OWNBOT_BACKUP_DIR}

scripts=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
source "$scripts/backup-policy.sh"
read_backup_settings
root=$(cd -- "$scripts/../../.." && pwd)
project=ownbot-production
compose=(docker compose --project-name "$project" --env-file "$root/infra/compose/.env"
  -f "$root/infra/compose/docker-compose.prod.yml")
stack=("${compose[@]}")

if [[ -n "$recipients" ]]; then
  command -v age >/dev/null && age --encrypt --recipients-file "$recipients" </dev/null >/dev/null 2>&1 || {
    printf '%s\n' 'Backup needs age and a valid public recipients file.' >&2; exit 1;
  }
fi
if [[ -n "$remote" ]] && ! command -v rclone >/dev/null; then
  printf '%s\n' 'Offsite backup needs rclone.' >&2
  exit 1
fi
if [[ -n "$mount" ]]; then
  if ! mountpoint -q -- "$mount" || ! mount_path=$(realpath -e -- "$mount") || ! target_path=$(realpath -m -- "$target") ||
    [[ "$target_path" != "$mount_path" && "$target_path" != "$mount_path/"* ]]; then
    printf '%s\n' 'Backup destination must be on the configured mounted disk.' >&2
    exit 1
  fi
fi
mkdir -p -- "$target"
destination=$(cd -- "$target" && pwd -P)
phase=locking
exec 8>"$root/infra/compose/.env.backup.lock"
flock -w 30 8 || { printf '%s\n' 'Could not acquire the deployment backup lock.' >&2; exit 1; }
exec 9>"$destination/.backup.lock"
flock -n 9 || { printf '%s\n' 'Another OwnBot backup is in progress.' >&2; exit 1; }

phase='service quiescence'
running_services() {
  # Keep the object store reachable for the encrypted snapshot upload, and WAL archiving running.
  docker container ls --filter "label=com.docker.compose.project=$project" --format '{{.Label "com.docker.compose.service"}}' |
    awk '$0 != "garage" && $0 != "pitr" && !seen[$0]++'
}
running=$(running_services)
if $quiesce; then
  if [[ $'\n'$running$'\n' != *$'\n'postgres$'\n'* ]]; then
    printf '%s\n' 'Postgres must be running for a scheduled backup.' >&2
    exit 1
  fi
  active=()
  while IFS= read -r service; do
    case "$service" in
      caddy|api|worker|api-discovery) active+=("$service") ;;
      supervisor)
        active+=("$service")
        stack+=(-f "$root/infra/compose/docker-compose.computers.yml")
        ;;
      model-gateway) active+=("$service") ;;
      postgres|'') ;;
      *) printf '%s\n' 'An unexpected Compose service is running.' >&2; exit 1 ;;
    esac
  done < <(printf '%s\n' "$running")
  # The updater owns the drain across this backup and the release switch.
  if [[ ${OWNBOT_PRE_UPDATE_BACKUP:-} != 1 ]]; then
    phase='worker drain'
    drain_mode=(exec -T)
    if [[ $'\n'$running$'\n' != *$'\n'worker$'\n'* ]]; then
      drain_mode=(run --rm --no-deps --pull never -T)
    fi
    read -r drain_owner </proc/sys/kernel/random/uuid
    # Wait on a child so the signal traps can run while the CLI is polling.
    (exec "${compose[@]}" "${drain_mode[@]}" worker "${drain_command[@]}" begin --owner "$drain_owner" --reason backup --wait 1800 2>/dev/null) &
    drain_pid=$!
    drain_result=0
    wait "$drain_pid" || drain_result=$?
    drain_pid=
    case "$drain_result" in
      0) ;;
      3)
        drain_status=$("${compose[@]}" "${drain_mode[@]}" worker "${drain_command[@]}" status) || drain_status=
        if [[ "$drain_status" =~ \"running\":([0-9]+) ]]; then
          printf 'Backup wait elapsed. Interrupting %s running run(s) for backup.\n' "${BASH_REMATCH[1]}"
        else
          printf '%s\n' 'Backup wait elapsed. Proceeding with backup while runs may still be active.'
        fi ;;
      4) printf '%s\n' 'The worker cannot wait for running work. Continuing with the backup.' ;;
      1|126|127)
        drain_owner=
        printf '%s\n' 'The running release or worker cannot wait for running work. Continuing with the backup.' ;;
      5)
        printf '%s\n' 'Another operation owns the host drain.' >&2
        exit 1 ;;
      *)
        printf '%s\n' 'Could not wait for running work. Continuing with the backup.' >&2 ;;
    esac
  fi
  phase='service quiescence'
  if ((${#active[@]})); then
    resume=("${active[@]}")
    "${stack[@]}" stop "${resume[@]}"
  fi
  bot_ids=$(docker container ls --filter label=ownbot.deployment=production --format '{{.ID}}')
  if [[ -n "$bot_ids" ]]; then
    mapfile -t bots < <(printf '%s\n' "$bot_ids")
    docker stop "${bots[@]}" >/dev/null
  fi
  running=$(running_services)
fi
computers=$(docker container ls --filter label=ownbot.deployment=production --format '{{.Names}}')
provider_operations=$(docker container ls --filter name='^/ownbot-production-provider-' --format '{{.Names}}')
if [[ "$running" != postgres || -n "$computers" || -n "$provider_operations" ]]; then
  printf '%s\n' 'Stop OwnBot services and their computer, proxy and provider containers before backup. Leave postgres running.' >&2
  exit 1
fi

phase='Postgres dump'
postgres=$("${compose[@]}" ps -q postgres)
archive_image=$(docker container inspect --format '{{.Image}}' "$postgres")
staging=$(mktemp -d -- "$destination/.backup.XXXXXXXX")
raw=$staging
if [[ -n "$recipients" ]]; then
  mkdir -p -- "$root/data"
  raw=$(mktemp -d -- "$root/data/.backup.XXXXXXXX")
fi
mkdir -- "$raw/volumes"

"${compose[@]}" exec -T postgres pg_dump -U postgres -d ownbot --format=custom --exclude-table-data=public.host_drain > "$raw/postgres.dump"
"${compose[@]}" exec -T postgres pg_restore --list < "$raw/postgres.dump" >/dev/null

phase='volume archive'
managed=$(docker volume ls --filter label=ownbot.deployment=production --format '{{.Name}}')
service_volumes=$(docker volume ls --filter "label=com.docker.compose.project=$project" --format '{{.Name}}')
while IFS= read -r volume; do
  case "$volume" in
    "$project"_artifacts|"$project"_caddy_data|"$project"_supervisor_state|"$project"_model_gateway_accounts) ;;
    "$project"-*|ownbot-ph-*) ;;
    *) continue ;;
  esac
  # A volume name can appear in both queries. Store exactly one archive and its labels.
  archive="$raw/volumes/$volume.tgz"
  labels="$raw/volumes/$volume.labels"
  [[ ! -f "$archive" ]] || continue
  docker volume inspect --format '{{range $key, $value := .Labels}}{{printf "%s=%s\n" $key $value}}{{end}}' "$volume" \
    > "$labels"
  if [[ "$volume" == ownbot-ph-* ]] &&
    ! { grep -Fxq 'ownbot.deployment=production' "$labels" &&
      grep -Fxq 'ownbot.provider-volume=personal-home' "$labels"; }; then
    rm -- "$labels"
    continue
  fi
  docker run --rm --pull=never --network none --read-only --cap-drop ALL --cap-add DAC_OVERRIDE \
    --security-opt no-new-privileges --mount "type=volume,src=$volume,dst=/archive,readonly,volume-nocopy" \
    --entrypoint tar "$archive_image" --numeric-owner -C /archive -czf - . > "$archive"
  tar -tzf "$archive" >/dev/null 2>&1
done < <(printf '%s\n%s\n' "$managed" "$service_volumes")

phase='service restart'
resume_services
phase='local snapshot verification and publication'
(
  cd -- "$raw"
  shopt -s nullglob
  sha256sum -- postgres.dump volumes/*.tgz volumes/*.labels > SHA256SUMS
)
if [[ -n "$recipients" ]]; then
  if ! tar -C "$raw" -cf - postgres.dump volumes SHA256SUMS |
    age --encrypt --recipients-file "$recipients" --output "$staging/snapshot.tar.age" 2>/dev/null; then
    printf '%s\n' 'Could not encrypt the backup.' >&2
    exit 1
  fi
  (cd -- "$staging" && sha256sum -- snapshot.tar.age > SHA256SUMS)
  rm -rf -- "$raw"
  raw=
fi
stamp=$(date -u +%Y%m%dT%H%M%SZ)
suffix=${staging##*.}
current="ownbot-$stamp-$suffix"
backup="$destination/$current"
sync -f -- "$staging"
mv -T -- "$staging" "$backup"
staging=
raw=
sync -f -- "$destination"
printf 'Local backup complete: %s\n' "$current"

if [[ -n "$remote" ]]; then
  phase='offsite upload and verification'
  rclone_remote() { rclone --config "$rclone_config" "$@" 2>/dev/null; }
  offsite="$remote/$current"
  if ! rclone_remote copyto "$backup/snapshot.tar.age" "$offsite/snapshot.tar.age" >/dev/null ||
    ! rclone_remote check --download --one-way --include /snapshot.tar.age "$backup" "$offsite" >/dev/null ||
    ! rclone_remote copyto "$backup/SHA256SUMS" "$offsite/SHA256SUMS" >/dev/null; then
    printf '%s\n' 'Offsite upload or verification failed. The local backup is complete.' >&2
    exit 1
  fi
  printf '%s\n' 'Offsite backup verified.'
  phase='offsite retention'
  if ! listing=$(rclone_remote lsf --recursive --files-only --max-depth 2 "$remote"); then
    printf '%s\n' 'Could not list offsite backups for retention.' >&2
    exit 1
  fi
  remote_snapshots() {
    local item
    while IFS= read -r item; do
      if [[ "$item" == */SHA256SUMS ]]; then printf '%s\n' "${item%/SHA256SUMS}"; fi
    done < <(printf '%s\n' "$listing")
  }
  expired=$(remote_snapshots | expired_snapshots "$daily" "$weekly" "$current")
  while IFS= read -r old; do
    [[ -n "$old" ]] || continue
    rclone_remote purge "$remote/$old" >/dev/null || { printf '%s\n' 'Offsite retention failed.' >&2; exit 1; }
  done < <(printf '%s\n' "$expired")
fi

phase='local retention'
local_snapshots() {
  local entry
  for entry in "$destination"/ownbot-*; do
    if [[ -d "$entry" && ! -L "$entry" && -f "$entry/SHA256SUMS" && ! -L "$entry/SHA256SUMS" ]]; then
      printf '%s\n' "${entry##*/}"
    fi
  done
}
expired=$(local_snapshots | expired_snapshots "$daily" "$weekly" "$current")
while IFS= read -r old; do
  [[ -n "$old" ]] || continue
  rm -rf -- "$destination/$old"
done < <(printf '%s\n' "$expired")

phase='completion marker'
touch -- "$backup/.complete"
printf '%s\n' 'OwnBot backup completed successfully.'
