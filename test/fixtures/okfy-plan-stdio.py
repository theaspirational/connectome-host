"""A scripted, fictional OKFy child for the plan contract (extensions/bundle-memory/publication-plan.ts), over plain Git.

It is NOT OKFy and proves nothing about it: standard library only, no okfy core. It keeps what the Host relies on: steps in a
private view of the committed branch, one commit, `ready`, the intent, then one atomic change of the branch and the epoch.

`serve <bundle>`: MCP on stdio, one JSON object a line. FAULTS names a file with a JSON list; its first entry is taken by the
first place that has that name (null: a publication with no fault). LOCKED: while this file exists another writer has the
review lock. CALLS gets a line for each tool call and each answer of the Host. READY_S: how long an answer is waited for.
"""
import hashlib
import json
import os
import queue
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path

root = Path(sys.argv[2])
scratch = Path(os.environ["OKFY_PUBLICATION_SCRATCH"])
info = scratch.lstat()
assert scratch.is_absolute() and scratch.is_dir() and (os.name == "nt" or info.st_uid == os.getuid() and info.st_mode & 0o7777 == 0o700)
assert root not in scratch.parents
READY_S = float(os.environ.get("READY_S", "30"))
LEDGER, LOG, EPOCH, ZERO = "meta/memory.jsonl", "log.md", "refs/okfy/epoch", "0" * 40
out_lock, lock, answers, ended = threading.Lock(), threading.Lock(), {}, threading.Event()
next_id, plan = 0, None


class Refused(Exception):
    pass


def git(*args, data=None, env=None):
    # Never this process's own input: on Windows a child that gets it waits as long as it is read.
    return subprocess.run(["git", "-C", str(root), *args], check=True, capture_output=True, env={**os.environ, **(env or {})},
                          **({"stdin": subprocess.DEVNULL} if data is None else {"input": data})).stdout


def text(*args, **kw):
    return git(*args, **kw).decode().strip()


def branch():
    """The branch that is checked out, as OKFy takes it: a fork of the conversation puts the memory on one of its own."""
    return text("symbolic-ref", "HEAD")


def sha(data):
    return hashlib.sha256(data).hexdigest()


def canonical(value):
    return sha(json.dumps(value, sort_keys=True, ensure_ascii=True, separators=(",", ":")).encode())


def note(value):
    with open(os.environ["CALLS"], "a") as log:
        log.write(json.dumps(value) + "\n")


def faults():
    path = Path(os.environ["FAULTS"])
    return json.loads(path.read_text()) if path.exists() else []


def fault(name):
    left = faults()
    if left and left[0] == name:
        Path(os.environ["FAULTS"]).write_text(json.dumps(left[1:]))
        return True
    return False


def die():
    os.kill(os.getpid(), getattr(signal, "SIGKILL", 9))


def send(value):
    with out_lock:
        sys.stdout.write(json.dumps(value) + "\n")
        sys.stdout.flush()


def ask(method, **params):
    global next_id
    ident, next_id = next_id, next_id + 1
    waiting = answers[ident] = queue.Queue()
    if ended.is_set():
        raise Refused("the Host is gone")
    send({"jsonrpc": "2.0", "id": ident, "method": method, "params": params})
    try:
        answer = waiting.get(timeout=READY_S)
    except queue.Empty:
        raise Refused("the Host gave no answer") from None
    note({"host": method, "answer": answer and answer.get("result")})
    return answer and answer.get("result")


def tree(commit):
    out = {}
    for line in git("ls-tree", "-r", "-z", commit).decode().split("\0"):
        if line:
            meta, path = line.split("\t")
            out[path] = git("cat-file", "blob", meta.split()[2])
    return out


def pages(view):
    return {p[:-3]: b for p, b in view.items() if p.endswith(".md") and p.split("/")[0] in ("core", "notes")}


def live():
    return {p.relative_to(root).as_posix(): p.read_bytes() for d in ("core", "notes") for p in (root / d).rglob("*.md")}


