"""The REAL okfy-mcp adapter (PYTHONPATH), started exactly by its own `main`, that can lose its process at one point.

`okfy-mcp-faults.py <fault file> serve <bundle>`. Nothing OKFy decides, writes or answers is changed: functions are
wrapped only to stop before or after them. Only the private publication connection is armed. The fault file is
JSON {at, act, hostPid, seconds}; it is removed when it is used and `<fault file>.hit` says so.
act: `child` this process ends; `host` the Host process ends first, then this one; `orphan` the Host process ends
and this one goes on after `seconds`; `stall` only waits; `wait` waits until `<fault file>.go` exists, a minute at most. Ends are SIGKILL: no handler, flush or close runs.
`hostPid` 0 is the parent. `<fault file>.calls` gets a line for each call that opens, publishes or settles something. On any other connection only `propose-row` is armed: the append of the ledger row stops
after `bytes` bytes, and this process ends there.
"""
import json
import os
import signal
import sys
import time
from pathlib import Path

# Windows has no signals: there os.kill ends a process at once whatever the number. Its programs are started by a launcher, so the Host is the parent of the parent.
KILL = getattr(signal, "SIGKILL", 9)


def host_pid():
    if os.name != "nt":
        return os.getppid()
    import subprocess
    return int(subprocess.run(["powershell", "-NoProfile", "-Command", f"(Get-CimInstance Win32_Process -Filter 'ProcessId={os.getppid()}').ParentProcessId"],
                              stdin=subprocess.DEVNULL, capture_output=True, check=True, text=True).stdout)


FAULT = Path(sys.argv.pop(1))


def at(point):
    try:
        fault = json.loads(FAULT.read_text())
    except FileNotFoundError:
        return
    if fault["at"] != point:
        return
    FAULT.unlink()
    act = fault["act"]
    hit = Path(f"{FAULT}.hit")
    hit.with_suffix(".tmp").write_text(json.dumps({"at": point, "act": act, "pid": os.getpid()}))
    hit.with_suffix(".tmp").rename(hit)
    if act in ("host", "orphan"):
        os.kill(fault["hostPid"] or host_pid(), KILL)
    if act in ("host", "child"):
        os.kill(os.getpid(), KILL)
    time.sleep(fault.get("seconds", 0))
    end = time.monotonic() + 60
    while act == "wait" and not Path(f"{FAULT}.go").exists() and time.monotonic() < end:
        time.sleep(0.01)


def around(owner, name, before=None, after=None, when=lambda *a: True):
    real = getattr(owner, name)

    def wrapped(*args, **kw):
        armed = when(*args)
        if before and armed:
            at(before)
        out = real(*args, **kw)
        if after and armed:
            at(after)
        return out
    setattr(owner, name, wrapped)


if "OKFY_PUBLICATION_SCRATCH" in os.environ:
    from okfy import plan, publication
    from okfy_mcp import publication_host

    record = publication_host.StdioHost.record

    def recorded(self, intent):
        which = "intent" if intent["outcome"] == "unknown" else "outcome"
        at(f"before-{which}")
        record(self, intent)
        at(f"after-{which}")
    publication_host.StdioHost.record = recorded
    ready, step = publication_host.StdioHost.ready, plan.Plan._step

    def readied(self, announcement):
        at("before-ready")
        attempt = ready(self, announcement)
        at("after-ready")
        return attempt

    def stepped(self, *args):
        out = step(self, *args)
        at(f"step-{len(self.steps)}")       # staged, and not answered yet
        return out
    publication_host.StdioHost.ready, plan.Plan._step = readied, stepped

    def called(owner, name):
        real = getattr(owner, name)

        def wrapped(*args, **kw):
            with open(f"{FAULT}.calls", "a", newline="\n") as calls:
                calls.write(f"{name}\n")
            at(f"before-{name}")
            return real(*args, **kw)
        setattr(owner, name, wrapped)
    for name in ("recover", "status", "reconcile"):
        called(publication, name)
    for name in ("begin", "publish", "discard"):
        called(publication_host.Plans, name)
    around(publication, "_transaction", after="after-refs", when=lambda b, lock, message, *r: message.startswith("okfy publish"))
    around(publication, "_forward", after="page-forwarded", when=lambda b, intent, rel: rel not in ("log.md", "meta/memory.jsonl"))
    around(publication, "_forward_index", before="files-forwarded", after="index-forwarded")
    around(publication, "_salvage", before="salvage-begun")
    # In log.md and synced, still in the ledger; then out of the ledger, and not answered.
    around(publication, "_sync", after="salvage-saved", when=lambda path: Path(path).is_dir())
    around(publication, "_sync", before="salvage-cut", when=lambda path: Path(path).name == "memory.jsonl")
else:
    from okfy import memory

    class TornAppend:
        def __getattr__(self, name):
            return getattr(os, name)

        def write(self, fd, data):
            try:
                fault = json.loads(FAULT.read_text())
            except FileNotFoundError:
                return os.write(fd, data)
            if fault["at"] != "propose-row":
                return os.write(fd, data)
            FAULT.unlink()
            os.write(fd, data[:fault["bytes"]])
            os.kill(os.getpid(), KILL)
    memory.os = TornAppend()

from okfy_mcp.__main__ import main

sys.exit(main())
