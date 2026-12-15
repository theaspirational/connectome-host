# Clean Haiku / native Review through Host

Linux x86-64, Bun 1.4.3. Supply the Pilot **file** inputs for AF 0.34.0,
Context Manager 0.27.0 and Membrane 0.10.4, and Chronicle 0.6.0. AF must
include `test/companion/agent-framework-0.34.0-pilot-private-main-round.patch`
applied to the Pilot file artifact (not the registry package). The itinerary
also requires `test/companion/membrane-0.10.4-pilot-direct-transport.patch`
applied to the Membrane 0.10.4 Pilot file artifact's Bun source entry.
It installs the guard below the activity observer so the guard sees the
transport's actual Response before URL and redirect metadata are lost.
Without this seam, Pilot refuses before the SDK sends. Keep one
shared CM and Membrane. The checked-in default locks do not select the Pilot
inputs: select the file pins explicitly in the isolated Kitchen composition.
Do not interpret the widened package ranges as a lock for this profile. The
Host package does not apply or include these test companion patches on
install. A stock registry install alone cannot supply this Pilot path;
the composition needs the patched Membrane file artifact alongside patched
AF. Only the Bun source entry is patched and qualified here.

The recipe template is
[`haiku-native-recipe.sample.json`](../../../recipes/pilots/bundle-memory/haiku-native-recipe.sample.json).
Use a fresh Host data directory and a separate standalone OKFy bundle with
verified DNA, `MEMORY_BUNDLE_PATH` and `MEMORY_DNA_SHA256`. Set
`OKFY_MEMORY_COMMAND` to the absolute path of the pinned legacy stdio
launcher (`serve <bundle>`). Resolve the recipe's extension path to the
Host checkout's `extensions/bundle-memory/index.ts` if relocating the recipe.
Use the usual Host entrypoint (`bun src/index.ts <recipe> --headless` for
a resident service); no connector beside the scoped memory connector is
needed. Keep the recipe's native formatter, disabled clock and keepalive,
and no before-inference hooks. The fixture runs the standard batch entry
to exercise the same Host assembly with a disposable store; it does not
start a resident service.

With the exact closure already installed, run the single focused fixture:

```sh
test/fixtures/haiku-native-host/run.sh /absolute/path/to/bun-1.4.3
```

The fixture installs nothing. It runs `src/index.ts` with ordinary stdin
ingress, real recipe loading and connector isolation, and an in-process
fake Anthropic Messages transport. The preload requests one real AF
maintenance tick immediately before forwarding the batch teardown to the
real stop method. The key-shaped boot prerequisite is a noncredential
sentinel under a clean environment and network-denying seccomp filter;
no credential readers, external transport, agent services, or existing
state are used. Only bounded check results leave the fixture.

Three clean specimens share that integration: terminal unsigned
`no_change` advances its proven ordinary frontier; a complete lookup
proposal without `message_stop` does not issue a lookup or give credit;
a terminal response whose input carries an actual stored signed occurrence
does not credit that occurrence. The latter may advance an independently
proved unsigned prefix. None of these specimens qualifies rollover,
note writes, provider/account support, or signed-row coverage.

## One-shot headless itinerary

The sample recipe keeps the existing pressure-based native Review. For the
separate, default-off scheduling experiment, set
`extensions.bundle-memory.config.nativeReview.pilotItinerary: true` on a
copy of that recipe. Set `agent.allowedTools: []`, `agent.autoContinue: false`,
and `modules.history: false`. Set each of `modules.workspace`, `modules.wake`,
`modules.channelMode`, and `modules.subscriptionGc` to `false` explicitly.
Outside the opt-in profile, omission enables the default workspace mounts,
the wake gate, and subscription GC; channel mode defaults on when the wake
gate is enabled. In the opt-in profile all four must be explicitly off,
even though disabling the wake gate alone prevents channel mode from
starting. Keep any other optional modules, additional connectors, legacy
Review, review guidance, and diagnostics off. Use a fresh Chronicle.
Send one normal headless IPC text, wait for it to finish and go idle, and
then send the second. AF maintenance can then spend the single Review slot,
independent of pressure but still subject to first-round fit, native
completion and history proof. A failure, refusal or withdrawal does not
supply another slot.

The focused offline check uses the same runner and stock headless entrypoint:

```sh
test/fixtures/haiku-native-host/run.sh /absolute/path/to/bun-1.4.3 itinerary
```

The preload replaces transport and drives real AF maintenance at short
intervals, without changing admission. There must be no private opening at
startup or after A; B allows one complete private Messages round, and later
maintenance does not reopen it. A complete lookup, a complete single-note
plan, and a native tool call must not reach the instrumented memory connector,
change resident rows, or move the frontier. The recipe passes the scratch
marker path in the fake server's explicit environment. Before running the
specimens, a valid synthetic query through the same private memory client
must record a call at that path. An ordinary response truncated after its
terminal delta must not count as a successful exchange. For truncated A,
the IPC driver expects no ordinary speech and requires an explicit refusal
for B. It screens all events through shutdown for the private answer
canary and prompt marker.

