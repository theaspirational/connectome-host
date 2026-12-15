"""Drive the unmodified headless IPC protocol; provider bytes stay in preload."""
import json
import os
import signal
import socket
import subprocess
import sys
import time
from pathlib import Path

# The long worktree path cannot fit in sockaddr_un. Linux resolves this short
# relative pathname in the disposable shell cwd; the child uses the same cwd.
sock_path = "ipc.sock"
deadline = time.monotonic() + 12
variant = os.environ["VARIANT"]
zulip = variant.startswith("itinerary-startup-zulip")
zulip_negative = next((kind for kind in ("ambient", "other-topic") if variant.endswith(kind)), None)
launch = [*sys.argv[1:], "--socket-path", sock_path]
source = next(arg for arg in reversed(launch) if arg.endswith("/recipe.json"))
saved_recipe = Path("data/.recipe.json")


def reject_startup():
    def refused(args, fds=(), reason="Pilot preview requires", env=None):
        result = subprocess.run(args, pass_fds=fds, capture_output=True, timeout=3, env=env)
        if (result.returncode != 1 or reason.encode() not in result.stderr
                or Path(sock_path).exists() or Path("counts").exists()):
            raise RuntimeError(f"invalid preview startup did not refuse before AF with: {reason}")

    seed = b'{ "name": "Prior fixture", "agent": {"systemPrompt": "Prior fixture prompt"} }\n'
    failures = []
    for previous in (None, seed):
        if previous is not None:
            saved_recipe.parent.mkdir(exist_ok=True)
            saved_recipe.write_bytes(previous)
        with open("not-a-socket", "w+") as file:
            refused([*launch, f"--pilot-preview-fd={file.fileno()}"], (file.fileno(),),
                    "close-on-exec connected local stream socket")
            # The child shares the open file description and its offset.
            if os.fstat(file.fileno()).st_size:
                raise RuntimeError("preview wrote to a regular file")
        if previous is None and os.path.lexists(saved_recipe):
            failures.append("invalid descriptor created an absent saved recipe")
        if previous is not None and (not saved_recipe.is_file() or saved_recipe.read_bytes() != previous):
            failures.append("invalid descriptor overwrote the seeded saved recipe")
    if failures:
        raise RuntimeError("; ".join(failures))
    refused([*launch, "--pilot-preview-fd=10000"], reason="close-on-exec connected local stream socket")
    refused([*launch, "--pilot-preview-fd=1"])
    with socket.socket(socket.AF_UNIX) as listener:
        listener.bind("not-connected.sock")
        listener.listen()
        refused([*launch, f"--pilot-preview-fd={listener.fileno()}"], (listener.fileno(),),
                "close-on-exec connected local stream socket")
    peer, fd = socket.socketpair()
    with peer, fd:
        option = f"--pilot-preview-fd={fd.fileno()}"
        for base in (None, "https://api.anthropic.com", "http://127.0.0.1:8484/anthropic/"):
            env = os.environ.copy()
            env.pop("ANTHROPIC_BASE_URL")
            if base is not None:
                env["ANTHROPIC_BASE_URL"] = base
            refused([*launch, option], (fd.fileno(),), "requires the exact local Anthropic Gate base", env=env)
        if saved_recipe.read_bytes() != seed:
            raise RuntimeError("wrong Gate base overwrote the seeded saved recipe")
        refused([*launch, option, option], (fd.fileno(),))
        refused([arg for arg in launch if arg != "--headless"] + [option], (fd.fileno(),))
        refused([*launch, "--no-recipe", option], (fd.fileno(),))
        # A saved/default recipe cannot grant possession even with the flag.
        refused([arg for arg in launch if arg not in (source, sock_path, "--socket-path")] + [option],
                (fd.fileno(),))
        recipe = json.loads(Path(source).read_text())
        recipe["modules"]["history"] = True
        Path("wrong-profile.json").write_text(json.dumps(recipe))
        refused(["wrong-profile.json" if arg == source else arg for arg in launch] + [option], (fd.fileno(),),
                "Pilot Review itinerary requires the headless, tool-free native Haiku profile")
        if saved_recipe.read_bytes() != seed:
            raise RuntimeError("wrong profile overwrote the seeded saved recipe")
        recipe["extensions"]["bundle-memory"]["config"]["nativeReview"]["pilotItinerary"] = False
        recipe["agent"]["systemPrompt"] = "https://synthetic-wrong-profile.invalid/prompt"
        Path("non-itinerary.json").write_text(json.dumps(recipe))
        refused(["non-itinerary.json" if arg == source else arg for arg in launch] + [option], (fd.fileno(),))
        peer.settimeout(0.05)
        try:
            peer.recv(1)
        except TimeoutError:
            pass
        else:
            raise RuntimeError("rejected startup consumed operator capability")
    Path("passed").touch()


