"""A scripted stand-in for OKFy's MCP adapter over the REAL okfy core (PYTHONPATH), fictional data only.

`provision <bundle> <sample dir>` makes a synthetic pack. `serve <bundle>` speaks the publication contract
(extensions/bundle-memory/publication-link.ts) on stdio, one JSON object a line. The file named by FAULT_FILE
says where the next publication is interrupted; it is removed when it is used. `propose <bundle> <name>` files a
fictional pending proposal, as any other session would; `propose-killed` is one killed in the middle of its ledger row.

The core this runs over (1cb44a8a) answers E_MEMORY_UNCERTAIN to a write that meets unreadable pending rows, and does
so here too. LEDGER_CODE makes the FIXTURE, not OKFy, give the later code E_PUBLICATION_LEDGER_UNREADABLE instead: a JSON
object laid over that answer (`{}` as agreed; a null takes a key out). It stands in for an OKFy that has the code.

RECONCILE_LOG gets a line for each `okfy_publication_reconcile` request, and NO_RECONCILE=1 does not offer the tool.
"""
import json
import os
import queue
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path
from shutil import copytree

from okfy import evolution, frontmatter, memory, proposals, publication
from okfy.archetype import load_archetype
from okfy.bundle import Bundle
from okfy.gitenv import run_git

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
            os.kill(os.getpid(), signal.SIGKILL)

    memory.os = HalfWrite()
    propose(sys.argv[3])
    sys.exit("the row was not written by okfy.memory")

out_lock, answers, next_id = threading.Lock(), {}, 0
scratch = os.environ.get("OKFY_PUBLICATION_SCRATCH")
bare = os.environ.get("NO_PUBLICATION") == "1"


def fault(name):
    path = Path(os.environ["FAULT_FILE"])
    if path.exists() and path.read_text() == name:
        path.unlink()
        return True
    return False


def die():
    os.kill(os.getpid(), signal.SIGKILL)


def send(value):
    with out_lock:
        sys.stdout.write(json.dumps(value) + "\n")
        sys.stdout.flush()


class Host:
    def __init__(self, attempt):
        self.attempt, self.scratch, self.calls = attempt, Path(scratch), 0

    def record(self, intent):
        global next_id
        self.calls += 1
        if self.calls == 1 and fault("before-intent"):
            die()
        if self.calls == 1 and fault("stall-before-intent"):
            time.sleep(3)
        if self.calls == 2 and fault("before-outcome"):
            die()
        if self.calls == 2 and fault("outcome-unrecorded"):
            raise RuntimeError("fixture: the outcome was not sent")
        ident, next_id = next_id, next_id + 1       # from 0: these IDs may equal the Host's own
        waiting = answers[ident] = queue.Queue()
        send({"jsonrpc": "2.0", "id": ident, "method": "host/command",
              "params": {"command": "okfy/publication-record", "intent": intent}})
        answer = waiting.get(timeout=20)
        if answer.get("result") != {"stored": True}:
            raise RuntimeError("the Host did not store the intent")
        if self.calls == 1 and fault("after-intent"):
            die()
        if self.calls == 1 and fault("propose-after-intent"):
            propose_beside("during")
            die()


transact = publication._transaction


def _transaction(bundle, lock, message, *lines):
    if message.startswith("okfy publish") and fault("stall-before-refs"):
        time.sleep(3)
    transact(bundle, lock, message, *lines)
    if message.startswith("okfy publish") and fault("propose-after-refs"):
        propose_beside("during")
        die()
    if message.startswith("okfy publish") and fault("after-refs"):
        die()


publication._transaction = _transaction


met = threading.local()
pending_rows = evolution.pending_rows


def _pending_rows(data):
    rows, reason = pending_rows(data)
    try:
        evolution._rows(data)
    except ValueError:
        met.unreadable = True
    return rows, reason


evolution.pending_rows = _pending_rows


def ledger_code(out, host, operation_id):
    """LEDGER_CODE's answer in place of `out`, only where the core met unreadable pending rows before any intent."""
    if "LEDGER_CODE" not in os.environ or not met.unreadable or host is None or host.calls or out.get("effect") != "uncertain":
        return out
    out = {"error": "E_PUBLICATION_LEDGER_UNREADABLE", "effect": "uncertain", "operation_id": operation_id,
           "message": "fixture words that no Host compares", "way_out": "fixture", **json.loads(os.environ["LEDGER_CODE"])}
    return {key: value for key, value in out.items() if value is not None}