class Plan:
    def __init__(self, ident, actor=None, label=None, span=None):
        # As OKFy forms it: the caller's word in the subject, its span and itself in trailers.
        self.message = "".join([f"memory({label})" if label else "memory", f": plan\n\nOkfy-Operation: {ident}",
                                f"\nOkfy-Span: {span[0]}-{span[1]}" if span else "", f"\nOkfy-Actor: {actor}" if actor else ""])
        self.id, self.ref, self.steps = ident, branch(), {}
        self.old = text("rev-parse", self.ref)
        self.view, self.rows, self.requests, self.first = tree(self.old), [], [], {}
        self.start = pages(self.view)

    def core(self):
        return [{"path": f"{i}.md", "sha256": sha(b), "content": b.decode()} for i, b in sorted(pages(self.view).items()) if i.startswith("core/")]

    def at(self, ident):
        body = self.view.get(f"{ident}.md")
        return "absent" if body is None else sha(body)


def step(name, a):
    p = plan
    if fault("step-dies"):
        die()
    if fault("step-refused"):
        raise Refused("E_UNKNOWN_TYPE")
    if fault("step-refused-frontmatter"):
        raise Refused("E_FRONTMATTER")
    if name == "okfy_write":
        ident, body = a["concept_id"], a["content"].encode()
        bases, changes = {ident: a["expect_sha256"]}, {ident: body}
    else:
        source, destination = a["source"], a.get("destination")
        links = [i for i, b in pages(p.view).items() if i != source and source.encode() in b]
        if a["action"] == "delete" and links and destination is None:
            raise Refused("E_LINKED")
        changes = {i: p.view[f"{i}.md"].replace(source.encode(), (destination or "").encode()) for i in links}
        if a["action"] == "move":
            changes[destination] = p.view.get(f"{source}.md", b"")
        changes[source] = None
        bases = a["bases"]
        if set(bases) != set(changes):
            raise Refused("E_BASES")
    if any(p.at(i) != base for i, base in bases.items()):
        raise Refused("E_WRITE_BASE_MOVED")
    request = canonical({"tool": name, "bases": bases, "arguments": {k: v for k, v in a.items() if k not in ("plan_id", "operation_id")}})
    effect = any((b is None) != (f"{i}.md" not in p.view) or p.view.get(f"{i}.md") != b for i, b in changes.items())
    if effect:
        for ident, body in changes.items():
            p.first.setdefault(ident, bases[ident])
            if body is None:
                del p.view[f"{ident}.md"]
            else:
                p.view[f"{ident}.md"] = body
            p.rows.append({"event": "accept", "origin": "agent-direct", "target": ident,
                           "base_sha256": None if bases[ident] == "absent" else bases[ident],
                           "receipt": {"id": p.id, "request": request, "operation": name, "sha256": p.at(ident)}})
        p.requests.append(request)
    p.steps[a["operation_id"]] = request
    out = {"effect": "staged" if effect else "no-op", "persisted": False, "channel": "plan", "plan_id": p.id, "step": len(p.steps),
           "operation_id": a["operation_id"], "request": request, "bases": bases, "versions": {i: p.at(i) for i in bases}, "replayed": False, "watched": p.core()}
    if fault("step-core-lie"):
        out["watched"] = [{"path": "core/forged.md", "sha256": sha(b"forged"), "content": "forged"}, *out["watched"]]
    if fault("step-replayed"):
        out["replayed"] = True
    if fault("step-committed"):
        out.update(effect="committed", persisted=True, channel="direct", commit=p.old)
    return out


def refs(attempt, commit, old, outcome):
    """The epoch, and the branch with it where there is a commit, in one transaction."""
    before = text("for-each-ref", "--format=%(objectname)", EPOCH) or ZERO
    blob = text("hash-object", "-w", "--stdin", data=json.dumps({"attempt": attempt, "epoch": before, "outcome": outcome, "commit": commit}).encode())
    lines = [f"update {EPOCH} {blob} {before}"] + ([f"update {branch()} {commit} {old}"] if commit else [])
    return before, blob, lambda: git("update-ref", "--stdin", data=("\n".join(lines) + "\n").encode())