if variant == "itinerary-startup-invalid":
    try:
        reject_startup()
    except RuntimeError as error:
        Path("failed").write_text(str(error) + "\n")
        raise
    sys.exit(0)


preview_peer = None
if variant.startswith("itinerary-startup-"):
    preview_peer, inherited = socket.socketpair()
    identity = os.readlink(f"/proc/self/fd/{inherited.fileno()}")
    Path("child-sockets").unlink(missing_ok=True)  # Ignore the detector control.
    if variant != "itinerary-startup-off":
        launch.append(f"--pilot-preview-fd={inherited.fileno()}")
    host = subprocess.Popen(launch, pass_fds=(inherited.fileno(),))
    inherited.close()
else:
    host = subprocess.Popen(launch)


def check_handoff():
    if preview_peer is None:
        return
    if identity in json.loads(Path("child-sockets").read_text()):
        raise RuntimeError("actual memory connector inherited the operator socket")
    expected_recipe = {"$unresolved": True, **json.loads(Path(source).read_text())}
    if json.loads(saved_recipe.read_text()) != expected_recipe or saved_recipe.stat().st_mode & 0o777 != 0o600:
        raise RuntimeError("successful start did not save the explicit unresolved recipe at mode 0600")

    def files():
        return {p: (p.stat().st_size, p.stat().st_mtime_ns) for p in Path.cwd().rglob("*")
                if p.is_file() and p.name not in ("counts", "terminal")}

    if variant == "itinerary-startup-unused":
        return
    before = files()
    preview_peer.sendall(b"?")
    if variant == "itinerary-startup-off":
        preview_peer.settimeout(0.1)
        try:
            preview_peer.recv(1)
        except TimeoutError:
            return
        raise RuntimeError("default-off Host handled the descriptor")
    preview_peer.settimeout(2)
    with preview_peer.makefile("rb") as reader:
        wire = reader.read(256 * 1024 + 1)
    if len(wire) > 256 * 1024 or wire.count(b"\n") != 1 or not wire.endswith(b"\n"):
        raise RuntimeError("expected one bounded projection frame followed by EOF")
    rounds = json.loads(wire)
    if [r["lane"] for r in rounds] != ["A", "B", "Review"] or not all(
            r["toolSchemaAbsent"] and r["request"] and r["response"] for r in rounds):
        raise RuntimeError("missing screened rows")
    if zulip:
        values = {row["path"]: row["value"] for r in rounds for part in ("request", "response") for row in r[part]}
        if any(values.get(path) != value for path, value in {
            "A/response/content/0/text": "Thursday noted.",
            "B/response/content/0/text": "Archive noted.",
            "Review/response/content/0": "Omitted (opaque reasoning/signature)",
            "Review/response/content/1/text": '{"action":"no_change","summary":"No durable fixture update.","candidates":[]}',
        }.items()):
            raise RuntimeError("wrong projected Zulip fixture literals")
        if before != files() or any(marker in wire for marker in (
            b"NOT-A-REAL-KEY", b"synthetic-unknown-", b"Synthetic Human", b"Pilot offline",
            b"zulip_msg_", b"c3ludGhldGljLXNpZ25lZC", b"Synthetic meeting is on Thursday.",
            b"Synthetic draft is in the archive.",
        )):
            raise RuntimeError("Zulip projection leaked a field or wrote a file")
        renderer = Path(__file__).with_name("render-preview.ts")
        with open("synthetic-preview.html", "xb", opener=lambda path, flags: os.open(path, flags, 0o600)) as artifact:
            subprocess.run([launch[0], "--no-env-file", "-e",
                            'const {renderPilotPreview} = await import(process.argv[1]); '
                            'process.stdout.write(renderPilotPreview(JSON.parse(await Bun.stdin.text())));',
                            str(renderer)], input=wire, stdout=artifact, check=True, timeout=2)
        return
    rows = {row["path"]: row for r in rounds for part in ("request", "response") for row in r[part]}
    omitted = "Omitted (not allowlisted)"
    expected = {
        "A/request/system/0/text": "A fictional archive team.",
        "A/request/messages/0/content/1/text": omitted,
        "A/request/messages/0/@field-2": "Omitted (unsupported shape)",
        "A/response/content/0/text": "Thursday noted.",
        "B/response/content/0/text": "Archive noted.",
        "Review/response/content/0": "Omitted (opaque reasoning/signature)",
        "Review/response/content/1/text": (
            omitted if variant.endswith("-variable") else
            '{"action":"no_change","summary":"No durable fixture update.","candidates":[]}'
        ),
    }
    if any(rows.get(path, {}).get("value") != value for path, value in expected.items()):
        raise RuntimeError("wrong literal or omission in projection")
    dna = rows["A/request/system/0/text"]
    review = rows["Review/request/messages/4/content/1/text"]
    if dna.get("excerpt") is not True or review.get("excerpt") is not True or review["value"] != (
            "[Host Memory Review: private pass] This message comes from the Host, not from a conversation participant."):
        raise RuntimeError("unqualified excerpt")
    if any(x in wire for x in (b"NOT-A-REAL-KEY", b"synthetic-unknown-", b"private-only-fixture-canary",
                               b"Variable fixture summary", b"c3ludGhldGljLXNpZ25lZC", b"sse-synthetic",
                               b"Synthetic meeting is on Thursday.", b"Synthetic draft is in the archive.")):
        raise RuntimeError("raw or unapproved bytes in projection")
    if before != files():
        raise RuntimeError("handoff wrote a file")

