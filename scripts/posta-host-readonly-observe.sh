#!/bin/bash
# Read-only host observation for review before any remote execution. It does
# not change services, inspect environments, read database contents, or send.
set -u
export LC_ALL=C

for unit in posta.service posta-backup.service posta-backup.timer docker.service; do
  printf '\nUNIT %s\n' "$unit"
  systemctl show "$unit" --property=LoadState --property=ActiveState --property=SubState \
    --property=UnitFileState --property=Result --property=ExecMainStatus \
    --property=LastTriggerUSec --property=NextElapseUSecRealtime 2>/dev/null || printf 'unavailable\n'
done

printf '\nDATABASE METADATA\n'
if [ -f /opt/posta/data/posta.sqlite ] && [ ! -L /opt/posta/data/posta.sqlite ]; then
  stat -c 'file=present bytes=%s permissions=%a modified=%y' /opt/posta/data/posta.sqlite || printf 'stat_unavailable\n'
  findmnt -T /opt/posta/data/posta.sqlite -n -o FSTYPE,OPTIONS 2>/dev/null || printf 'mount_unavailable\n'
else
  printf 'database_absent_or_not_regular\n'
fi

printf '\nCONTAINERS\n'
if command -v docker >/dev/null 2>&1; then
  docker ps --all --filter 'name=posta' --format '{{.Names}} | {{.Status}}' 2>/dev/null || printf 'docker_unavailable\n'
else
  printf 'docker_unavailable\n'
fi

printf '\nNOTE\nMetadata only; no send, no database contents, no fencing or backup verification.\n'