def files(commit, old):
    """What the commit changed, into the working tree and the index."""
    for path in filter(None, git("diff-tree", "-r", "-z", "--name-only", "--no-commit-id", old, commit).decode().split("\0")):
        if subprocess.run(["git", "-C", str(root), "cat-file", "-e", f"{commit}:{path}"], stdin=subprocess.DEVNULL, capture_output=True).returncode:
            (root / path).unlink(missing_ok=True)
        else:
            (root / path).parent.mkdir(parents=True, exist_ok=True)
            data, live = git("cat-file", "blob", f"{commit}:{path}"), (root / path).read_bytes() if (root / path).exists() else b""
            if path == LEDGER and not live.startswith(data):        # proposals filed after the committed rows stay behind them
                data += live[len(git("cat-file", "blob", f"{old}:{path}")):]
            (root / path).write_bytes(data)
    git("read-tree", commit)


def publish(a):
    global plan
    p, plan = plan, None
    if a["steps"] != list(p.steps) or not p.steps:
        raise Refused("E_PLAN_STEPS")
    if fault("claims-commit"):
        return {"effect": "committed", "persisted": True, "commit": p.old, "operation_id": p.id, "steps": len(p.steps), "bases": {}, "versions": {}}
    if fault("uncertain"):
        return {"error": "E_MEMORY_UNCERTAIN", "effect": "uncertain", "operation_id": p.id, "message": "fixture"}
    net = {i: base for i, base in p.first.items() if p.at(i) != base}
    answer = {"persisted": bool(net), "channel": "plan", "operation_id": p.id, "steps": len(p.steps), "replayed": False,
              "bases": p.first, "versions": {i: p.at(i) for i in p.first}}
    if not net:
        fault(None)
        return {**answer, "effect": "no-op"}
    if branch() != p.ref or text("rev-parse", p.ref) != p.old or {k: v for k, v in live().items() if k.startswith("core/")} != {
            f"{i}.md": b for i, b in p.start.items() if i.startswith("core/")}:
        raise Refused("E_PLAN_MOVED")
    ledger, log = p.view[LEDGER], p.view[LOG]
    p.view[LEDGER] = ledger + b"".join(json.dumps(r).encode() + b"\n" for r in p.rows)
    p.view[LOG] = log + f"- plan {p.id}\n".encode()
    index = {"GIT_INDEX_FILE": str(scratch / "index")}
    git("read-tree", "--empty", env=index)
    git("update-index", "--index-info", env=index, data="".join(
        f"100644 {text('hash-object', '-w', '--stdin', data=b)}\t{path}\n" for path, b in p.view.items()).encode())
    new = text("commit-tree", text("write-tree", env=index), "-p", p.old, "-m", p.message)
    ready = {"version": 1, "plan_id": p.id, "ref": p.ref, "old": p.old, "new": new, "steps": a["steps"],
             "watched": {c["path"]: c["sha256"] for c in p.core()}, "request": canonical({"bases": p.first, "plan": p.requests})}
    for name, change in {"ready-old": {"old": "1" * 40}, "ready-ref": {"ref": "refs/heads/other"}, "ready-steps": {"steps": a["steps"][::-1] + ["x"]},
                         "ready-core": {"watched": {}}, "ready-request": {"request": "0" * 64}, "ready-plan": {"plan_id": ZERO},
                         "ready-extra": {"extra": 1}}.items():
        if fault(name):
            ready.update(change)
    if fault("die-before-ready"):
        die()
    if fault("stall-before-ready"):
        time.sleep(2.5)
    if fault("wait-at-ready"):
        note({"waiting": True})
        while not ended.is_set():
            time.sleep(0.02)
    got = ask("okfy/publication-ready", ready=ready)
    if fault("ready-twice"):
        got = ask("okfy/publication-ready", ready=ready)
    if not isinstance(got, dict) or list(got) != ["attempt"]:
        raise Refused("E_PUBLICATION_REFUSED")
    if fault("die-after-ready"):
        die()
    if fault("refuse-after-ready"):
        raise Refused("E_PLAN_MOVED")
    before, epoch, move = refs(got["attempt"], new, p.old, "published")
    intent = {"version": 2, "attempt": got["attempt"], "operation_id": p.id, "request": ready["request"], "ref": p.ref,
              "old": p.old, "new": new, "epoch": {"old": before, "new": epoch}, "memory": {"length": len(ledger), "sha256": sha(ledger)},
              "log": {"length": len(log), "sha256": sha(log)}, "plan": canonical([got["attempt"], new]), "phase": "intent", "outcome": "unknown"}
    for name, change in {"intent-new": {"new": "2" * 40}, "intent-v1": {"version": 1}, "intent-request": {"request": "0" * 64}}.items():
        if fault(name):
            intent.update(change)
    if ask("okfy/publication-record", intent=intent) != {"stored": True}:
        raise Refused("E_PUBLICATION_REFUSED")
    if fault("before-refs"):
        die()
    move()
    if fault("after-refs"):
        die()
    files(new, p.old)
    if fault("before-outcome"):
        die()
    ask("okfy/publication-record", intent={**intent, "phase": "settled", "outcome": "published"})
    if fault("lose-answer"):
        die()
    if fault("answer-uncertain"):
        return {"error": "E_MEMORY_UNCERTAIN", "effect": "uncertain", "operation_id": p.id, "message": "fixture"}
    if fault("core-drifts"):
        next((root / "core").rglob("*.md")).write_text("Somebody else.\n")
    fault(None)
    return {**answer, "effect": "committed", "commit": "0" * 40 if fault("wrong-commit") else new}


