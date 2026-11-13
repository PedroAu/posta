#!/bin/bash
# Verify downloaded bytes before the caller removes older local backups.
# This proves one readback only, not restore freshness or long-term retention.
set -euo pipefail
umask 077
if [ "$#" -ne 3 ] || [ ! -f "$1" ] || [[ "$2" != s3://* ]] || [ -z "$3" ]; then
  printf '%s\n' 'Backup verification unavailable.' >&2
  exit 1
fi
POSTA_VERIFY_DIR=$(mktemp -d "${TMPDIR:-/tmp}/posta-backup-verify.XXXXXXXX")
trap 'rm -rf -- "$POSTA_VERIFY_DIR"' EXIT
aws s3 cp "$2" "$POSTA_VERIFY_DIR/backup.sqlite" --region "$3" --only-show-errors
if ! cmp -s -- "$1" "$POSTA_VERIFY_DIR/backup.sqlite"; then
  printf '%s\n' 'Remote backup verification failed.' >&2
  exit 1
fi
