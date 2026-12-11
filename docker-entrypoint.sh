#!/bin/sh
set -eu

if [ "${RUN_PRISMA_MIGRATIONS:-false}" != "false" ]; then
  echo 'Run migrations separately with the migration role before starting the API.' >&2
  exit 1
fi

mkdir -p /app/labels /app/invoices
chown -R appuser:nodejs /app/labels /app/invoices
exec gosu appuser "$@"
