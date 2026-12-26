#!/usr/bin/env bash
# Point-in-time recovery for the production Postgres with WAL-G and an S3-compatible store.
#   run                 upload spooled WAL continuously and take scheduled base backups
#   backup [--full]     take one base backup now, then apply retention
#   health              fail when WAL waits to upload or the last base backup is stale
#   restore TARGET      restore an empty data directory to TARGET (a timestamp) or "latest"
set -euo pipefail

spool=/var/lib/ownbot-wal-spool
walg=/opt/ownbot-pitr/wal-g
export PGDATA=${PGDATA:-/var/lib/postgresql/data}
export WALG_LIBSODIUM_KEY_TRANSFORM=hex
backup_ok=$spool/.backup-ok
interval=$(( ${OWNBOT_PITR_BACKUP_HOURS:-24} * 3600 ))

fail() { printf '%s\n' "$*" >&2; exit 1; }
log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*"; }

# The container starts as root only to hand its writable volumes to the postgres user.
if (( EUID == 0 )); then
  [[ -d $spool ]] && chown postgres:postgres "$spool"
  if [[ ${1:-} == restore ]]; then chown postgres:postgres "$PGDATA"; fi
  exec gosu postgres "$0" "$@"
fi

require_settings() {
  local name
  for name in WALG_S3_PREFIX AWS_ENDPOINT AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY WALG_LIBSODIUM_KEY; do
    [[ -n ${!name:-} ]] || fail "Point-in-time recovery needs $name. See infra/compose/README.md."
  done
  [[ $WALG_LIBSODIUM_KEY =~ ^[0-9a-f]{64}$ ]] || fail 'OWNBOT_PITR_ENCRYPTION_KEY must be 64 lowercase hex characters.'
  [[ -x $walg ]] || fail 'Install WAL-G with infra/compose/pitr/install-wal-g.sh first.'
}

push_spool() {
  local file
  while IFS= read -r -d '' file; do
    "$walg" wal-push "$file" || return 1
    rm -f -- "$file"
  done < <(find "$spool" -maxdepth 1 -type f ! -name '.*' -print0 | sort -z)
}

take_backup() {
  local args=()
  [[ ${1:-} == --full ]] && args+=(--full)
  # Callers test this function in a condition, where errexit does not apply, so check each step.
  "$walg" backup-push "${args[@]}" "$PGDATA" || return 1
  date +%s > "$backup_ok.tmp" && mv -- "$backup_ok.tmp" "$backup_ok" || return 1
  "$walg" delete retain FULL "${OWNBOT_PITR_RETAIN_FULL:-4}" --confirm || return 1
}

run() {
  require_settings
  local last next_attempt=0 now
  while true; do
    push_spool || log 'WAL upload failed; retrying.'
    now=$(date +%s)
    last=0
    [[ -f $backup_ok ]] && last=$(<"$backup_ok")
    if (( now - last >= interval && now >= next_attempt )); then
      if take_backup; then log 'Base backup finished.'; else
        log 'Base backup failed; retrying in 10 minutes.'
        next_attempt=$(( now + 600 ))
      fi
    fi
    sleep "${OWNBOT_PITR_PUSH_SECONDS:-10}"
  done
}

health() {
  [[ -f $backup_ok ]] || fail 'No base backup has finished yet.'
  (( $(date +%s) - $(<"$backup_ok") < interval + 21600 )) || fail 'The last base backup is stale.'
  [[ -z $(find "$spool" -maxdepth 1 -type f ! -name '.*' -mmin +15 -print -quit) ]] || fail 'WAL has waited more than 15 minutes to upload.'
}

# The newest base backup that finished at or before the target time.
backup_before() {
  local target
  target=$(date -d "$1" +%s) || fail "Cannot read the target time: $1"
  "$walg" backup-list --detail --json | TARGET="$target" perl -MJSON::PP -MTime::Piece -e '
    my $best; my $best_time = -1;
    local $/; my $list = decode_json(<STDIN>);
    for my $backup (@$list) {
      (my $stamp = $backup->{finish_time}) =~ s/\.\d+//;
      $stamp =~ s/Z$/+0000/; $stamp =~ s/([+-]\d\d):(\d\d)$/$1$2/;
      my $time = Time::Piece->strptime($stamp, "%Y-%m-%dT%H:%M:%S%z")->epoch;
      ($best, $best_time) = ($backup->{backup_name}, $time) if $time <= $ENV{TARGET} && $time > $best_time;
    }
    defined $best or exit 1;
    print $best;
  ' || fail 'No base backup finished before the target time.'
}

restore() {
  require_settings
  local target=${1:?Give a target timestamp such as "2026-12-26 18:00:00+00", or latest.}
  [[ -z $(find "$PGDATA" -mindepth 1 -maxdepth 1 -print -quit) ]] || fail 'Restore needs an empty data directory.'
  chmod 0700 -- "$PGDATA"
  local backup=LATEST
  [[ $target == latest ]] || backup=$(backup_before "$target")
  log "Fetching base backup $backup."
  "$walg" backup-fetch "$PGDATA" "$backup"
  touch -- "$PGDATA/recovery.signal"
  local settings=(-D "$PGDATA" -c listen_addresses= -c unix_socket_directories=/tmp -c archive_mode=off
    -c "restore_command=$walg wal-fetch %f %p" -c recovery_target_action=promote)
  [[ $target == latest ]] || settings+=(-c "recovery_target_time=$target")
  postgres "${settings[@]}" &
  local server=$!
  log 'Replaying WAL.'
  until [[ $(psql -h /tmp -U postgres -d postgres -XAtc 'select pg_is_in_recovery()' 2>/dev/null) == f ]]; do
    kill -0 "$server" 2>/dev/null || fail 'Postgres stopped during recovery. Check the log above.'
    sleep 2
  done
  kill -INT "$server"
  wait "$server" || true
  [[ ! -e $PGDATA/recovery.signal ]] || fail 'Recovery did not finish.'
  log 'Restore finished. Start the postgres service, then take a full backup.'
}

case ${1:-} in
  run) run ;;
  backup) require_settings; take_backup "${2:-}" ;;
  health) health ;;
  restore) restore "${2:-}" ;;
  *) fail 'Usage: pitr.sh run | backup [--full] | health | restore TARGET|latest' ;;
esac
