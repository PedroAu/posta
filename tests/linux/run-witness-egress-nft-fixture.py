#!/usr/bin/python3
"""Disposable Linux proof for the V2 witness nft guard.

This fixture uses synthetic globally-routable addresses only as nft set values.
It opens no network connection and proves neither systemd supervision nor DNS.
"""

import importlib.util
import json
import os
import subprocess
import sys


UIDS = {"main": 21003, "dlq": 21004}
ADDRESSES = ("8.8.8.8", "2606:4700:4700::1111")


def unavailable():
    return RuntimeError("witness egress nft fixture unavailable")


def load(path):
    spec = importlib.util.spec_from_file_location("posta_witness_egress_guard_nft", path)
    if spec is None or spec.loader is None:
        raise unavailable()
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def preflight(nft):
    result = subprocess.run(
        [nft, "--json", "list", "tables"],
        check=False,
        capture_output=True,
        timeout=3,
        env={"PATH": "/usr/sbin:/usr/bin:/bin", "LC_ALL": "C"},
    )
    if result.returncode != 0:
        print('{"capNetAdmin":false,"reason":"nft-preflight"}')
        raise SystemExit(77)


def config(kind):
    return {
        "elementTtlSeconds": 15,
        "fqdn": f"{kind}-witness.example.com",
        "port": 443,
        "refreshSeconds": 5,
        "version": 1,
    }


def main():
    if sys.platform != "linux" or os.geteuid() != 0 or len(sys.argv) != 2:
        raise unavailable()
    guard = load(sys.argv[1])
    preflight(guard.NFT)
    root = guard.STATE_DIRECTORY
    root.mkdir(mode=0o755, exist_ok=False)
    os.chown(root, 0, 0)
    os.chmod(root, 0o755)
    selected = {kind: guard.KINDS[kind] for kind in ("main", "dlq")}
    original_resolve = guard.resolve
    cleanup_errors = []
    try:
        for kind in ("main", "dlq"):
            try:
                guard.cleanup_table(selected[kind])
            except RuntimeError:
                # A fresh container normally has no table; a malformed stale
                # fixture table is removed explicitly by the final cleanup.
                pass
        guard.resolve = lambda _fqdn: ADDRESSES
        values = {}
        for kind in ("main", "dlq"):
            guard._deny(selected[kind], UIDS[kind])
            guard.observe_ruleset(selected[kind], UIDS[kind], (), guard.MIN_TTL_SECONDS)
            values[kind] = guard.refresh_once(
                selected[kind], config(kind), kind[0] * 64, UIDS[kind]
            )
            guard.verify_live(selected[kind], values[kind], UIDS[kind])
            if values[kind]["kind"] != kind:
                raise unavailable()

        # Add a real unexpected rule.  The exact parser must reject it, then
        # the fail-closed path must rebuild only main as an empty table.
        guard.run_nft(
            selected["main"],
            f"add rule inet {selected['main']['table']} output meta skuid {UIDS['main']} accept\n",
        )
        rejected = False
        try:
            guard.observe_ruleset(
                selected["main"], UIDS["main"], ADDRESSES, 15
            )
        except RuntimeError:
            rejected = True
        if not rejected:
            raise unavailable()
        guard._deny(selected["main"], UIDS["main"])
        guard.observe_ruleset(
            selected["main"], UIDS["main"], (), guard.MIN_TTL_SECONDS
        )
        guard.verify_live(selected["dlq"], values["dlq"], UIDS["dlq"])
        if selected["main"]["state"].exists():
            raise unavailable()

        # Removing one table must leave the other table and state intact.
        guard.cleanup_table(selected["main"])
        if guard.table_exists(selected["main"]) or not guard.table_exists(selected["dlq"]):
            raise unavailable()
        guard.verify_live(selected["dlq"], values["dlq"], UIDS["dlq"])
        guard.invalidate_state(selected["dlq"])
        guard.cleanup_table(selected["dlq"])
        if guard.table_exists(selected["dlq"]):
            raise unavailable()
        print(
            json.dumps(
                {
                    "addressesSynthetic": True,
                    "failureRejected": True,
                    "kindScopedMutationVerified": True,
                    "networkConnections": 0,
                    "nftObserved": True,
                },
                sort_keys=True,
                separators=(",", ":"),
            )
        )
    finally:
        guard.resolve = original_resolve
        for kind in ("main", "dlq"):
            try:
                guard.invalidate_state(selected[kind])
            except BaseException as error:
                cleanup_errors.append(type(error).__name__)
            try:
                guard.cleanup_table(selected[kind])
            except BaseException as error:
                cleanup_errors.append(type(error).__name__)
        try:
            root.rmdir()
        except OSError as error:
            cleanup_errors.append(type(error).__name__)
        if cleanup_errors:
            raise unavailable()


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except BaseException:
        raise SystemExit(1)
