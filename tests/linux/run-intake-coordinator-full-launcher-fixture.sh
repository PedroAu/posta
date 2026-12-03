#!/bin/sh
set -eu

IMAGE="node:22.23.5-bookworm"
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd -P)
RELEASE=$(mktemp -d "${TMPDIR:-/tmp}/posta-full-launcher-release.XXXXXX")
cleanup() {
	rm -rf -- "$RELEASE"
}
trap cleanup EXIT HUP INT TERM
chmod 700 "$RELEASE"

docker image inspect "$IMAGE" >/dev/null
python3 "$ROOT/tests/linux/build-operational-writable-context-release-fixture.py" "$RELEASE"

docker run --rm --network none --cap-add SYS_PTRACE --pids-limit 256 \
	--mount "type=bind,src=$ROOT,dst=/workspace,readonly" \
	--mount "type=bind,src=$RELEASE,dst=/release,readonly" \
	--workdir /workspace "$IMAGE" \
	python3 /workspace/tests/linux/run-intake-coordinator-witness-launcher-fixture.py \
	/usr/local/bin/node \
	/workspace/scripts/posta_intake_coordinator_openat.py \
	/workspace/scripts/posta-authority-v2-dispatch-unix-peer.py \
	/workspace/scripts/posta-authority-v2-dispatch-unix-service.py \
	/workspace/scripts/posta-witness-observe-unix.py \
	/workspace/scripts/posta-witness-observe-peer.py \
	/workspace/tests/helpers/operational-v2-full-launcher-backend.mjs \
	/workspace/tests/helpers/prepare-operational-writable-context-runtime-fixture.mjs \
	/release/context.mjs /release/loader.mjs /release/bootstrap.mjs \
	/workspace/infra/aws/candidates/paired/posta-intake-coordinator.service
