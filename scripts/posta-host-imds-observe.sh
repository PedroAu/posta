#!/bin/bash
# Candidate only: no execution on the host is authorized by this file.
# Starts one process in a uniquely identified running app container. It asks
# IMDS for a short-lived token and the role-name listing, never credentials.
# Only aggregate HTTP outcomes are printed; response bodies are not logged.
set -u
export LC_ALL=C
if ! command -v docker >/dev/null 2>&1; then printf 'docker_unavailable\n'; exit 0; fi
items=$(docker ps --filter 'label=com.docker.compose.service=app' \
  --format '{{.ID}}|{{.Label "com.docker.compose.project.working_dir"}}' 2>/dev/null) || { printf 'docker_unavailable\n'; exit 0; }
matches=$(printf '%s\n' "$items" | awk -F '|' '$2 == "/opt/posta/app/infra/aws" {print $1}')
if [ -z "$matches" ]; then printf 'matching_running_container_not_observed\n'; exit 0; fi
count=$(printf '%s\n' "$matches" | wc -l | tr -d ' ')
if [ "$count" != 1 ]; then printf 'ambiguous_container_no_exec\n'; exit 0; fi
case "$matches" in *[!0-9a-f]*|'') printf 'invalid_container_id\n'; exit 0 ;; esac
case "${#matches}" in 12|64) ;; *) printf 'invalid_container_id\n'; exit 0 ;; esac
if ! docker exec -i "$matches" node - 2>/dev/null <<'POSTA_IMDS_NODE'
const http = require('node:http');
const TARGET = { host: '169.254.169.254', port: 80 };
function request(method, path, headers) {
  return new Promise(resolve => {
    let settled = false, bytes = 0, chunks = [];
    const finish = result => { if (settled) return; settled = true; clearTimeout(timer); resolve(result); };
    const req = http.request({ ...TARGET, method, path, headers, agent: false }, res => {
      res.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > 8192) { chunks = []; req.destroy(); finish({ status: null, body: null }); }
        else chunks.push(chunk);
      });
      res.on('end', () => finish({ status: res.statusCode, body: Buffer.concat(chunks) }));
      res.on('error', () => finish({ status: null, body: null }));
    });
    const timer = setTimeout(() => { req.destroy(); finish({ status: null, body: null }); }, 3000);
    req.on('error', () => finish({ status: null, body: null }));
    req.end();
  });
}
(async () => {
  const token = await request('PUT', '/latest/api/token', { 'X-aws-ec2-metadata-token-ttl-seconds': '60' });
  if (token.status !== 200 || !token.body || token.body.length < 1 || token.body.length > 4096 || !token.body.every(byte => byte >= 0x21 && byte <= 0x7e)) {
    token.body?.fill(0);
    console.log(JSON.stringify({ token: token.status === null ? 'unavailable' : 'not_issued', role_listing: 'not_checked' }));
    return;
  }
  const role = await request('GET', '/latest/meta-data/iam/security-credentials/', { 'X-aws-ec2-metadata-token': token.body.toString('ascii') });
  token.body.fill(0);
  const rolePresent = role.status === 200 && role.body && role.body.length > 0;
  role.body?.fill(0);
  console.log(JSON.stringify({ token: 'issued', role_listing: rolePresent ? 'present' : role.status === null ? 'unavailable' : 'not_observed' }));
})().catch(() => console.log(JSON.stringify({ token: 'unavailable', role_listing: 'not_checked' })));
POSTA_IMDS_NODE
then printf 'container_probe_unavailable\n'; fi
