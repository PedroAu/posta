#!/bin/bash
# Targeted second-stage observation. No commands are executed until approved.
# The only container process started prints two explicitly named gate values.
set -u
export LC_ALL=C
printf 'POSTA COMPOSE APP CONTAINERS\n'
if ! command -v docker >/dev/null 2>&1; then printf 'docker_unavailable\n'; exit 0; fi
items=$(docker ps --all --filter 'label=com.docker.compose.service=app' \
  --format '{{.ID}}|{{.Names}}|{{.Status}}|{{.Label "com.docker.compose.project.working_dir"}}' 2>/dev/null) || { printf 'docker_unavailable\n'; exit 0; }
matches=$(printf '%s\n' "$items" | awk -F '|' '$4 == "/opt/posta/app/infra/aws" {print}')
if [ -z "$matches" ]; then printf 'matching_container_not_observed\n'; exit 0; fi
printf '%s\n' "$matches"
count=$(printf '%s\n' "$matches" | wc -l | tr -d ' ')
if [ "$count" != 1 ]; then printf 'ambiguous_container_no_exec\n'; exit 0; fi
container_id=${matches%%|*}
case "$container_id" in *[!0-9a-f]*|'') printf 'invalid_container_id\n'; exit 0 ;; esac
printf 'CONFIGURED GATES FOR NEW CONTAINER EXEC PROCESS\n'
docker exec "$container_id" node -e 'for (const k of ["SEND_ENABLED", "TEST_SEND_ENABLED"]) { const v = process.env[k]; console.log(k + "=" + (v === "true" || v === "false" ? v : "unset_or_other")); }' 2>/dev/null || printf 'gate_observation_unavailable\n'
printf 'NOTE: Docker exec environment can differ from the running application process; no send or database contents.\n'
