#!/usr/bin/env bash
# Prove point-in-time recovery end to end with disposable Garage and Postgres containers.
# Rows written before the target time must come back and rows written after it must not.
# Requires Docker and WAL-G from infra/compose/pitr/install-wal-g.sh (or OWNBOT_WALG_BINARY).
set -euo pipefail

fail() {
  printf 'PITR drill failed: %s\n' "$*" >&2
  [[ -n ${id:-} ]] && docker logs --tail 20 "$id-pitr" 2>&1 | sed 's/^/  pitr: /' >&2
  exit 1
}
log() { printf '%s\n' "$*"; }

here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
walg=${OWNBOT_WALG_BINARY:-$here/pitr/bin/wal-g}
[[ -x $walg ]] || fail "WAL-G is missing at $walg. Run infra/compose/pitr/install-wal-g.sh."
compose=$here/docker-compose.prod.yml
pg_image=$(grep -m1 -oE 'pgvector/pgvector:[^ ]+@sha256:[0-9a-f]{64}' "$compose")
garage_image=$(grep -m1 -oE 'dxflrs/garage:[^ ]+@sha256:[0-9a-f]{64}' "$compose")
# Production Postgres runs on runc. gVisor cannot reach Docker's embedded DNS on a user network.
runtime=runc

id=ownbot-pitr-drill-$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')
network=$id
containers=("$id-garage" "$id-pg" "$id-pitr" "$id-check")
volumes=("$id-garage" "$id-data" "$id-spool" "$id-restore")
cleanup() {
  docker rm -f "${containers[@]}" > /dev/null 2>&1 || true
  docker volume rm "${volumes[@]}" > /dev/null 2>&1 || true
  docker network rm "$network" > /dev/null 2>&1 || true
}
trap cleanup EXIT

# Poll a command until it succeeds or the attempts run out (one attempt per second).
await() {
  local attempts=$1 what=$2
  shift 2
  for (( i = 0; i < attempts; i++ )); do
    "$@" > /dev/null 2>&1 && return 0
    sleep 1
  done
  fail "timed out waiting for $what"
}

docker network create "$network" > /dev/null
for volume in "${volumes[@]}"; do docker volume create "$volume" > /dev/null; done

log 'Starting Garage.'
GARAGE_RPC_SECRET=$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n') docker run -d --name "$id-garage" --runtime "$runtime" \
  --network "$network" --env GARAGE_RPC_SECRET --read-only --cap-drop ALL --security-opt no-new-privileges \
  --mount "type=bind,source=$here/garage.toml,target=/etc/garage.toml,readonly" \
  --mount "type=volume,source=$id-garage,target=/var/lib/garage" \
  --entrypoint /garage "$garage_image" server --single-node > /dev/null
await 60 'Garage' docker exec "$id-garage" /garage status
# The single-node server applies its own layout, as in the production profile.
garage() { docker exec "$id-garage" /garage "$@" 2> /dev/null; }
garage bucket create ownbot-pitr > /dev/null
key=$(garage key create ownbot-pitr-drill)
garage bucket allow ownbot-pitr --read --write --key ownbot-pitr-drill > /dev/null
access_key=$(awk -F': *' '/^Key ID/ {print $2}' <<< "$key")
secret_key=$(awk -F': *' '/^Secret key/ {print $2}' <<< "$key")
[[ -n $access_key && -n $secret_key ]] || fail 'could not read the Garage key'

password=$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')
encryption_key=$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')
pitr_env=(
  --env PGHOST="$id-pg" --env PGUSER=postgres --env PGDATABASE=postgres --env PGPASSWORD="$password"
  --env WALG_S3_PREFIX=s3://ownbot-pitr/postgres --env AWS_ENDPOINT="http://$id-garage:3900" --env AWS_REGION=garage
  --env AWS_S3_FORCE_PATH_STYLE=true --env AWS_ACCESS_KEY_ID="$access_key" --env AWS_SECRET_ACCESS_KEY="$secret_key"
  --env WALG_LIBSODIUM_KEY="$encryption_key" --env WALG_COMPRESSION_METHOD=zstd
  --env WALG_DELTA_MAX_STEPS=6 --env WALG_DELTA_ORIGIN=LATEST_FULL --env OWNBOT_PITR_PUSH_SECONDS=1
)
pitr_mounts=(
  --mount "type=bind,source=$here/pitr/pitr.sh,target=/opt/ownbot-pitr/pitr.sh,readonly"
  --mount "type=bind,source=$walg,target=/opt/ownbot-pitr/wal-g,readonly"
)

