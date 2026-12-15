"""Fake connector stimulus only. Host maintenance, tools and turn loop are stock."""
import json
import os
import re
import signal
import subprocess
import sys
import time
from pathlib import Path

variant = os.environ["VARIANT"]
complete = os.getenv("CONNECTOME_FICTIONAL_PILOT_HTML")
output = Path(complete or "screened.html")
if variant == "passive-existing-output":
    output.write_text("existing file\n")
host = subprocess.Popen([*sys.argv[1:], "--socket-path", "ipc.sock"])


def events():
    try:
        return [json.loads(line) for line in Path("zulip.jsonl").read_text().splitlines()]
    except (OSError, ValueError):
        return []


def publishes():
    return [row for row in events() if row["event"] == "publish"]


def until(pred, reason, seconds=9):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline and host.poll() is None:
        if pred():
            return
        time.sleep(.05)
    raise RuntimeError(reason)


try:
    until(lambda: any(e.get("method") == "channels/register" and not e.get("error")
                      for e in events()), "Zulip did not register")
    for i in range(1, 4):
        # One ordinary actor, mentioning the agent. The larger fictional
        # messages build context pressure without changing the scheduler.
        with Path("zulip-commands").open("a") as out:
            out.write(f"mention {100+i} synthetic-ordinary-dynamic-canary " +
                      "Fictional notes describe a civic archive and its reading room. " * (1 if i == 1 else 125) + "\n")
        until(lambda: len(publishes()) >= i, f"no normal publication {i}")
        if Path("private-terminal").exists():
            break
    until(lambda: Path("private-terminal").is_file(), "no native Review terminal")
    assert Path("private-terminal").read_text() == "matched"
    assert not output.exists() or variant == "passive-existing-output", "wrote before exit"
    calls = [row for row in events() if row["event"] == "tools/call"]
    assert [row["name"] for row in calls] == ["send_message"], "ordinary send_message was not dispatched once"
    assert len(publishes()) == i and all("synthetic-prose-canary" in json.dumps(row) for row in publishes())
    assert "private-only-fixture-canary" not in json.dumps(events())
    outcome_prefix = "[bundle-memory] native-review-outcome="
    log = Path(os.environ["DATA_DIR"]) / "headless.log"

    def outcomes():
        # The code only: fixed fields (detail=, round=, pass=, cause=, ...) may follow it.
        return [outcome_prefix + line[len(outcome_prefix):].split(" ")[0]
                for line in log.read_text().splitlines() if line.startswith(outcome_prefix)]

    expected = {
        "passive-on": "credited",
        "passive-invalid-decision": "invalid-decision",
        "passive-plan-confirmed": "credited",
        "passive-plan-ambiguous": "write-unconfirmed",
    }.get(variant)
    if expected:
        until(lambda: len(outcomes()) > 0, "no live Review outcome")
    host.send_signal(signal.SIGTERM)
    assert host.wait(timeout=5) == 0
    assert outcomes() == ([outcome_prefix + expected] if expected else []), "wrong Review outcome"
    if complete:
        assert output.is_file(), "no complete fictional HTML"
        assert output.stat().st_mode & 0o777 == 0o600
        html = output.read_text()
        ordinary, *review = re.split(r'<h2>[0-9]+\. Native Review \(stream\)</h2>', html)
        assert ordinary.count("Ordinary (stream)</h2>") == i + 1
        assert len(review) == 2
        for phrase in ("Tool invocation", "Tool result", "synthetic-tool-argument-canary",
                       "synthetic-call", '{"result":"success","id":4242}',
                       "synthetic-ordinary-dynamic-canary", "synthetic-prose-canary-1"):
            assert phrase in ordinary, phrase
        for row in review:
            for phrase in ("[Host Memory Review: private pass]", "Private reader matched terminal",
                           "zulip--send_message", "synthetic send_message", "Input schema",
                           "private-only-fixture-canary-229end", "Effects: unknown"):
                assert phrase in row, phrase
        assert "Private OKFy read-only lookup results" in review[1]
        assert "Synthetic archive note." in review[1]
        assert "Synthetic archive note with reading room." in review[1]
        for phrase in ("[withheld]", "sse-synthetic-", "NOT-A-REAL-KEY"):
            assert phrase not in html, phrase
    elif variant in ("passive-on", "passive-plan-confirmed"):
        html = output.read_text()
        assert output.stat().st_mode & 0o777 == 0o600
        assert html.count("Ordinary (stream)</h2>") == i + 1
        ordinary, *review = re.split(r'<h2>[0-9]+\. Native Review \(stream\)</h2>', html)
        for phrase in ("zulip--send_message", "input_schema", "tool_use", "tool_result",
                       "Synthetic core.", "Fictional notes describe a civic archive and its reading room.",
                       "synthetic-prose-canary-1", "synthetic send_message"):
            assert phrase in ordinary, phrase
        assert len(review) == (2 if variant == "passive-plan-confirmed" else 1)
        for row in review:
            for phrase in ("private reader matched terminal", "[Host Memory Review: private pass]",
                           "zulip--send_message", "input_schema",
                           "Fictional notes describe a civic archive and its reading room.", "Effects: unknown"):
                assert phrase in row, phrase
        if variant == "passive-plan-confirmed":
            assert "archive reading room" in review[0]
            assert "Synthetic archive note." not in review[0]
            assert "Synthetic archive note." in review[1]
            assert "Synthetic archive note with reading room." in review[1]
            assert "private-only-fixture-canary" not in html
        else:
            assert "private-only-fixture-canary-229end" in review[0]
        assert "private-only-fixture-canary" not in ordinary
        for phrase in ("synthetic-ordinary-dynamic-canary", "synthetic-tool-argument-canary",
                       "synthetic-call", "sse-synthetic-", "NOT-A-REAL-KEY", "Synthetic Human"):
            assert phrase not in html, phrase
    elif variant in ("passive-off", "passive-no-manifest", "passive-stale-data",
                     "passive-invalid-decision", "passive-plan-ambiguous"):
        assert not output.exists()
    else:
        assert output.read_text() == "existing file\n"
except BaseException as error:
    if host.poll() is None:
        host.send_signal(signal.SIGTERM)
        try:
            host.wait(timeout=5)
        except subprocess.TimeoutExpired:
            host.kill()
            host.wait()
    with Path("failed").open("a") as out:
        out.write(" / " + str(error) + "\n")
    raise
