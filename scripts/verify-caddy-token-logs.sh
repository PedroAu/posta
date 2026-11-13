#!/bin/sh
# Local synthetic check only. Requires Docker and the reviewed image already
# present; never publishes ports, connects to AWS or reads operational logs.
set -eu
ROOT=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
IMAGE='caddy:2-alpine@sha256:78bd35025c7ba85961dd149ae670315129954e77abe2383ac47c89106b35ade9'
docker image inspect "$IMAGE" >/dev/null
docker run --rm --pull never --network none --read-only \
  --tmpfs /tmp:rw,nosuid,nodev,size=16m --cap-drop ALL \
  --security-opt no-new-privileges --pids-limit 64 \
  --mount "type=bind,source=$ROOT/infra/aws/Caddyfile,target=/fixture/Caddyfile,readonly" \
  --entrypoint sh "$IMAGE" -c '
    set -eu
    sed -e "s/posta.rhcursos.com.br/:8080/" -e "s/app:4311/127.0.0.1:9/" /fixture/Caddyfile > /tmp/Caddyfile
    caddy validate --config /tmp/Caddyfile >/dev/null 2>&1
    caddy run --config /tmp/Caddyfile >/tmp/log 2>&1 & pid=$!
    trap '\''kill "$pid" 2>/dev/null || true'\'' EXIT
    attempts=0
    while ! wget -q --header="Referer: http://localhost/u/POSTA_SYNTHETIC_REFERRER" -O /dev/null http://127.0.0.1:8080/u/POSTA_SYNTHETIC_PATH 2>/dev/null; do
      attempts=$((attempts+1))
      # The expected response is 502: error log is the readiness signal.
      if grep -q "http.log.error" /tmp/log; then break; fi
      if [ "$attempts" -ge 20 ]; then echo "proxy_not_ready"; exit 1; fi
      sleep 0.1
    done
    grep -q "http.log.error" /tmp/log || { echo "proxy_error_not_observed"; exit 1; }
    if grep -q "POSTA_SYNTHETIC_" /tmp/log; then echo "synthetic_token_leaked"; exit 1; fi
    echo "proxy_error_observed=true synthetic_tokens_in_log=false"
  '