log 'Starting Postgres with WAL archiving.'
docker run -d --name "$id-pg" --runtime "$runtime" --network "$network" --env POSTGRES_PASSWORD="$password" \
  --mount "type=volume,source=$id-data,target=/var/lib/postgresql/data" \
  --mount "type=volume,source=$id-spool,target=/var/lib/ownbot-wal-spool" \
  --mount "type=bind,source=$here/pitr/archive-wal.sh,target=/opt/ownbot-pitr/archive-wal.sh,readonly" \
  "$pg_image" postgres -c archive_mode=on -c 'archive_command=/opt/ownbot-pitr/archive-wal.sh %p %f' \
  -c archive_timeout=60 > /dev/null
sql() { docker exec -e PGPASSWORD="$password" "$id-pg" psql -h 127.0.0.1 -U postgres -d postgres -XAtqc "$1"; }
await 60 'Postgres' sql 'select 1'
sql "create table drill (phase text not null, at timestamptz not null default clock_timestamp())"
sql "insert into drill (phase) select 'before backup' from generate_series(1, 100)"

log 'Checking that a failed base backup is not recorded as a success.'
docker run -d --name "$id-pitr" --runtime "$runtime" --network "$network" --user 0 --cap-drop ALL --cap-add CHOWN \
  --cap-add SETUID --cap-add SETGID --security-opt no-new-privileges "${pitr_env[@]}" --env PGHOST=127.0.0.1 "${pitr_mounts[@]}" \
  --mount "type=volume,source=$id-data,target=/var/lib/postgresql/data,readonly" \
  --mount "type=volume,source=$id-spool,target=/var/lib/ownbot-wal-spool" \
  --entrypoint /opt/ownbot-pitr/pitr.sh "$pg_image" run > /dev/null
backup_failed() { docker logs "$id-pitr" 2>&1 | grep -q 'Base backup failed'; }
await 60 'the failed base backup' backup_failed
docker exec "$id-pitr" test ! -e /var/lib/ownbot-wal-spool/.backup-ok || fail 'a failed backup left a success marker'
docker rm -f "$id-pitr" > /dev/null

log 'Starting the pitr service and taking the first base backup.'
docker run -d --name "$id-pitr" --runtime "$runtime" --network "$network" --user 0 --cap-drop ALL \
  --cap-add CHOWN --cap-add SETUID --cap-add SETGID --security-opt no-new-privileges "${pitr_env[@]}" "${pitr_mounts[@]}" \
  --mount "type=volume,source=$id-data,target=/var/lib/postgresql/data,readonly" \
  --mount "type=volume,source=$id-spool,target=/var/lib/ownbot-wal-spool" \
  --entrypoint /opt/ownbot-pitr/pitr.sh "$pg_image" run > /dev/null
await 180 'the first base backup' docker exec "$id-pitr" test -f /var/lib/ownbot-wal-spool/.backup-ok
docker exec "$id-pitr" /opt/ownbot-pitr/pitr.sh health

sql "insert into drill (phase) select 'after backup' from generate_series(1, 50)"
target=$(sql "select to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00'")
sql 'select pg_sleep(1)' > /dev/null
sql "insert into drill (phase) select 'after target' from generate_series(1, 25)"
segment=$(sql 'select pg_walfile_name(pg_switch_wal())')
archived() { [[ $(sql "select last_archived_wal >= '$segment' from pg_stat_archiver") == t ]]; }
await 120 'WAL archiving' archived
spool_empty() { [[ -z $(docker exec "$id-pitr" find /var/lib/ownbot-wal-spool -maxdepth 1 -type f ! -name '.*' -print -quit) ]]; }
await 120 'WAL upload' spool_empty

log "Losing the database and restoring to $target."
docker rm -f "$id-pitr" "$id-pg" > /dev/null
docker run --rm --name "$id-pitr" --runtime "$runtime" --network "$network" --user 0 --cap-drop ALL \
  --cap-add CHOWN --cap-add SETUID --cap-add SETGID --security-opt no-new-privileges "${pitr_env[@]}" "${pitr_mounts[@]}" \
  --mount "type=volume,source=$id-restore,target=/var/lib/postgresql/data" \
  --entrypoint /opt/ownbot-pitr/pitr.sh "$pg_image" restore "$target"

docker run -d --name "$id-check" --runtime "$runtime" --network "$network" --env POSTGRES_PASSWORD="$password" \
  --mount "type=volume,source=$id-restore,target=/var/lib/postgresql/data" "$pg_image" > /dev/null
check() { docker exec "$id-check" psql -U postgres -d postgres -XAtqc "$1"; }
await 60 'the restored Postgres' check 'select 1'
counts=$(check "select string_agg(phase || '=' || n, ',' order by phase) from (select phase, count(*) n from drill group by phase) s")
[[ $counts == 'after backup=50,before backup=100' ]] || fail "unexpected rows after restore: $counts"
log "PITR drill passed: $counts, nothing after the target time."
