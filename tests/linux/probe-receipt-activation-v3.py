"""Compare native projection to the JS oracle before JS publishes either file."""
import importlib.util
import json
import os
from pathlib import Path
import sys


spec = importlib.util.spec_from_file_location("native_projection",
    Path(__file__).resolve().parents[2] / "scripts/posta_main_receipt_activation_v3_fixture.py")
native = importlib.util.module_from_spec(spec)
spec.loader.exec_module(native)


def require(value):
    if not value:
        raise RuntimeError("F1a cross-check failed")


def refuses(action):
    try:
        action()
    except ValueError:
        return
    raise RuntimeError("F1a unexpectedly allowed")


def main():
    data = json.loads(sys.stdin.buffer.read(32769))
    target = Path(os.readlink("/proc/self/fd/4"))
    genuine = dict(raw=data["projection"].encode("ascii"), sha256=data["sha256"],
                   originals=str(target.parents[2]), backup=data["backup"], instance=data["instance"],
                   key=bytes([58]) * 32, lease_fd=24, source_fd=9, main_fd=4, backup_fd=5, check=lambda: True)

    def prepare(**changes):
        return native.prepare_projection(**{**genuine, **changes})

    digests, consume = prepare()
    delivered = []

    def take(plan):
        refuses(lambda: consume(delivered.append))
        delivered.append(plan)
        return plan

    plan = consume(take)
    refuses(lambda: consume(delivered.append))
    require(delivered == [plan] and plan.digests == digests)
    for changes in (dict(sha256="0" * 64), dict(main_fd=9, source_fd=4), dict(backup_fd=4),
                    dict(backup={**data["backup"], "sha256": "0" * 64}), dict(check=lambda: 1),
                    dict(instance="0" * 63), dict(key=b"x" * 31)):
        refuses(lambda: prepare(**changes))
    with open(os.readlink("/proc/self/fd/24"), "rb") as unlocked:
        refuses(lambda: prepare(lease_fd=unlocked.fileno()))
    for changes in (dict(key=bytes(32)), dict(instance="0" * 64)):
        different, _ = prepare(**changes)
        require(different[0] == digests[0] and all(a != b for a, b in zip(different[1:], digests[1:])))

    live = True
    _, lost = prepare(check=lambda: live)
    live = False
    refuses(lambda: lost(delivered.append))
    live = True
    refuses(lambda: lost(delivered.append))

    # Loss after the callback must not return even a correct projection.
    _, late = prepare(check=lambda: live)

    def revoke(value):
        nonlocal live
        live = False
        return value

    refuses(lambda: late(revoke))
    live = True
    refuses(lambda: late(delivered.append))

    # A competing process inherits the closure on fork, never its permission.
    _, local = prepare()
    child = os.fork()
    if child == 0:
        try:
            local(delivered.append)
        except ValueError:
            os._exit(0)
        os._exit(1)
    require(os.waitpid(child, 0) == (child, 0) and local(lambda p: p) == plan)

    def lose_reply(value):
        delivered.append(value)
        raise BrokenPipeError()

    _, interrupted = prepare()
    try:
        interrupted(lose_reply)
    except BrokenPipeError:
        pass
    else:
        raise RuntimeError("missing loss")
    refuses(lambda: interrupted(delivered.append))
    require(delivered == [plan, plan])
    print(json.dumps(dict(profileSha256=digests[0], intent=plan.intent.decode("ascii"),
                          terminal=plan.terminal.decode("ascii"), lostReplySpent=True)))


if __name__ == "__main__":
    main()
