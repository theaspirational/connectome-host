"""OKFy's REAL MCP adapter over its real core (PYTHONPATH), that can be interrupted at one point. Fictional data only.

`serve <bundle>` is `okfy-mcp serve <bundle>`, started by its own `main`. Functions of it are wrapped only to end, delay or
lose something before or after them; `ignore-attempt`, `wrong-commit`, `ledger-malformed`, `reconcile-other` and
`reconcile-uncertain` stand for an OKFy that breaks the contract. The file named by FAULT_FILE says where the next
interruption is; it is removed when it is used. `provision <bundle> <sample dir>` makes a synthetic pack. `propose <bundle>
<name>` files a fictional pending proposal, as any other session would; `propose-killed` is one killed in the middle of its
ledger row.

HOST_LOG gets a line for each answer of the Host to this adapter: `ready`, `stored` or `refused`. RECONCILE_LOG gets one for
each `okfy_publication_reconcile` request, and NO_RECONCILE=1 does not offer that tool. NO_PUBLICATION=1 is the adapter
started without its publication side, as one that lacks the contract.
"""
import json
import os
import signal
import subprocess
import sys
import time
import uuid
from pathlib import Path
from shutil import copytree

from okfy import frontmatter, memory, proposals, publication
from okfy.archetype import load_archetype
from okfy.bundle import Bundle
from okfy.gitenv import run_git

KILL = getattr(signal, "SIGKILL", 9)  # Windows has no signals: there os.kill ends a process at once

verb, root = sys.argv[1], Path(sys.argv[2])


def provision(sample):
    from okfy.init import init_bundle
    from okfy.package import package
    corpus = root.parent / "empty"
    corpus.mkdir()
    init_bundle(root, corpus)
    purpose = root / "meta/purpose.md"
    meta, body = frontmatter.parse(purpose.read_text())
    meta["direct"] = json.loads((sample / "okfy-memory-profile.sample.json").read_text())["direct"]
    meta["test_queries"] = ["Which rules govern this synthetic agent?"]
    (root / "meta/extraction-plan.md").write_text(frontmatter.serialize({
        "type": "Meta", "title": "Fixture plan", "description": "No extraction from live sources.",
        "archetype": "decision-support", "archetype_version": 1, "types": ["Memory"]}, "Synthetic operator seed only."))
    purpose.write_text(frontmatter.serialize(meta, body))
    copytree(sample / "dna", root / "dna")
    for rel, title in (("core/identity", "Identity"), ("notes/tea", "Tea"), ("notes/draft", "Draft")):
        path = root / f"{rel}.md"
        path.parent.mkdir(exist_ok=True)
        path.write_text(f"---\ntype: Memory\ntitle: {title}\ndescription: Synthetic.\n---\nFictional {title}.\n")
    package(Bundle(root), load_archetype("decision-support"))
    run_git(root, "branch", "-M", "main", check=True)
    run_git(root, "add", "-A", check=True)
    run_git(root, "commit", "--no-verify", "-qm", "Synthetic seed", check=True)


def propose(name):
    proposals.propose(Bundle(root), {"type": "Memory", "title": f"Fictional {name}", "description": f"Synthetic {name}."},
                      f"A fictional proposal about {name}.\n", target=f"notes/{name}", action="create", actor="agent:fixture")