def left_locks():
    return sorted(str(p.relative_to(root)) for p in (root / ".git").rglob("*.lock"))


def uncertain(intent, message, locks=()):
    return {"error": "E_MEMORY_UNCERTAIN", "effect": "uncertain", "operation_id": intent["operation_id"], "message": message,
            **({"locks": list(locks)} if locks else {})}


def recover(intent, change=True):
    if Path(os.environ["LOCKED"]).exists():
        return uncertain(intent, "fixture: another writer holds the review lock")
    if left_locks():
        # Named by the read-only look alone, once.
        return uncertain(intent, "fixture: git is locked", [] if change and fault("locks-in-status") else left_locks())
    if not change:
        return {"phase": intent["phase"]}
    if fault("contradicts"):
        return uncertain(intent, "contradictory evidence: the epoch names this attempt with another commit")
    if branch() != intent["ref"]:
        return uncertain(intent, "HEAD names another branch than the intent")
    epoch = text("for-each-ref", "--format=%(objectname)", EPOCH)
    landed = intent["new"] in text("rev-list", "--first-parent", intent["ref"]).split("\n")
    if landed and epoch == (intent["epoch"]["old"] if intent["epoch"]["old"] != ZERO else ""):
        return uncertain(intent, "mixed refs: the branch has the commit, the epoch does not")
    if not landed and epoch == intent["epoch"]["new"]:
        return uncertain(intent, "mixed refs: the epoch says published, the branch's first-parent history lacks the commit")
    if landed:
        files(intent["new"], intent["old"])
        return {"outcome": "published", "intent": {**intent, "phase": "settled", "outcome": "published"}}
    refs(intent["attempt"], None, None, "not-published")[2]()
    return {"outcome": "not-published", "intent": {**intent, "phase": "fenced", "outcome": "not-published"}}


def ledger_state():
    whole, had = (root / LEDGER).read_bytes(), git("show", f"HEAD:{LEDGER}")
    extent = lambda b: {"length": len(b), "sha256": sha(b)}
    base = {"version": 1, "path": LEDGER, "head": text("rev-parse", "HEAD"), "file": extent(whole), "committed": extent(had)}
    rest = whole[len(had):]
    if not whole.startswith(had):
        return {**base, "state": "changed", "reason": "fixture", "pending": None, "torn": None}
    if whole.startswith(had) and all(json.loads(line)["event"] == "proposal" for line in rest.splitlines()):
        return {**base, "state": "valid", "reason": None, "pending": {**extent(rest), "rows": len(rest.splitlines())}, "torn": None}
    return {**base, "state": "invalid", "reason": "fixture", "pending": None, "torn": None}


