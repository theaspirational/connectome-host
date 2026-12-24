"""The REAL okfy-mcp adapter (PYTHONPATH), started exactly by its own `main`, that can lose its process at one point.

`okfy-mcp-faults.py <fault file> serve <bundle>`. Nothing OKFy decides, writes or answers is changed: functions are
wrapped only to stop before or after them. Only the private publication connection is armed. The fault file is
JSON {at, act, hostPid, seconds}; it is removed when it is used and `<fault file>.hit` says so.
act: `child` this process ends; `host` the Host process ends first, then this one; `orphan` the Host process ends
and this one goes on after `seconds`; `stall` only waits. Ends are SIGKILL: no handler, flush or close runs.
"""
import json
import os
import signal
import sys
import time
from pathlib import Path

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
        os.kill(fault["hostPid"], signal.SIGKILL)
    if act in ("host", "child"):
        os.kill(os.getpid(), signal.SIGKILL)
    time.sleep(fault.get("seconds", 0))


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
    from okfy import publication
    from okfy_mcp import publication_host

    record = publication_host.StdioHost.record

    def recorded(self, intent):
        which = "intent" if intent["outcome"] == "unknown" else "outcome"
        at(f"before-{which}")
        record(self, intent)
        at(f"after-{which}")
    publication_host.StdioHost.record = recorded
    around(publication, "_transaction", after="after-refs", when=lambda b, lock, message, *r: message.startswith("okfy publish"))
    around(publication, "_forward", after="page-forwarded", when=lambda b, intent, rel: rel not in ("log.md", "meta/memory.jsonl"))
    around(publication, "_forward_index", before="files-forwarded", after="index-forwarded")

from okfy_mcp.__main__ import main

sys.exit(main())
