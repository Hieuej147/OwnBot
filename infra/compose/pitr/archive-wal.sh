#!/bin/sh
# Postgres archive_command: durably copy one finished WAL file into the spool the pitr service uploads.
# Postgres keeps the file in pg_wal and retries until this exits 0.
set -eu
source=$1
name=$2
spool=/var/lib/ownbot-wal-spool
case $name in '' | */* | .*) exit 1 ;; esac
if [ -e "$spool/$name" ]; then
  # A retry after a crash may offer the same file again. A different file under the same name is an error.
  cmp -s -- "$source" "$spool/$name"
  exit
fi
partial=$spool/.$name.partial
cp -- "$source" "$partial"
sync -- "$partial"
mv -- "$partial" "$spool/$name"
sync -- "$spool"
