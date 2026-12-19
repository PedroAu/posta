"""Story 1.1.2 E6: drive the executor ceremony through a pseudo-terminal.

Reads a JSON request on stdin: {"argv": [...], "env": {...}, "chunks": [...],
"close": bool, "timeout": seconds}. Waits for the first prompt (raw mode is
already set), writes each chunk, optionally closes the master to send EOF and
returns {"status": int|null, "output": str, "timedOut": bool} on stdout.
Synthetic credentials only.
"""

import json
import os
import pty
import select
import signal
import sys
import time


def main():
    request = json.load(sys.stdin)
    pid, master = pty.fork()
    if pid == 0:
        os.execve(request["argv"][0], request["argv"], request["env"])
    deadline = time.monotonic() + request.get("timeout", 60)
    output = b""
    sent = False
    status = None
    timed_out = False
    while True:
        if time.monotonic() > deadline:
            timed_out = True
            os.kill(pid, signal.SIGKILL)
            break
        ready = select.select([master], [], [], 0.1)[0] if master is not None else []
        if ready:
            try:
                data = os.read(master, 4096)
            except OSError:
                data = b""
            if data:
                output += data
            else:
                ready = []
        if not sent and b"Nova senha do titular: " in output:
            sent = True
            for chunk in request["chunks"]:
                os.write(master, chunk.encode("utf-8"))
                time.sleep(0.05)
            if request.get("close"):
                time.sleep(0.2)
                os.close(master)
                master = None
        done, code = os.waitpid(pid, os.WNOHANG)
        if done:
            status = os.waitstatus_to_exitcode(code)
            if master is not None:
                try:
                    while True:
                        ready, _, _ = select.select([master], [], [], 0.2)
                        if not ready:
                            break
                        data = os.read(master, 4096)
                        if not data:
                            break
                        output += data
                except OSError:
                    pass
            break
        if master is None:
            time.sleep(0.05)
    if timed_out:
        os.waitpid(pid, 0)
    if master is not None:
        os.close(master)
    json.dump({"status": status, "output": output.decode("utf-8", "replace"), "timedOut": timed_out}, sys.stdout)


if __name__ == "__main__":
    main()