def call(name, a):
    global plan
    if name == "okfy_publication_recover":
        return recover(a["intent"])
    if name == "okfy_publication_status":
        return recover(a["intent"], change=False)
    if name == "okfy_publication_ledger":
        return ledger_state()
    if name == "okfy_publication_reconcile":
        now = ledger_state()
        # As OKFy: a ledger that moved since the Host looked is refused, and the Host looks again.
        if now["state"] != "valid" or now != a["expected"]:
            return {"version": 1, "error": "E_LEDGER_RECONCILE", "effect": "refused"}
        return {"version": 1, "effect": "unchanged", "replayed": False, "reason": None, "completed": None, "fragment": None,
                "ledger": now, "interrupted": {"command": None, "missing_proposals": []}}
    if name == "okfy_publication_rebase":
        epoch = text("for-each-ref", "--format=%(objectname)", EPOCH)
        last = json.loads(text("cat-file", "blob", epoch))
        if a != {"epoch": epoch, "main": text("rev-parse", "HEAD")} or last["commit"] in text("rev-list", "--first-parent", "HEAD").split():
            return {"version": 1, "error": "E_PUBLICATION_REBASE", "effect": "refused", "reason": "fixture"}
        refs("fixture-rebase", None, None, "not-published")[2]()
        return {"version": 1, "effect": "rebased", "reason": None}
    if name == "okfy_query":
        return {"results": [], "omitted": []}
    if name == "okfy_plan_begin":
        if plan:
            raise Refused("E_PLAN_OPEN")
        assert a["watch"] == ["core/"]
        plan = Plan(a["plan_id"], a.get("actor"), a.get("label"), a.get("span"))
        out = {"version": 1, "effect": "open", "plan_id": plan.id, "ref": plan.ref, "old": plan.old, "watched": plan.core()}
        if fault("begin-core"):
            out["watched"] = []
        return out
    view = {f"{i}.md": b for i, b in pages(live()).items()}
    if a.get("plan_id") is not None:
        if not plan or plan.id != a["plan_id"]:
            raise Refused("E_PLAN_CLOSED")
        view = plan.view
    if name == "okfy_show":
        body = view.get(f"{a['concept_id']}.md")
        if body is None:
            return {"error": "E_MCP_REFUSAL", "message": f"concept not found: {a['concept_id']}"}
        return {"id": a["concept_id"], "content": body.decode(), "sha256": sha(body), "truncated": False}
    if name == "okfy_links":
        ident = a["concept_id"]
        return {"id": ident, "backlinks": [i for i, b in pages(view).items() if i != ident and ident.encode() in b]}
    if a.get("plan_id") is None:
        raise Refused("E_PLAN_REQUIRED")
    if name in ("okfy_write", "okfy_reorganize"):
        return step(name, a)
    if name == "okfy_plan_discard":
        plan = None
        return {"effect": "discarded"}
    if name == "okfy_plan_publish":
        return publish(a)
    raise Refused("E_FIXTURE")


def tool(ident, name, arguments):
    note({"call": name, **{k: arguments[k] for k in ("operation_id", "plan_id", "steps") if k in arguments}})
    with lock:
        try:
            out = call(name, arguments)
        except Refused as exc:
            out = {"error": str(exc), "message": f"fixture: {exc}", "effect": "refused", "way_out": "fixture"}
    send({"jsonrpc": "2.0", "id": ident, "result": {"content": [{"type": "text", "text": json.dumps(out)}]}})


NAMES = ["okfy_query", "okfy_show", "okfy_links", "okfy_write", "okfy_reorganize", "okfy_plan_begin", "okfy_plan_publish",
         "okfy_plan_discard", *(f"okfy_publication_{n}" for n in ("recover", "status", "ledger", "reconcile", "rebase"))]
TOOLS = [{"name": n, "description": "fixture; action=move|delete", "inputSchema": {"type": "object",
          "properties": {"watch": {}} if n == "okfy_plan_begin" and "NO_WATCH" not in os.environ
          else {"label": {}, "span": {}} if n == "okfy_write" else {}}} for n in NAMES if n != os.environ.get("WITHOUT")]

for line in sys.stdin:
    message = json.loads(line)
    ident, method = message.get("id"), message.get("method")
    if method is None:
        answers[ident].put(message)
    elif method == "initialize":
        send({"jsonrpc": "2.0", "id": ident, "result": {"protocolVersion": message["params"]["protocolVersion"],
              "capabilities": {"tools": {}}, "serverInfo": {"name": "okfy-plan-fixture", "version": "0"}}})
    elif method == "tools/list":
        send({"jsonrpc": "2.0", "id": ident, "result": {"tools": TOOLS}})
    elif method == "tools/call":
        threading.Thread(target=tool, args=(ident, message["params"]["name"], message["params"]["arguments"])).start()
ended.set()
for waiting in answers.values():
    waiting.put(None)