The opt-in also guards the final serialized Anthropic SDK fetch. The
ordinary driver and shared private round each bind their actual attempt to
the itinerary; B and Review cannot spend before the prior whole replies have
committed. Set `ANTHROPIC_BASE_URL` to exactly
`http://127.0.0.1:8484/anthropic` (no trailing slash). Only the literal
`POST http://127.0.0.1:8484/anthropic/v1/messages` is
allowed, with a bounded (1 MiB UTF-8) SDK JSON string passed through unchanged,
native streaming Haiku, 1–1,024 max tokens, and no tool or tool-choice fields.
Redirects and reuse are refused/requested off at the fetch boundary. The
profile uses the existing Gate token in the SDK's `x-api-key` slot, not
client-side OAuth, auth overrides, route overrides, or proxies. The cap
counts client POSTs, not Gate's upstream attempts. The profile skips
automatic update checks and session naming, and does not allow operator
commands that can introduce more lanes. Ordinary raw provider-call logging is suppressed; Review still uses
the existing private response proof, isolation and content-free call log.

The fixture uses the approved literal URL only as an argument to its fake
transport under seccomp. It counts SDK attempts separately from fake POSTs,
compares the SDK-serialized string with what reached the fake, and tests
late wire mutation in both lanes, stale committed sequences, 3xx and
successful responses marked redirected or carrying the wrong final URL,
retryable status, truncated ordinary SSE, and no replacement/fourth send.
It also checks that a lifecycle-only subscriber receives direct refusals,
that SIGTERM prevents the first send after the exiting receipt, and that
SIGINT aborts a pending transport before that receipt. This is evidence for the
pinned Host/AF/Membrane/SDK call path, not network egress enforcement, an
approved transcript viewer, or raw-byte custody. It does not prove DNS/TLS,
actual socket behavior, no-swap/log isolation, or teardown. Ordinary
Chronicle writes and normal speech/IPC remain. Do not use this configuration
for a live run on the strength of this fixture.

## Offline readable preview

The original offline viewer specimen explicitly attaches its own process-local
preview in the preload. This is separate from the startup capability below.

```sh
test/fixtures/haiku-native-host/run.sh /absolute/path/to/bun-1.4.3 viewer
# Optional: save just the screened fixed synthetic specimen to a new file.
test/fixtures/haiku-native-host/run.sh /absolute/path/to/bun-1.4.3 viewer /absolute/path/to/new-synthetic-preview.html
```

The request observer reads the guard's already-validated, serialized SDK
body in A/B/Review order. It keeps only bounded rows in memory, never the
serialized body, headers, or unapproved field names or values. HTML follows
known JSON-field and array order; it does not claim provider-side prompt
order. Paths are local to this three-round preview, not provider identifiers.
The fixture permits literal synthetic text only at specific paths; where
a Host wrapper contains intervening runtime data it shows only the exact
allowlisted excerpt, marked as such. Nothing silently substitutes a
recreated prompt or fills a missing schema.

The response view runs after the adapter's complete-stream check (not proof
of Chronicle commit, successful Review or release approval). The fixed
specimen shows the pre-allowlisted fake answer; another valid, variable
fake Review answer goes through the same path but is not shown or saved.
With preview attached, the runner also checks that a late body refusal
produces no request rows; an ordinary redirected response and a pending
transport aborted at shutdown produce no response rows; and a private
response marked with a wrong final URL produces neither Review response
rows nor frontier credit. These controls spend no replacement slot.
The viewer does not affect transport, response validation, or admission.
HTML rendering itself does no I/O. Only the test runner can save the
screened synthetic artifact; the preview is explicitly not approved for
promotion. This fixture makes no claim about real-provider readiness or
process/environment custody.

## Operator startup capability (fixed synthetic manifest)

With the same reviewed local itinerary profile and pinned Linux x64 Bun
closure, normal `bun src/index.ts <local-recipe> --headless` may be given
`--pilot-preview-fd=<n>`. The trusted launcher must explicitly pass one
end of a connected Unix stream socket at descriptor 4 or higher and keep
the other end private. In a local probe, stock Bun 1.4.3 did not mark a
socket at FD 3 close-on-exec, so Host refused it. The Host refuses malformed/duplicate flags, use with
saved/default or non-itinerary recipes, and descriptors that aren't connected
local streams marked close-on-exec by the runtime. Do not reuse a stale
descriptor number on restart. No argument means no attachment, even when an
itinerary recipe and an idle extra descriptor are present.

The operator can send one ASCII `?` after the rounds of interest. Read one
JSON line, at most 256 KiB, and require a complete newline-terminated frame.
An early request may have missing rows; a blocked peer can receive no frame or
a short frame, which must be discarded. There are no retries, commands,
subscribers, durable writes, or listener on this path. An unused socket is
closed on shutdown. Treat rows as screened local observations, not delivery,
commit, provider rendering, or approved export. The pinned path/literal
manifest is public synthetic fixture text only; it cannot be supplied by the
recipe, credentials, environment, or IPC.