def propose_beside(name):
    """Another session's, begun while this writer has the review lock; it gets the lock once this one is gone."""
    subprocess.Popen([sys.executable, "-B", __file__, "propose", str(root), name],
                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


if verb == "provision":
    provision(Path(sys.argv[3]))
    sys.exit()
if verb == "propose":
    propose(sys.argv[3])
    sys.exit()

if verb == "propose-killed":
    class HalfWrite:
        def __getattr__(self, name):
            return getattr(os, name)

        def write(self, fd, line):
            os.write(fd, line[:len(line) // 2])
            os.kill(os.getpid(), KILL)

    memory.os = HalfWrite()
    propose(sys.argv[3])
    sys.exit("the row was not written by okfy.memory")

if verb != "serve":
    sys.exit(f"unknown verb {verb}")
if os.environ.get("NO_PUBLICATION") == "1":
    del os.environ["OKFY_PUBLICATION_SCRATCH"]

from mcp.server.fastmcp import FastMCP      # noqa: E402  (only `serve` needs the adapter)
from okfy_mcp import publication_host, server       # noqa: E402
from okfy_mcp.__main__ import main      # noqa: E402

FAULT = Path(os.environ["FAULT_FILE"])


def fault(name):
    if FAULT.exists() and FAULT.read_text() == name:
        FAULT.unlink()
        return True
    return False


def die():
    os.kill(os.getpid(), KILL)


def log(variable, line):
    if variable in os.environ:
        with open(os.environ[variable], "a", newline="\n") as out:
            out.write(line + "\n")


# --- what the adapter asks the Host

ask, record = publication_host.StdioHost._ask, publication_host.StdioHost.record


async def _ask(self, method, params):
    try:
        answer = await ask(self, method, params)
    except Exception:
        log("HOST_LOG", "refused")
        raise
    log("HOST_LOG", "ready" if "ready" in params else "stored")
    return answer


def _record(self, intent):
    first = intent["outcome"] == "unknown"
    if first and fault("before-intent"):
        die()
    if first and fault("stall-before-intent"):
        go = Path(f"{FAULT}.go")
        for _ in range(1200):
            if go.exists():
                break
            time.sleep(0.05)
    if not first and fault("before-outcome"):
        die()
    if not first and fault("outcome-unrecorded"):
        raise RuntimeError("fixture: the outcome was not sent")
    record(self, intent)
    if first and fault("after-intent"):
        die()
    if first and fault("propose-after-intent"):
        propose_beside("during")
        die()


publication_host.StdioHost._ask, publication_host.StdioHost.record = _ask, _record


# --- the publication of a plan

class Unasked:
    """In place of the Host: OKFy then publishes without having announced it."""

    def ready(self, announcement):
        return str(uuid.uuid4())

    def record(self, intent):
        pass


transact, publish = publication._transaction, publication_host.Plans.publish


def _transaction(bundle, lock, message, *lines):
    transact(bundle, lock, message, *lines)
    if message.startswith("okfy publish") and fault("propose-after-refs"):
        propose_beside("during")
        die()
    if message.startswith("okfy publish") and fault("after-refs"):
        die()


def _publish(self, plan_id, steps, host):
    if fault("killed-ahead-of-lock"):       # after the Host's look, before this publication has the review lock
        subprocess.run([sys.executable, "-B", __file__, "propose-killed", str(root), "garden"],
                       stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=20)
    out = publish(self, plan_id, steps, Unasked() if fault("ignore-attempt") else host)
    if fault("lose-answer"):
        die()
    return {**out, "commit": "0" * 40} if fault("wrong-commit") else out


publication._transaction, publication_host.Plans.publish = _transaction, _publish


# --- the ledger

ledger_state, reconcile = publication.ledger_state, publication.reconcile


def _ledger_state(bundle):
    if fault("ledger-malformed"):
        return {**ledger_state(bundle), "extra": 1}
    if fault("ledger-stale"):
        stale = ledger_state(bundle)
        propose("meanwhile")
        return stale
    return ledger_state(bundle)


def _reconcile(bundle, expected):
    log("RECONCILE_LOG", json.dumps(expected))
    if fault("reconcile-refused"):
        return reconcile(bundle, {})
    if fault("reconcile-uncertain"):
        return {"version": 1, "error": "E_MEMORY_UNCERTAIN", "effect": "uncertain", "reason": "fixture"}
    if fault("reconcile-partial"):
        ledger = root / "meta/memory.jsonl"
        rest = publication.blob(bundle, "HEAD", "meta/memory.jsonl")[ledger.stat().st_size:]
        with ledger.open("ab") as out:
            out.write(rest[:len(rest) // 2])
        die()
    answer = reconcile(bundle, expected)
    if fault("reconcile-lost"):
        die()
    return {**answer, "extra": 1} if fault("reconcile-other") else answer


publication.ledger_state, publication.reconcile = _ledger_state, _reconcile


# --- the tools

list_tools, build_server = FastMCP.list_tools, server.build_server


async def _list_tools(self):
    if fault("list-fails"):
        raise RuntimeError("fixture: not now")
    return await list_tools(self)


def _build_server(*args, **options):
    mcp = build_server(*args, **options)
    if os.environ.get("NO_RECONCILE") == "1":
        mcp.remove_tool("okfy_publication_reconcile")
    return mcp


FastMCP.list_tools, server.build_server = _list_tools, _build_server

sys.exit(main(["serve", str(root)]))
