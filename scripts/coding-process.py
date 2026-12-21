"""Reap a Linux coding command and any descendants, including detached tools."""

import ctypes
import os
import signal
import subprocess
import sys
import time


def main():
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(36, 1, 0, 0, 0) != 0:  # PR_SET_CHILD_SUBREAPER
        raise OSError(ctypes.get_errno(), "Could not become a child subreaper")

    stopping_at = None

    def stop(_signal, _frame):
        nonlocal stopping_at
        if stopping_at is None:
            stopping_at = time.monotonic()

    signal.signal(signal.SIGTERM, stop)
    primary = None
    status = 127
    os.set_blocking(4, False)

    def check_parent():
        try:
            os.read(4, 1)
        except BlockingIOError:
            return
        # A byte requests cancellation; EOF means the bot went away.
        stop(None, None)

    check_parent()
    if stopping_at is None:
        try:
            primary = subprocess.Popen(sys.argv[1:])
        except OSError as err:
            print(f"Could not start coding command: {err}", file=sys.stderr)

    children_file = f"/proc/self/task/{os.getpid()}/children"
    signalled = {}
    while True:
        check_parent()
        try:
            pid, exit_status = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            # Only ECHILD proves that all descendants were reaped. The command
            # cannot write this receipt: Popen closes fd 3 before exec.
            os.write(3, b"reaped\n")
            return status
        if pid:
            signalled.pop(pid, None)
            if primary is not None and pid == primary.pid:
                status = primary.returncode = os.waitstatus_to_exitcode(exit_status)
                stop(None, None)
            continue
        if stopping_at is not None:
            sig = signal.SIGKILL if time.monotonic() - stopping_at >= 5 else signal.SIGTERM
            with open(children_file, encoding="ascii") as children:
                for child in children.read().split():
                    pid = int(child)
                    if signalled.get(pid) == sig:
                        continue
                    try:
                        os.kill(pid, sig)
                    except ProcessLookupError:
                        pass
                    else:
                        signalled[pid] = sig
        time.sleep(0.05)


if __name__ == "__main__":
    sys.exit(main())