def reconcile(bundle, expected):
    with open(os.environ["RECONCILE_LOG"], "a") as log:
        log.write(json.dumps(expected) + "\n")
    if fault("reconcile-refused"):
        return publication.reconcile(bundle, {})
    if fault("reconcile-uncertain"):
        return {"version": 1, "error": "E_MEMORY_UNCERTAIN", "effect": "uncertain", "reason": "fixture"}
    if fault("reconcile-partial"):
        ledger = root / "meta/memory.jsonl"
        rest = publication.blob(bundle, "HEAD", "meta/memory.jsonl")[ledger.stat().st_size:]
        with ledger.open("ab") as out:
            out.write(rest[:len(rest) // 2])
        die()
    answer = publication.reconcile(bundle, expected)
    if fault("reconcile-lost"):
        die()
    if fault("reconcile-other"):
        return {**answer, "extra": 1}
    return answer


def call(name, a):
    bundle = Bundle(root)
    if name == "okfy_publication_ledger":
        if fault("ledger-malformed"):
            return {**publication.ledger_state(bundle), "extra": 1}
        if fault("ledger-stale"):
            stale = publication.ledger_state(bundle)
            propose("meanwhile")
            return stale
        return publication.ledger_state(bundle)
    if name == "okfy_publication_reconcile":
        return reconcile(bundle, a["expected"])
    if name == "okfy_publication_recover":
        return publication.recover(bundle, a["intent"])
    if fault("uncertain"):
        return {"error": "E_MEMORY_UNCERTAIN", "effect": "uncertain", "operation_id": a["operation_id"],
                "message": "notes/room changed during planning"}
    host = Host(a["attempt"]) if a.get("attempt") else None
    if fault("killed-ahead-of-lock"):       # after the Host's look, before this write has the review lock
        subprocess.run([sys.executable, "-B", __file__, "propose-killed", str(root), "garden"],
                       stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=20)
    met.unreadable = False
    if name == "okfy_write":
        if fault("ignore-attempt"):
            host = None
        return ledger_code(proposals.write_direct(
            bundle, a["concept_id"], actor=a["actor"], expect_sha256=a["expect_sha256"], text=a["content"],
            note=a.get("note", ""), evidence=a.get("evidence"), operation_id=a["operation_id"], host=host,
            archetype=lambda: load_archetype("decision-support")), host, a["operation_id"])
    if name == "okfy_reorganize":
        return ledger_code(evolution.reorganize(
            bundle, action=a["action"], source=a["source"], destination=a.get("destination"), bases=a["bases"],
            actor=a["actor"], operation_id=a["operation_id"], archetype=lambda: load_archetype("decision-support"), host=host),
            host, a["operation_id"])
    raise ValueError(f"E_FIXTURE: no tool {name}")


def tool(ident, name, arguments):
    try:
        out = call(name, arguments)
    except ValueError as exc:
        code, _, _ = str(exc).partition(":")
        out = {"error": code, "message": str(exc), "effect": "refused"}
    writes = not name.startswith("okfy_publication_")      # the Host asks those by itself, at any time
    if writes and fault("lose-answer"):
        die()
    if writes and fault("wrong-commit"):
        out = {**out, "commit": "0" * 40}
    send({"jsonrpc": "2.0", "id": ident, "result": {"content": [{"type": "text", "text": json.dumps(out)}]}})


attempt = {"attempt": {"anyOf": [{"type": "string"}, {"type": "null"}], "default": None}} if scratch and not bare else {}
TOOLS = [{"name": n, "description": "fixture", "inputSchema": {"type": "object", "properties": attempt}}
         for n in ("okfy_write", "okfy_reorganize")]
if attempt:
    TOOLS += [{"name": f"okfy_publication_{n}", "description": "fixture", "inputSchema": {"type": "object"}}
              for n in ("recover", "ledger", *([] if os.environ.get("NO_RECONCILE") == "1" else ["reconcile"]))]

for line in sys.stdin:
    message = json.loads(line)
    ident, method = message.get("id"), message.get("method")
    if method is None:
        answers[ident].put(message)
        if os.environ.get("ACK_LOG"):
            with open(os.environ["ACK_LOG"], "a") as log:
                log.write(json.dumps(message.get("result") or "refused") + "\n")
    elif method == "initialize":
        send({"jsonrpc": "2.0", "id": ident, "result": {
            "protocolVersion": message["params"]["protocolVersion"], "capabilities": {"tools": {}},
            "serverInfo": {"name": "okfy-publication-fixture", "version": "0"}}})
    elif method == "tools/list" and fault("list-fails"):
        send({"jsonrpc": "2.0", "id": ident, "error": {"code": -32000, "message": "fixture: not now"}})
    elif method == "tools/list":
        send({"jsonrpc": "2.0", "id": ident, "result": {"tools": TOOLS}})
    elif method == "tools/call":
        threading.Thread(target=tool, args=(ident, message["params"]["name"], message["params"]["arguments"])).start()
