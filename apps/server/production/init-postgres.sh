#!/usr/bin/env bash
set -euo pipefail

if [[ ! $OWNBOT_DB_PASSWORD =~ ^[0-9a-fA-F]{64}$ || ! $POSTGRES_PASSWORD =~ ^[0-9a-fA-F]{64}$ || $OWNBOT_DB_PASSWORD == "$POSTGRES_PASSWORD" ]]; then
  printf '%s\n' 'Database passwords must be distinct 64-character hex strings.' >&2
  exit 1
fi

# psql reads the password from its environment, so neither the command line nor stdout carries it.
printf '%s\n' \
  '\getenv app_password OWNBOT_DB_PASSWORD' \
  "CREATE ROLE ownbot LOGIN PASSWORD :'app_password';" \
  'ALTER DATABASE ownbot OWNER TO ownbot;' \
  'CREATE EXTENSION IF NOT EXISTS vector;' |
  psql --no-psqlrc --quiet --set=ON_ERROR_STOP=1 --single-transaction --username=postgres --dbname=ownbot --file=-