failure_hits = {
    "itinerary-truncated-ordinary": 1, "itinerary-invalid-wire": 0,
    "itinerary-redirect": 1, "itinerary-throttle": 1,
    "itinerary-redirected-success": 1, "itinerary-wrong-final-url": 1,
    "itinerary-viewer-invalid-wire": 0, "itinerary-viewer-redirected-success": 1,
}.get(variant)
speech = []
private_markers = (
    "private-only-fixture-canary-229end", "[Host Memory Review: private pass]",
    "No durable fixture update.", "Variable fixture summary.",
)


def until(condition):
    while time.monotonic() < deadline and host.poll() is None:
        if condition():
            return
        time.sleep(0.025)
    raise RuntimeError("headless itinerary fixture timed out or Host quit")


def read_counts(expected, phase, minimum):
    try:
        counts = json.loads(Path("counts").read_text())
    except (OSError, ValueError):
        return False
    if counts["requests"] > expected:
        raise RuntimeError("unexpected early or repeated Messages request")
    return counts["requests"] == expected and counts["ticks"][phase] >= minimum


try:
    if zulip:
        def connector_events():
            try:
                return [json.loads(line) for line in Path("zulip.jsonl").read_text().splitlines()]
            except (OSError, ValueError):
                return []

        def offer(message_id, body, kind="mention"):
            with Path("zulip-commands").open("a") as commands:
                commands.write(f"{kind} {message_id} {body}\n")

        def replies():
            return [(e["channelId"], e["topic"], e["content"]) for e in connector_events() if e["event"] == "publish"]

        until(lambda: any(e.get("method") == "channels/register" and not e.get("error")
                          for e in connector_events()) and read_counts(0, 0, 2))
        if any(identity in e["sockets"] for e in connector_events() if e["event"] == "child-sockets"):
            raise RuntimeError("Zulip connector inherited the operator socket")
        if zulip_negative:
            offer(101, "This must not use an itinerary slot.", kind=zulip_negative)
            until(lambda: any(e.get("method") == "push/event" for e in connector_events()))
            prior_ticks = json.loads(Path("counts").read_text())["ticks"][0]
            until(lambda: read_counts(0, 0, prior_ticks + 3))
            host.send_signal(signal.SIGTERM)
            if host.wait(timeout=4) or replies():
                raise RuntimeError("negative Zulip specimen published or failed")
            sys.exit(0)
        offer(101, "Synthetic meeting is on Thursday.")
        until(lambda: len(replies()) == 1 and read_counts(1, 1, 3))
        offer(102, "Synthetic draft is in the archive.")
        until(lambda: len(replies()) == 2 and read_counts(3, 3, 3))
        check_handoff()
        host.send_signal(signal.SIGTERM)
        if host.wait(timeout=4):
            raise RuntimeError("Host did not shut down cleanly")
        published = replies()
        if [(channel, topic) for channel, topic, _ in published] != [("zulip:general", "Pilot offline")] * 2 or not all(
            expected in json.dumps(content) for (_, _, content), expected in zip(
                published, ("Thursday noted.", "Archive noted."))
        ) or any(marker in json.dumps(connector_events()) for marker in private_markers):
            raise RuntimeError("unexpected Zulip publication")
        sys.exit(0)
    with socket.socket(socket.AF_UNIX) as client:
        def connect():
            try:
                client.connect(sock_path)
                return True
            except (FileNotFoundError, ConnectionRefusedError):
                return False

        def send(event):
            client.sendall((json.dumps(event) + "\n").encode())

        def events(stream):
            for line in stream:
                event = json.loads(line)
                if any(marker in json.dumps(event) for marker in private_markers):
                    raise RuntimeError("private marker escaped through IPC")
                if event.get("type") == "inference:speech":
                    speech.append((event.get("agentName"), event.get("content")))
                if event.get("lane") in ("A", "B", "Review") or "toolSchemaAbsent" in event:
                    raise RuntimeError("projection escaped through ordinary IPC")
                yield event

        def completed(incoming, count):
            for event in incoming:
                if event.get("type") == "lifecycle" and event.get("phase") == "idle" and event.get("texts") == count:
                    return
            raise RuntimeError("Host exited before idle")

        def exiting(incoming, reason):
            for event in incoming:
                if (event.get("type"), event.get("phase"), event.get("reason")) == ("lifecycle", "exiting", reason):
                    return
            raise RuntimeError("missing shutdown receipt")

        def refused_before_snapshot(incoming, reason):
            corr_id = "after-" + reason
            send({"type": "describe", "corrId": corr_id})
            refused = False
            for event in incoming:
                if event.get("type") == "pilot-refusal" and event.get("reason") == reason:
                    refused = True
                if event.get("type") == "snapshot" and event.get("corrId") == corr_id:
                    if not refused:
                        raise RuntimeError("snapshot arrived without requester refusal")
                    return
            raise RuntimeError("missing snapshot")

        until(connect)
        client.settimeout(5)
        with client.makefile() as stream:
            incoming = events(stream)
            expected = [] if failure_hits is not None else [("PilotAgent", "Thursday noted.")]
            until(lambda: read_counts(0, 0, 2))
            first_text = {"type": "text", "content": "Synthetic meeting is on Thursday."}
            if variant == "itinerary-signal-idle" or variant.endswith("-signal-in-flight"):
                in_flight = variant.endswith("-signal-in-flight")
                if in_flight:
                    send(first_text)
                    until(Path("transport-pending").exists)
                shutdown_signal = signal.SIGINT if in_flight else signal.SIGTERM
                host.send_signal(shutdown_signal)
                exiting(incoming, shutdown_signal.name)
                # This marker is written synchronously by the fake fetch's
                # actual signal listener, not by AF stop or SDK cleanup.
                aborted_at_receipt = Path("transport-aborted").exists()
                send({"type": "text", "content": "Unexpected input during withdrawal."} if in_flight else first_text)
                saw_refusal = False
                for event in incoming:
                    if event.get("type") == "pilot-refusal" and event.get("reason") == "itinerary-closed":
                        saw_refusal = True
                if not saw_refusal or (in_flight and not aborted_at_receipt):
                    raise RuntimeError("shutdown receipt did not witness Pilot withdrawal")
                if speech or host.wait(timeout=4):
                    raise RuntimeError("unexpected speech or unclean signal shutdown")
                sys.exit(0)
            send(first_text)
            completed(incoming, 1)
            if speech != expected:
                raise RuntimeError("unexpected first ordinary IPC speech")
            first = 1 if failure_hits is None else failure_hits
            until(lambda: read_counts(first, first, 2))
            send({"type": "text", "content": "Synthetic draft is in the archive."})
            if failure_hits is not None:
                if not any(e.get("type") == "pilot-refusal" for e in incoming):
                    raise RuntimeError("failed A did not close admission")
            else:
                completed(incoming, 2)
                expected.append(("PilotAgent", "Archive noted."))
            if failure_hits is not None:
                final = failure_hits
            elif variant in ("itinerary-invalid-review-wire", "itinerary-stale-review-sequence"):
                final = 2
            else:
                final = 3
            until(lambda: read_counts(final, final, 3))
            if failure_hits is None:
                # The command reply is not a subscribed trace. Use describe
                # as a barrier so a missing refusal isn't just a timeout.
                send({"type": "subscribe", "events": ["lifecycle"]})
                send({"type": "text", "content": "Unexpected third ordinary input."})
                refused_before_snapshot(incoming, "itinerary-closed")
                send({"type": "command", "command": "/quit"})
                refused_before_snapshot(incoming, "unsupported-command")
            check_handoff()
            send({"type": "shutdown"})
            exiting(incoming, "shutdown:graceful")
            if variant == "itinerary-startup-unused":
                preview_peer.settimeout(1)
                if preview_peer.recv(1) != b"":
                    raise RuntimeError("unused capability did not close silently on shutdown")
            for _ in incoming:
                pass
            if speech != expected:
                raise RuntimeError("unexpected IPC speech")
        if host.wait(timeout=4):
            raise RuntimeError("Host did not shut down cleanly")
finally:
    if preview_peer is not None:
        preview_peer.close()
    if host.poll() is None:
        host.terminate()
        try:
            host.wait(timeout=2)
        except subprocess.TimeoutExpired:
            host.kill()
            host.wait()
