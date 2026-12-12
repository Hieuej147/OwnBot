#!/usr/bin/env bash

# Sourced by backup.sh. Keep paths and tool diagnostics out of error messages.
read_backup_settings() {
  daily=${OWNBOT_BACKUP_KEEP_DAILY:-7}
  weekly=${OWNBOT_BACKUP_KEEP_WEEKLY:-4}
  recipients=${OWNBOT_BACKUP_AGE_RECIPIENTS_FILE:-}
  remote=${OWNBOT_BACKUP_REMOTE:-}
  rclone_config=${OWNBOT_BACKUP_RCLONE_CONFIG:-}
  mount=${OWNBOT_BACKUP_MOUNT:-}

  if [[ ! "$daily" =~ ^(0|[1-9][0-9]{0,3})$ || ! "$weekly" =~ ^(0|[1-9][0-9]{0,3})$ ]] || ((daily + weekly == 0)); then
    printf '%s\n' 'Backup retention must use counts from 0 to 9999 and keep at least one snapshot.' >&2
    return 2
  fi
  if [[ -n "$mount" && "$mount" != /* ]]; then
    printf '%s\n' 'OWNBOT_BACKUP_MOUNT must be an absolute mount path.' >&2
    return 2
  fi
  if [[ -n "$recipients" && ( "$recipients" != /* || ! -f "$recipients" || ! -r "$recipients" ) ]]; then
    printf '%s\n' 'OWNBOT_BACKUP_AGE_RECIPIENTS_FILE must name a readable, absolute recipients file.' >&2
    return 2
  fi
  if [[ -n "$remote" ]]; then
    remote=${remote%/}
    if [[ ! "$remote" =~ ^[A-Za-z0-9_-]+:[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$ || /${remote#*:}/ =~ /\.\.?/ ]]; then
      printf '%s\n' 'OWNBOT_BACKUP_REMOTE must use a named rclone remote and a dedicated relative prefix.' >&2
      return 2
    fi
    if [[ -z "$recipients" || "$rclone_config" != /* || ! -f "$rclone_config" || ! -r "$rclone_config" ]]; then
      printf '%s\n' 'Offsite backup requires age recipients and a readable, absolute rclone config file.' >&2
      return 2
    fi
  fi
}

snapshot_pattern='^ownbot-([0-9]{8})T([0-9]{6})Z-[A-Za-z0-9]{8}$'

# Newest snapshot per UTC day, then newest per older ISO week. Input contains complete snapshots only.
expired_snapshots() {
  local daily_count=$1 weekly_count=$2 current=$3 snapshot day time week cutoff_week=
  local daily_kept=0 weekly_kept=0
  local -A days=() weeks=()
  while IFS= read -r snapshot; do
    [[ "$snapshot" =~ $snapshot_pattern ]] || continue
    day=${BASH_REMATCH[1]}
    time=${BASH_REMATCH[2]}
    week=$(date -u -d "${day:0:4}-${day:4:2}-${day:6:2} ${time:0:2}:${time:2:2}:${time:4:2}" +'%G-%V' 2>/dev/null) || continue
    if ((daily_kept < daily_count)) && [[ ! ${days[$day]+yes} ]]; then
      days[$day]=1
      daily_kept=$((daily_kept + 1))
      cutoff_week=$week
    elif ((daily_kept == daily_count && weekly_kept < weekly_count)) &&
      [[ -z "$cutoff_week" || "$week" < "$cutoff_week" ]] && [[ ! ${weeks[$week]+yes} ]]; then
      weeks[$week]=1
      weekly_kept=$((weekly_kept + 1))
    elif [[ "$snapshot" != "$current" ]]; then
      printf '%s\n' "$snapshot"
    fi
  done < <(LC_ALL=C sort -ur)
}