Run the offline startup check (no optional HTML save):

```sh
test/fixtures/haiku-native-host/run.sh /absolute/path/to/bun-1.4.3 startup-preview
```

For just the Gate-route changes, use `gate-route` instead. It exercises
the fixed screened snapshot, redirect refusal, and startup rejection
(including absent, direct, and trailing-slash bases) using only fakes.

It exercises the normal bind (no fixture preview injection), default-off and
rejected starts, the exec'd memory connector, the unchanged three guarded
sends, and a single in-memory snapshot with approved and withheld rows.
This is not an environment or raw-state custody test. Ordinary IPC and Host
state still have their existing behavior.

## Zulip ingress for the guarded itinerary

For the same blank, headless Haiku Pilot on the local Anthropic Gate, the
optional Zulip path uses the existing
[ordinary connector setup](../../../recipes/pilots/bundle-memory/README.md#ordinary-zulip-connector-opt-in)
and the stock MCPL wake and prose reply. It does not take text over IPC.

- Keep `nativeReview.pilotItinerary: true` and the tool-free itinerary profile
  above. Add `nativeReview.pilotZulip: { "channelId": "zulip:pilot", "topic": "Pilot test" }`
  (use the exact registered Zulip stream id and topic). Set `modules.wake: true`;
  keep workspace, channel mode, subscription GC and other optional modules off.
- Resolve exactly the stock opt-in `ordinaryConnectors.zulip: { "kind": "zulip" }`
  beside `memory`. The existing isolated stdio configuration and capability
  masks still apply. Do not use a control topic, other connectors or a wake judge.
- Use a quiet dedicated stream and topic. The two test messages should be
  plain text with an explicit personal mention, with B sent only after A has
  replied and gone idle. The wake rule admits mentions in the configured
  stream; the Host checks the topic against the stored row before any send.
  Ambient traffic does not wake the Pilot or earn credit. Unrelated stored
  traffic can invalidate the itinerary, and the stock connector uses its most
  recent incoming topic in the stream for prose routing, so do not run it
  amid concurrent topic traffic. A failed or interrupted attempt is not a retry.
- Ordinary credit requires the provider terminal, the stored reply, and the
  framework's publication completion for that same turn. Only then can the
  next slot open. After B, the existing one-shot Review is private; the same
  optional inherited preview descriptor is used only for the screened artifact.

Focused offline check (optional new absolute HTML output path):

```sh
test/fixtures/haiku-native-host/run.sh /absolute/path/to/bun-1.4.3 zulip /absolute/path/to/new-zulip-preview.html
```

The fake connector offers A as a closed-stream `push/event` and B via
`channels/incoming` after the normal reply opens the stream. It checks two
ordinary publications and no private publication; separate controls exercise
an ambient offer and a wrong-topic mention. No IPC command drives this
specimen. The provider boundary is faked, including its local Gate URL;
nothing here qualifies live Zulip routing, a provider account, or recovery
of a previously unconfirmed completion.

## Guarded Native Review note plan

```sh
test/fixtures/haiku-native-host/run.sh /absolute/path/to/bun-1.4.3 native-plan
```

Two additional disposable specimens reuse the ordinary Zulip fixture (not
the one-shot itinerary). Both run two matched private Messages rounds and
send one query, show and CAS update to the fake memory child. The second round
actually carries the shown note and its digest. The child commits the
synthetic note in scratch Git, returning either a matching direct receipt or
a receipt for the wrong operation. After Host exits, the fixture reopens
Chronicle: only the matching receipt earns durable frontier and pending
generation credit. Neither run cuts history or activates a generation. The confirmed specimen
also enables the fictional manifest and checks actual ordinary and both private
rounds in the same HTML, including the shown note in the second request. All
HTML effects stay unknown even when the independent cold-store checks pass.

## Fresh normal Pilot: fictional-text HTML

```sh
test/fixtures/haiku-native-host/run.sh /absolute/path/to/bun-1.4.3 passive
```

This mode uses the normal Zulip sample profile, a fresh fictional bundle,
the stock Host and actual native Review runner, fake Zulip stdio, and fake
Anthropic transport under the existing network-denying fixture. It checks
tool dispatch and prose, private terminal and frontier separately from the
HTML, and finds approved ordinary input/output and private opening/output
in their actual rows, with the observed tool/schema. It checks that
unapproved wrappers, tool arguments and synthetic identifiers are omitted.
Controls leave capture off, omit the manifest, use a nonempty data directory,
or precreate the output target; normal completion is still expected. The
private application verdict control is independent. The fixture deletes its
scratch files and does not return or publish the HTML.

The same runner's `fictional-plan` mode reuses the confirmed known-note
specimen, replacing screened capture with the new one-file tmpfs capture.
The driver checks the ordinary invocation/result and prose, both native
Review rounds' real tools and visible text, and absence of synthetic
connection markers and placeholders. The usual same-specimen cold
Chronicle/Git assertions are independent of the HTML. The synthetic
tmpfs capture is deleted, not exported.
