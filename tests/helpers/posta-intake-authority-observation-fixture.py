#!/usr/bin/python3
"""Emit one authenticated CLOSED authority-head observation for local tests.

This helper is deliberately outside the production scripts. It does not call
reserve/cancel, expose the database path in its output or grant authority.
"""

import hashlib
import importlib.util
import json
import os
from pathlib import Path
import sys
import uuid


ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / "scripts" / "posta_intake_authority_unix.py"
SPEC = importlib.util.spec_from_file_location("posta_intake_authority_unix_fixture", SOURCE)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


def unavailable():
    return RuntimeError("intake authority observation fixture unavailable")


def canonical(value):
    return (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode("ascii")


def operation_id(anchor):
    identity = {
        "epochId": anchor["epochId"],
        "generationId": anchor["generationId"],
        "headCommitment": anchor["headCommitment"],
        "headPosition": anchor["headPosition"],
        "installationId": anchor["installationId"],
        "storeId": anchor["storeId"],
    }
    return "observe-" + hashlib.sha256(canonical(identity)).hexdigest()


def main():
    if (
        os.environ.get("NODE_ENV") != "test"
        or os.environ.get("POSTA_TEST_SLICE") != "1"
        or len(sys.argv) != 1
    ):
        raise unavailable()
    raw = sys.stdin.buffer.read(65_537)
    if len(raw) > 65_536 or not raw.endswith(b"\n"):
        raise unavailable()
    payload = json.loads(raw.decode("ascii"))
    if not isinstance(payload, dict) or set(payload) != {"anchor", "database", "keyHex"}:
        raise unavailable()
    anchor = MODULE._anchor(payload["anchor"])
    key_hex = payload["keyHex"]
    if not isinstance(key_hex, str) or len(key_hex) != 64:
        raise unavailable()
    key = bytearray.fromhex(key_hex)
    if len(key) != 32:
        raise unavailable()
    engine = MODULE.AuthorityEngine(payload["database"], anchor, bytes(key))
    try:
        before = engine.connection.execute("SELECT COUNT(*) FROM operations").fetchone()[0]
        engine.connection.execute("BEGIN")
        try:
            engine._assert_schema()
            head = engine.connection.execute(
                "SELECT (SELECT value FROM meta WHERE name='headPosition'),"
                " (SELECT value FROM meta WHERE name='headCommitment')"
            ).fetchone()
            if head != (anchor["headPosition"], anchor["headCommitment"]):
                raise unavailable()
            engine.connection.execute("COMMIT")
        except BaseException:
            engine.connection.execute("ROLLBACK")
            raise
        after = engine.connection.execute("SELECT COUNT(*) FROM operations").fetchone()[0]
        if before != after:
            raise unavailable()
        body = {
            "protocol": MODULE.PROTOCOL,
            "requestId": str(uuid.uuid4()),
            "operationId": operation_id(anchor),
            "remoteState": "OBSERVED",
            "reason": None,
            "headPosition": head[0],
            "headCommitment": head[1],
            "clean": False,
            "admission": False,
            "ack": False,
            "send": False,
            "productionReady": False,
        }
        envelope = MODULE._signed(body, bytes(key))
        sys.stdout.buffer.write(canonical(envelope))
    finally:
        engine.close()
        for index in range(len(key)):
            key[index] = 0


if __name__ == "__main__":
    try:
        main()
    except BaseException:
        raise SystemExit(1)
