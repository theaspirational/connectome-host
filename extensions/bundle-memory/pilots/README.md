# Offline bundle-memory pilot

> For the step-by-step Linux x64 install, provisioning, and preflight guide, see
> [`QUICKSTART.md`](./QUICKSTART.md).

The sample is a single-agent, single-branch, mock-provider recipe for a **new**
synthetic bundle. Qualification is limited to the offline TUI/stdio pilot.
It is not a migration or a multi-user access-control system.

Run from the host checkout, with its locked JS dependencies installed:

```sh
OKFY_REPO=/absolute/local/okfy-checkout \
OKFY_PYTHON=/absolute/path/to/mcp-venv/bin/python \
BUN=/absolute/path/to/bun extensions/bundle-memory/scripts/check-bundle-memory.sh
```

The runner extracts the specified OKFy **Git object**, not the checkout's
working files. It needs Git, Bash, Bun, Python with OKFy's core and MCP
dependencies, and no network. It uses an empty HOME, fresh synthetic corpus,
local stdio, and disposable Chronicle and Git stores. The pinned integration
case is skipped by plain `bun test` without the runner. Add
`TERMINAL_SESSIONS_ROOT=/absolute/terminal-sessions-closure` and
`TERMINAL_SESSIONS_NODE=/absolute/node` (one that loads the closure's
`node-pty`) for the actual-shell case below. It starts its own session daemon
on 127.0.0.1 port 0 with a synthetic token file, empty HOME and work
directory, and takes the port from the loopback listening socket that child
itself holds (Linux `/proc`), before dialling anything; it then runs one
command that writes a work file and stops the daemon. It contacts no other
listener.

## Seed and pin DNA (fresh pilot only)

Use the pinned OKFy `okfy-memory-profile.sample.json` as **provisioning input**,
not as an `okfy-mcp --profile` file. In the bundle's `meta/purpose.md`, use
`write_policy: proposals` with the supplied `direct` mapping **exactly**: only
`core/` and `notes/` are allowed prefixes, with no type lane, preedit, or
`proposal_only` exceptions. The pinned OKFy applies those prefixes to
direct writes, proposal operands, structural endpoints and changed backlinks.
Excluding `dna/` protects future files too, with no list of current IDs.
Operators must not expose a differently configured connector or modify this
policy during the run. The Host separately gates its ordinary connectors and
the private review client; the profile is not an OS permission boundary.

Seed the new bundle with the synthetic [`dna/`](dna/) directory. Leave OKFy's
packaged `protocols/memory.md` in place. It is separate from the resident
prompt and is not replaced by the DNA or by the review runner's JSON format.
Commit the synthetic baseline. Set the recipe's `dnaSha256` to the output of:

```sh
bun extensions/bundle-memory/scripts/dna-digest.ts /absolute/canonical/bundle-root
```

The manifest accepts a flat, nonempty `dna/` directory with names like
`10-discipline.md` and `20-disclosure.md`. Each name starts with a unique
two-digit ordinal and a lowercase ASCII kebab slug. Order is ascending
filename byte order. Only unlinked, regular UTF-8 Markdown files with
nonempty bodies are allowed. Extra entries, legacy `dna.md`, aliases,
missing or unreadable files, and digest changes are refused. Do not
normalize line endings or other bytes when copying a pinned seed.

The digest is SHA-256 of ASCII `connectome.bundle-memory.dna.manifest.v1`
followed by a NUL byte, the entry count, then in order the path length,
ASCII relative path (including `dna/` and `.md`), byte length, and exact file
bytes for each entry. All counts and lengths are unsigned 32-bit big-endian.
Optional frontmatter is covered by the digest but not injected. The Host
pilot accepts a narrow subset of OKFy YAML: exact `---` fence lines (LF or
CRLF), enclosing one or more unique, unindented `type`, `title` or
`description` fields. Each uses a colon, space, and a plain value beginning
with an ASCII letter and containing only ASCII letters, digits, spaces, or
`.,/'_()-`. YAML boolean and null spellings are not supported. Comments,
blank lines, and more complex YAML are refused even if OKFy can read them.
Use the sample format; if a file starts with a Markdown thematic break,
move the break below the start rather than using it as an opening fence.
The pin helper and Host refuse unsupported or ambiguous leading fences
instead of silently removing text. The verified bodies are joined with two
newlines, before the active core; the recipe prompt stays empty.

Only the operator seeds DNA. There is no post-start rotation in this slice,
and re-pinning the recipe alone is refused: existing strategy state binds the
original digest. A deliberate owner edit is adopted only at a start, through
[`ownerAdoption`](#owner-edit-of-dna-or-core-explicit-adoption). To recover
from a file incident, restore the exact pinned layout and bytes; do not
override the pin or reset Chronicle state.

## A new session with a clean memory

With `gitPublication`, `/session new` begins a new conversation over a new
bundle. It lies beside the recipe's and is named after the session:
`<bundlePath>-<session id>`. `sessions.json` names it in the session's entry
(`memory`), so a restart and `/session switch` go to the bundle of the session
they open. A session without that field uses the recipe's `bundlePath`. The
recipe does not change: `bundlePath` and the memory launcher's argument go on
naming the first bundle, and the Host gives OKFy, the agent's reads, Reviews
and publications the one in use. `/session` prints its folder.

The new bundle holds what the agent started with, from the Git history of the
bundle in use:

- the pages of the start: in a bundle that connectome-kitchen installed, its
  first commit and the page with the agent's name; in one set up by hand, the
  last commit before OKFy's first write;
- `dna/`, `protocols/`, `.gitignore`, `meta/purpose.md` and
  `meta/extraction-plan.md` as they are committed now, with a new `bundle_uid`.

It is a repository of its own with one commit and the local Git settings of
the old one, without its remotes: nothing can push it over the old backup, and
it has no backup until you set one up. Reviews, notes, timeline and ledger of
the old one are not in it. If it cannot be made (the committed `dna/` is not
the pinned one, no room), the command says why and the session goes on.

The old conversation and bundle are not changed. A Memory Review that runs when
you give the command ends with the old session and is settled when that session
is opened again. A lost conversation is not `/session new`: without its
Chronicle the Host still refuses to start and keeps the bundle, whichever
session it belonged to. `/session delete` deletes no bundle.

Without `gitPublication`, `/session new` is refused: one bundle, one session.

## Owner edit of DNA or core (explicit adoption)

An owner who deliberately edits `dna/` or `core/` names the edit, exactly,
in the trusted recipe's `bundle-memory` config. It is a one-time grant for
one stored state, read only while the Host starts; nothing is adopted while
the Host runs, and no commit text, file or other input is ever taken as
authorization.

```json
"ownerAdoption": {
  "generation": "<stored active generation, gen.N>",
  "dna":  { "from": "<stored DNA digest>", "to": "<new dna-digest output = dnaSha256>" },
  "core": { "from": "<confirmed core digest>", "to": "<core-digest output for the commit>", "commit": "<bundle HEAD>" }
}
```

**Custody.** Adoption is an offline, single-writer step. The Host must be
stopped while you edit, and from the moment you read the digests until the
adopting start has reported its result nothing else may write the bundle
(no Review writer, OKFy, Git command, editor, sync or second Host). The
Host checks every input twice, the second time immediately before its one
state write, and refuses if anything moved, but it takes no lock on the
bundle: a writer it does not know about can still change files after that
last check. Chronicle itself is opened by one Host only.

1. Settle the state first. With the bound (unedited) bundle and no
   `ownerAdoption`, run until no generation is pending (a Review write is
   activated at a rollover), no v1 window move is owed, no v1 pressure
   episode stands and no Review write hold is recorded. Then stop the Host.
   A refused start names each of these; the grant never overwrites or
   carries one along.
2. Record `from` and `generation` from that settled state: `bun
   extensions/bundle-memory/scripts/dna-digest.ts <bundle-root>` and `bun
   extensions/bundle-memory/scripts/core-digest.ts <bundle-root>` (at the confirmed state these
   are the stored values; a refused start also prints the stored digests and
   the active generation).
3. Edit and commit the bundle. `core/` on disk must be exactly the files
   and bytes committed at HEAD: no uncommitted, untracked, ignored or
   dot-named file under it, including files the core pack leaves out (such
   as a copy of the DNA). Record `commit` (`git rev-parse HEAD`), DNA `to`
   (`dna-digest.ts`, which is also the new `dnaSha256`) and core `to` with
   `bun extensions/bundle-memory/scripts/core-digest.ts <bundle-root> <commit>`: the Host
   derives that digest from the commit's tree under the new verified DNA,
   never from the working tree.
4. Start once. Name every part whose stored binding differs from the
   bundle (a DNA edit can change the core digest, because core files that
   contain the verified DNA are left out of the core).
5. After the start reports the adoption, remove `ownerAdoption` from the
   recipe.

The grant is all or nothing: if the stored state differs from the bundle,
the start is refused, with nothing saved, unless the stored active
generation is `generation`, the state is settled (step 1), every differing
part is named, each named part's stored binding is its `from`, `to` is the
bundle's (for core: HEAD is `commit`, the commit's core digest is `to`, and
the raw `core/` inventory on disk equals the commit's), and the identical
grant (kind, `from`, `to`, `generation`) is not already recorded. A state
that already matches the bundle ignores the grant and says so on stderr.
A grant left in the recipe is therefore inert, never replayed against a
later state; to repeat a transition from a state you already left, name
that later state.

Adopted DNA is bound from that start. Adopted core becomes the next pending
generation (`gen.N+1`, provenance `owner-adoption:<commit>`), activated at
the next real rollover like a Review write. The anchor, reviewed frontier,
active generation, generation list and Chronicle history are unchanged;
`ownerAdoptions` in the state records each adopted part.

**Receipts.** The adopting start writes `Owner edit adopted and saved` to
stderr, and the state's `ownerAdoptions` holds the record. A
`bundle-owner-edit-adopted` ops notice is sent only if an ops sink is
already bound when the strategy starts; at a normal cold Host start it is
not, so rely on stderr and the stored record. There is no start-wide
transaction: once saved, the adoption stands even if a later step of the
same Host start (for example opening the Review client) fails; start again
with the same recipe (the grant is then inert) or without it.

**Failures.** A refusal (every check above) happens before the state write
and says `nothing was changed`. If the state write or its sync fails, the
outcome is indeterminate: Chronicle may already hold the update. The start
fails and says so; stop, start again with the same recipe and read the
result (inert with the recorded adoption, or adopted once). Do not change
the grant before you have seen which.

## Runtime boundaries

- `OKFY_MEMORY_COMMAND` names the pinned stdio launcher and
  `MEMORY_BUNDLE_PATH` names the provisioned bundle it serves.
  Use absolute paths. The Host accepts only one resolved connector, named and
  prefixed `memory`, serving a standalone bundle checkout over legacy stdio.
- No OKFy process stands by. The Host answers the agent's memory tools itself
  and starts OKFy with that launcher when a search or a Memory Review asks it
  something; further calls share the process, which is ended after 30 seconds
  without one. An OKFy that was killed, hangs or cannot be started costs at
  most the search that needed it: the tools stay, the next call starts OKFy
  again, and a read or a plan of a Review that finds it gone starts another.
  A start takes about half a second, and a first search in 2000 notes about a
  second more.
- The agent's memory tools cannot dispatch a mutation to OKFy: they are the
  three reads, whatever `enabledTools` names, and check their arguments before
  OKFy sees any. AF also denies enabled non-read names for the resident.
  Generic Host, unknown-caller and module-origin AF calls meet the same checks.
  Neither actor strings nor the review's running state grant authority.
- `okfy_show` accepts a single canonical ID under `notes/`, not batches,
  links, or core/DNA IDs. The Host itself lists the notes (`okfy_overview`);
  `okfy_query` is OKFy's own search, which the Host limits to `notes/` and,
  under `gitPublication`, to the confirmed commit. A Memory Review searches
  the same way. No lexicon expansion, passages, tag filters, history, index
  text, or shard views. Use `okfy_query`
  with `text` (and optionally `n`, `max_tokens`, `expand:false`,
  `passages:false`; the snippet budget is approximate), and `okfy_overview` with `listing:true`, optionally
  `max_items` and `offset`. The search leaves the Host's timeline records
  (`notes/timeline/`) out; `type:"timeline"` searches them alone, and no other
  `type` is taken. It takes the first 1000 characters of a longer text and says so. With an OKFy that cannot
  search one folder or commit, or that gives no answer, the call says that the search did not run; the other
  two reads go on. The ordinary tool schemas describe these scoped reads.
  Topic lists and trees skip timeline records. Pass `prefix:"notes/timeline"`
  or a month below it to browse the timeline. Use `depth` from 1 to 8.
- The same model gets a separate, tool-free review request. It reads a contiguous prefix of stored text, including ordinary assistant replies
  and private conversations, and complete tool calls with textual results, plus the last confirmed review note. No channel
  allowlist or assistant audience metadata is required. One write per pass, using
  actual Chronicle IDs as evidence. Only the review runner has the private
  client operations: read a confirmed note and make a base-checked, direct
  `core/` or `notes/` write. There is no privileged AF connector, tool name,
  or generic module-call escape hatch. A new note is created against `absent`; only the last confirmed
  note can be replaced, against its verified OKFy version. Core
  replacements use the verified pending snapshot if present, else active. No delete, move, or
  automatic DNA activation. OKFy, not the extension, owns commits and receipts.
- The candidate core has a content digest. A safe cut activates the pending
  generation in strategy state; the system pack labels it `gen.N`. This
  does not read, create or move any Git tag. The host checks the formatted
  system pack immediately before provider dispatch. Losing an injection or
  racing a core change is not permission to send a degraded prompt.

On clean restart, Chronicle state v3 reconstructs the active pack from its
ordered core files and checks their digest and the verified DNA binding.
The on-disk core must match the latest confirmed generation (pending, if
present). Reopen neither rewrites the bundle nor activates pending memory.
Earlier strategy state (v1 or v2) is refused, not migrated. A mismatched
pack is distinct from absent DNA. An out-of-band `core/` write is not a confirmed generation. A digest
mismatch blocks review writes, rollover and reopen when they check disk;
ordinary requests can still use the already verified active snapshot. Stop
and have the operator compare the bundle history and receipts with the last
confirmed generation, restoring its exact core files before retrying. Do not
reset Chronicle state. Changed disk contents become a new base only as an
owner edit named in `ownerAdoption`, never on their own.

With `gitPublication` this holds for `dna/` and for files that are not
committed. A `core/` that somebody else committed on top of the confirmed
version, or that an older copy of the bundle holds, is taken by itself, as the next generation, with the notice
`bundle-core-commit-adopted`: at the look before a Review or at a start, once
the files are as committed. Meanwhile, and while a file in `core/` is only
edited, the agent goes on with the confirmed core, which it reads from the
commit where it needs it anew, and no Review writes.

The sample routes separate status notices for disk core verification, the
active pack, DNA manifest verification and missing DNA in a formatted request.
A disk incident clears only after a fresh read matches the confirmed digest;
a pack incident clears only on an exact formatted active pack. A verified DNA
prefix in a later request clears the omission notice even if its core is wrong.
Reloading the DNA manifest can clear only the file notice. These checks describe
local observations, not provider delivery or inference success.

## Normal Haiku Zulip Pilot: screened local HTML

> **Not in this host.** The screened and fictional HTML captures, the review
> text scratch, the Pilot Review itinerary (`nativeReview.pilotItinerary`)
> and its preview descriptor ran on host code of the fork's `bundle-memory`
> branch (`src/screened-pilot-html.ts`, `src/fictional-pilot-capture.ts`,
> `src/pilot-*.ts`, their wiring in `src/index.ts`, `src/headless.ts` and
> `src/logging-adapter.ts`), which no extension hook carries. On a host built
> from upstream with the extension hooks, the `CONNECTOME_*_PILOT_*`
> variables do nothing, and the extension's recipe validator refuses a
> recipe with `pilotItinerary: true` at start. Use a host built from the
> fork's `bundle-memory` branch for them; this section and those below that
> name them describe that host.

Use [haiku-native-zulip-recipe.sample.json](haiku-native-zulip-recipe.sample.json)
with the ordinary Host entrypoint and stock legacy Zulip connector. This is
not the detached Kitchen recipe, the itinerary, or the inherited preview FD.
Do not set `pilotItinerary`, `pilotZulip`, or a tool-free `allowedTools`.
`zulip--send_message` and normal prose delivery remain available, and the
preview does not request either one.

1. Use a Host checkout containing this sample and change, with the
   [pinned Bun and companion file packages](detached-kitchen/pins.json):
   AF 0.34.0 with `openPrivateMainRound`, CM 0.27.0, Membrane 0.10.4,
   Chronicle 0.6.0, Anthropic SDK 0.52.0. Use one shared CM/Membrane
   resolution. The exact qualified Membrane artifact has the existing
   direct-transport patch, but this normal preview does not use that guard.
   The registry AF of the same version is not a substitute for the companion.
2. Use a **new, disposable** Pilot: an explicit, empty, owner-only `DATA_DIR`,
   a separate verified fictional memory bundle (`MEMORY_BUNDLE_PATH`,
   `MEMORY_DNA_SHA256`, `OKFY_MEMORY_COMMAND`), and a dedicated quiet Zulip
   stream/topic containing only intentionally fictional material. Configure
   the stock connector with absolute `PILOT_ZULIP_NODE`, `PILOT_ZULIP_ENTRY`,
   and a new `PILOT_ZULIP_STATE_DIR`, the connector's `ZULIP_RC_PATH`, and
   `PILOT_ZULIP_STREAM`. Use the normal approved route. Do not reuse real
   conversations, notes, instructions, identities, or connector state. Neither
   the bundle nor the capture file should be under connector state. Relocating
   the recipe requires updating the relative extension path.
3. Before startup, write an owner-only regular JSON manifest of **reviewed
   fictional literals**, not regular expressions, and provide its absolute
   path with `CONNECTOME_SCREENED_PILOT_MANIFEST`. Example:

   ```json
   {
     "profile": "disposable-fictional-zulip-pilot-v1",
     "system": ["The fictional archive team keeps an index of moon maps."],
     "user": ["Please file the fictional moon map under Cedar."],
     "assistant": ["The fictional moon map is filed under Cedar."],
     "ordinaryOutput": ["The fictional moon map is filed under Cedar."],
     "reviewUser": ["[Memory Review: private pass] This message is from the host, not from anyone in the conversation."],
     "reviewOutput": ["The fictional moon map", "\"no_change\""],
     "schemaName": ["type", "to", "topic", "content"]
   }
   ```

   `system`, `user`, and `assistant` apply to visible request text in both
   lanes; `reviewUser` additionally applies to private user-role text. Output
   lists are independent by lane. Optional `toolName` and `schemaName` allow
   exact public names; `toolDescription` and `schemaText` allow reviewed
   descriptions or enum strings. Never approve credentials, private strings,
   generic identifiers, or content from other streams. Match long, distinctive
   passages to exclude incidental matches. Unlisted content (including novel
   output) stays withheld; this is not automatic discovery or secret
   redaction. The adapter snapshot has no trusted per-block Zulip provenance,
   so the manifest and dedicated fictional stream are both necessary. A match
   proves occurrence in that field, not who originated it. The checked-in
   [fixture manifest](../../../test/fixtures/haiku-native-host/passive-fictional-manifest.json)
   is for offline tests, not a generic live allowlist.

   Set `CONNECTOME_SCREENED_PILOT_HTML` to an **absolute new path** in an
   owner-only local directory. Start the explicit local recipe in headless
   mode as usual. Without both opt-ins and the qualifying fresh profile,
   there is no capture; a capture refusal does not refuse the Host's start.

   ```sh
   CONNECTOME_SCREENED_PILOT_MANIFEST=/private/pilot-capture/fictional.json \
   CONNECTOME_SCREENED_PILOT_HTML=/private/pilot-capture/screened.html \
     /absolute/path/to/bun-1.4.3 src/index.ts extensions/bundle-memory/pilots/haiku-native-zulip-recipe.sample.json --headless
   ```

4. Have one human actor send ordinary messages with explicit personal mentions
   in one quiet stream/topic. Allow each reply and let the agent idle for
   background maintenance. If a verbatim ordinary reply matters, ask for a
   distinctive fictional phrase you approved ahead of time. Approve expected
   Review text or excerpts separately; text is shown only if actually returned.
   Review uses the ordinary backlog and pressure controls, not a “second
   message” condition. At the sample's 64k budget, default lookup reserve
   (about 37k), 2k suffix, 1k output and 13.5k start headroom, the estimated
   assembled prefix needs roughly 10k tokens (including tools and system) to
   be due. Add substantive benign fictional messages as needed; stop rather
   than force Review if the native assessment declines or has no eligible
   backlog. A missing Review row does not imply it ran.
5. Stop normally (for headless, `SIGTERM`); then open the HTML locally. The
   capture holds at most 24 ordinary and 8 private projected calls in memory and writes once on exit
   to an exclusive private file (mode 0600, or more restrictive). It shows
   Tools → System → Messages, with visible verbatim text or marked excerpts
   and collapsible screened JSON. It is a **formatted adapter entrance**
   observation in each lane, before adapter/SDK transforms, not SDK bytes,
   provider prompt order, or delivery. It never fills missing fields.
   Private rows are actual Native Review adapter attempts; private output is
   exposed only after the existing whole-read/terminal match, not from partial
   replies or raw data. Ordinary output and usage refer to that adapter's
   own return, not delivery, commit or billing. Private usage and effects
   remain unknown here; no decision, note application, or frontier movement
   is attributed to a row.

   The manifest is bounded to 32 KiB and up to 24 literals per surface (each
   at most 4,096 UTF-16 units). Field scans, retained text, schema depth and
   collection sizes are bounded; gaps are marked. Tool arguments/results,
   headers, credentials, attachments, unrelated Zulip text, plaintext and
   opaque reasoning, signatures, unknown nested fields and provider errors
   are not projected. No script or remote assets. An ungraceful kill may
   leave no file, and exit-time write failure does not fail the Host. The
   preview neither reads nor changes ordinary Host logging or Chronicle
   retention; those existing files are **not screened**. Do not enable
   full-payload or SDK debug logging. Keep the artifact local and delete the
   disposable state and capture when finished.

   For an `unaccounted-field` refusal, the Host appends the fixed
   `gateViolation` and `gateFailureSite` codes to the private error row in
   `llm-calls.*.jsonl` in the Host data directory. The row is readable as soon
   as the call fails, without setting up HTML or stopping the Host. It contains
   no provider field names or values from the response. Other rows in the
   same file are not screened; keep the file local.

### Opt-in complete visible capture for one fictional normal Kitchen run

For the isolated **normal** Kitchen Pilot only (not the itinerary or
preview FD). Keep the ordinary profile, including its `recipe.json`, and
use the verified generated launcher with its explicit local recipe and
`--headless`. Use new disposable connector state, memory bundle, and empty
owner-private `DATA_DIR`; run with only vetted fictional material in one
quiet stream/topic and no other ingress or session switching. Do not reuse
an old build receipt, live state, or an older capture.

```sh
unset CONNECTOME_SCREENED_PILOT_HTML CONNECTOME_SCREENED_PILOT_MANIFEST CONNECTOME_PILOT_REVIEW_TEXT_SCRATCH
export CONNECTOME_FICTIONAL_PILOT_HTML=/mnt/pilot-capture/private/complete.html
```

Supply a new canonical absolute filename in a dedicated owner-owned
`0700` directory on operator-verified Linux tmpfs mounted with `noswap`,
separate from Host, bundle and connector state. The Host verifies the
filesystem type and directory identity, not swap policy. Disable process
swap/core dumps in the disposable environment; do not enable raw payload
or SDK debug logging. On clean shutdown the Host writes a new `0600` HTML
file, without following symlinks or overwriting an existing file. No
capture file is written during inference. Capture is observation only: it
does not change ordinary or private inference, existing logs or stores.

The green viewer shows ordered **formatted Host adapter entrance** prompt
content (before adapter/SDK transforms, not network bytes): tools with
names/descriptions/input schemas, system, messages, tool invocations with
arguments and linkage IDs, and text tool results. It shows ordinary adapter
returns and Native Review replies only after the existing private terminal
match. No manifest, excerpts, or placeholder omissions of visible content.
Hidden/opaque reasoning, signatures, connection envelopes, credentials,
and auxiliary metadata are not projected. Unsupported visible shapes
(such as media or server tools), failed or unfinished observed calls, no
ordinary call or no matched visible Review reply, or exceeding a limit
produce no deliverable. Limits are 24 ordinary calls, 8 private calls, a
shared 512 KiB projection budget (including bookkeeping), 24,000 projected
nodes, bounded JSON nesting, and 2 MiB saved HTML. If no complete new file
is available, report capture failure, not a fallback from a different run.

This capture is **not redacted**: model-visible text and tool values can
contain echoed secrets, copied reasoning, or unrelated content. Manually
inspect the entire new file locally before the one approved private send;
withhold the whole report if unsafe or incomplete (including an interrupted
write). No automatic send, publication, log scraping, backing up, or
retaining the scratch. Delete it and tear down the mount after screening.
An adapter return or private terminal match is not delivery or effects
proof. If separately confirming a cold frontier and Git note write, use
the receipt from this same run; never pair unrelated outcomes and HTML.

### Optional local scratch for actual Native Review reply text

Only for the fresh, disposable, fictional **normal** Pilot above, with the
screened HTML and fictional manifest already enabled. If the operator needs
the actual visible Review reply rather than approved excerpts, set
`CONNECTOME_PILOT_REVIEW_TEXT_SCRATCH` before starting the Host. Give it one
new, canonical absolute filename, such as `/mnt/pilot-review/reply.json`,
separate from the HTML, data, memory bundle, and connector state. Use a
dedicated, Host-user-owned `0700` directory on a Linux tmpfs **mounted by
the operator with `noswap`**. Verify the mount and its options before
starting; do not substitute a disk directory or assume `/dev/shm` is
`noswap`. The Host checks the tmpfs filesystem type using `statfs`, not the
mount's swap policy or the Host's own memory swap/core-dump settings. Use a
disposable environment with swap and dumps disabled for the Host process;
do not move or replace the directory or mount during the run.

This opt-in does not change HTML or the Review request, admission, response,
or effects. On exit with code zero (use a normal headless shutdown), it
creates at most one new `0600` file, without following symlinks or replacing
an existing file. The JSON is an ordered array of original top-level
`type: text` strings from adapter responses that passed the existing private
whole-read/terminal match, in observation and block order. There is no
literal allowlist on this scratch path. No file is created without a
nonempty eligible text string. The process retains only projected strings
for this feature, not request/response objects or raw provider data.
The cap is 16 KiB including JSON framing and escaping, with at most 64
blocks inspected per matched response. A round that would exceed either cap
is omitted whole, and no later rounds are staged; the file is not proof of
a complete pass. No ordinary output, structured reasoning (even if
plaintext), signatures, attachments, tool payloads, unknown nested fields,
headers, or credential fields are projected.

**Not redacted or shareable.** Use only approved fictional project material:
ordinary visible text can itself contain an echoed secret, copied reasoning,
or unrelated material. Nothing here classifies or cleans that text. Inspect
as inert local text and manually screen any excerpt **before** delivery;
never attach, auto-share, or upload the scratch file. Do not put it in logs,
commits, evidence bundles, or backups. Delete it and tear down the scratch
mount after screening. Existing Host stores and logs are unchanged and
are not made safe by this opt-in. A terminal match does not prove
`no_change` credit, a write, or any other Review outcome; validate any
note-write trial separately.

For a live application verdict, optionally set
`CONNECTOME_NATIVE_REVIEW_OUTCOME=1` on the Host at startup. In headless
mode, look for the exact `[bundle-memory] native-review-outcome=` line in
`DATA_DIR/headless.log` while the Host is running. This is independent of
HTML capture. There is one fixed code per finished native pass, not one per
provider round; a pass that never starts produces no line. `credited`
means the Review frontier was persisted, either after a proven `no_change`
or after every write of the plan was confirmed. It does not mean a pending
generation was activated. Non-itinerary Native Review accepts a plan of one
to four independent updates, each a create or update of a different `notes/`
or `core/` concept, through the existing private OKFy Read-Before-Write
protocol, with full eligible-span exposure across the pass, unchanged lookup
context, and a current source fence. Every update is checked against this
pass's own reads before the first write: a note or core update must rest on a
complete `okfy_show` read of the target; a core update must also match the
confirmed core file; a core create needs `okfy_show` to have answered "not
found" for that ID in this pass and no file on disk, and is written
create-only (`expect_sha256: absent`). A create, of either kind, does not
depend on which search hits of the pass were opened. Two updates
to one path, or the same body under two paths, refuse the whole plan.

The outcome line of a failed pass also names its fixed stage: `detail=` (for
example `no-json-object` under `invalid-decision`, `thinking-only` under
`reply-empty`, `stop-max-tokens` under `completion-unproven`), `round=` and,
when the pass used its one corrective round, `correction=` (the refusal it
answered). Without the opt-in, a failed pass still logs the same codes as
`[bundle-memory] native review pass failed: ...`.

**Per-round diagnostic, disposable synthetic Pilot only.** With
`CONNECTOME_NATIVE_REVIEW_OUTCOME=1`, each private Review round also writes one
`[bundle-memory] native-review-round round=<n> outcome=<code> stop=<reason>
blocks=<types> toolCalls=<n> textChars=<n> text="..."` line to the Host's
stderr (the headless log). `text` is at most the first 800 characters of the
reply's plain text blocks, screened for credential-like environment values,
key and token shapes, credential assignments and long key-like runs, then
JSON-escaped onto one line. Thinking, signatures, tool input, headers and
provider error payloads are never included, and nothing of it reaches a
notice, the Home, a trace or the provider call log. The screen is
conservative but not a guarantee: enable this only on a disposable synthetic
Pilot with fictional material, keep the log local, and screen it before any
excerpt leaves the machine. Under the same opt-in, an OKFy write refusal adds
one `[bundle-memory] native-review-write-refused round=<n> okfy=<code>
correction=yes|no message="..."` line: OKFy's refusal text (which may echo the
refused content) screened the same way and cut to 400 characters.

**Note format and an OKFy write refusal.** The native protocol states the note
format the store accepts: each update's `content` is the complete concept
file, Markdown that begins with YAML frontmatter carrying `type`, `title` and
`description`, and `type` is one of the bundle's own declared types (the
`types` of its `meta/extraction-plan.md`, read by the Host for this line;
`Memory` for this Pilot's bundle). When OKFy explicitly refuses a plan's
first write before any effect for a reason in the text itself
(`E_UNKNOWN_TYPE`, `E_FRONTMATTER`, `E_PROPOSAL_TRUNCATED`, `E_DIRECT_RETYPE`,
`E_DIRECT_OWNER_FIELD`, `E_DIRECT_INVALID`), and the Host itself sees no effect
(the target still at the plan's base, no OKFy receipt of the refused
operation, no held write), the pass uses its one corrective round: a fixed
text naming the code and, for a type, the declared types. The replacement
decision is checked again in full, and its writes are new operations. A moved
base, an uncoded refusal, a refusal after a confirmed write, an unconfirmed
write, the last round or a pass that already used its correction get no
correction. Without the opt-in the Host log names the code as a fixed detail,
for example `native review pass failed: write-refused
detail=okfy-e-unknown-type round=3`; the Home pass-failed notice shows the
same detail. Only the codes above and `E_WRITE_BASE_MOVED` map to their own
detail; any other OKFy code, even one of the code form, is the fixed
`okfy-other` in the outcome, notice, Home and normal log. The opt-in private
diagnostic above is the exception: its `okfy=<code>` names the raw code as
OKFy sent it (any code of the code form, else `uncoded`), so the diagnostic and
the normal outcome/projection can differ for the same refusal. OKFy's text
never reaches a notice, the Home or the normal log.

Private Review search is notes-only, like the ordinary facade: a `core/`
concept is never a search result, an omitted ID or a hit to inspect, because
the confirmed core is already injected. The pinned OKFy query has no path
filter, so the Host still sends the query text to OKFy's bundle-wide search
and drops every `core/` row, with its text, before anything reaches the
Review; when OKFy's raw result cap is reached the search is marked
incomplete as before. A core concept is reached only by an exact-ID
`okfy_show`, which is a read for the write's CAS base, not a search. The
Review instructions state where an existing concept's ID comes from: the
pack renders each core concept under a `## core/<path>.md` heading, and the
ID is that path without `.md`. That heading rule is for updates only. For a
create the resident proposes a new canonical `core/<path>` ID that no heading
shows, and the create is accepted only on positive absence evidence (the
same-pass `okfy_show` "not found" for that exact ID) and written create-only.
They name no concrete ID. Confirmed core writes stage the next generation, whose core
is injected into ordinary turns only after a safe reviewed rollover activates
it (and stays active across a cold reopen). `dna/` and other paths stay
refused, and ordinary memory tools keep no write authority. The one-shot
itinerary stays read- and write-free.

The writes of one plan are separate OKFy operations applied in order. There
is no transaction across them and none is promised. Before each dispatch the
Host saves and syncs a write journal in its Chronicle state: the concept, the
exact OKFy `operation_id`, the CAS base, a digest of the body and a status,
never the body. The plan is credited only when every write has a verified
direct receipt and the on-disk core shows exactly the confirmed transitions;
that one state write also removes the journal. A refusal of the first write
leaves nothing behind (`write-refused`). Any other stop keeps what already
landed, credits and stages nothing, and stops Memory Review and rollover:
`write-unconfirmed` when a dispatched write has no verified outcome, and
`write-incomplete` when a later write was refused or not dispatched after an
earlier one was confirmed. Every write of a plan is a new effect and passes
the same gate before it is dispatched: an ordinary turn that became active or
parked, a quiesced Host, a stopped module or a changed source stops the plan
before its next write. A write already dispatched is still finalized (its
receipt is recorded), the writes not yet sent are never sent, and the
partial plan is the same durable `write-incomplete` stop. The stop is durable. After a restart, including a
lost process with a write in flight, the Host comes up with the same stop
(ordinary turns are served from the stored active generation, even when the
on-disk core already holds a landed write) and repeats the
`bundle-review-write-uncertain` notice with `inMemoryOnly: false`. Nothing is
replayed.

Resuming is explicit (with `gitPublication` the Host also does it itself, below),
never dispatches a write and makes no new Review. It credits nothing, except the one
timeline entry of a proven Git publication described below. Both
steps below are the extension's Web UI routes, served only to a request
authenticated with the Web UI's configured `basicAuth` credentials (a write
also only from the console's own origin); an observer (whatever its scopes)
or a Web UI without `basicAuth` is refused, and there is deliberately no
slash command for either (slash commands are reachable by a parent agent's
fleet tool).

1. **Discover** (read-only): `GET /ext/bundle-memory/review-holds` answers
   `{ holds, truncated }`, one entry per agent that has a durable hold: the
   exact agent name, the bundle's pinned DNA manifest digest, the hold's one
   open operation ID, the plan ID, state and cause, whether the plan's writer
   was launched by this running Host process, the generations and reviewed
   frontier, and each recorded operation's concept ID, mode and status.
   Identifiers, digests and statuses only: no concept body, no recorded core
   file list, no Host path. A stored record that is malformed or unbound is
   listed as `readable: false` with no operation. At most 16 holds and 8
   operations per hold are listed. The read is not written to the operator
   log.
2. **Reconcile**: `POST /ext/bundle-memory/review-reconcile` with the JSON
   body `{ agent, bundleDnaSha256, operationId }` answers the result (its
   `code`, fixed `text`, `resolved` and the operations' outcomes). The three
   values must name, exactly, the runtime agent, the bundle and the hold's
   **current** open operation (also the operation ID the
   `bundle-review-write-uncertain` notice carries); anything else is refused
   before evidence is read. It calls
   `BundleMemoryStrategy.reconcileReviewWriteHold(binding)` on the live
   agent.

The working operator procedure is the client `extensions/bundle-memory/scripts/memory-review-hold.ts`,
run on a machine that can reach the Web UI, with the credentials in the
environment (never in arguments):

```sh
export WEBUI_URL=http://127.0.0.1:7340 WEBUI_USER=... WEBUI_PASS=...
bun extensions/bundle-memory/scripts/memory-review-hold.ts list
bun extensions/bundle-memory/scripts/memory-review-hold.ts reconcile \
  --agent <exact agent name> \
  --bundle-dna-sha256 <the pinned DNA manifest digest from your recipe> \
  --operation <operation ID from the notice>
```

`list` prints the binding. Take the DNA digest from your own recipe and
compare it with the listed one; do not copy the listed digest to make a
mismatch go away. `reconcile` lists first and sends the action only when the
Host reports, for that agent, a readable hold whose digest and open operation
are exactly the values given (otherwise `NOT SENT`); the Host then checks the
same binding itself. It exits 0 when the hold is reconciled, 3 when the hold
stays or nothing was sent, 2 on a bad command line, 4 on no connection,
refused credentials or no answer. No answer is not an outcome: run `list`
again. The shipped browser frontend has no button for this; the client above
is the supported interaction. The pilot sample recipes do not enable the Web
UI, so a pilot Host has no operator action until `modules.webui` with
`basicAuth` is configured (an operator deployment decision); do not edit the
stored state by hand.

Results are fixed. Every result is one code of a closed set with that code's
one sentence (`reconciled`, `binding-mismatch`, `operation-mismatch`,
`journal-unreadable`, `evidence-unreadable`, `writer-foreign`,
`writer-exit-unconfirmed`, `diverged`, `uncommitted`, `writer-unsettled`,
`core-uncommitted`, `core-not-confirmed`, `recorded-core-unbound`,
`head-moved`, `publication-unsettled`, `ledger-unknown`, `ledger-changed`,
`ledger-invalid`, `ledger-short`, `ledger-fragment`, `main-not-validated`, `save-failed` and
the other refusals), plus per-operation
identifiers, recorded status and outcome of exact shape. The Web UI rebuilds
the answer field by field: a code it does not know is shown as
`unclassified` and an exception inside the Host as `internal-error`, both
with the hold reported kept. What an exception said is never sent to a client
or written to the operator log; it is one bounded line on the Host's own
stderr (`reconcile-diagnostic code=...`), so keep that log private. The
operator-log entry (which an observer with the `ops` scope can read) carries
the request's own binding, the code, outcome counts, the bundle `HEAD` and a
staged generation tag: no concept ID and no failure text.

Evidence is committed evidence only, read with read-only Git plumbing at one
bundle `HEAD` that must not move meanwhile. Per recorded operation:

- *landed*: exactly one first-parent commit carries `Okfy-Operation: <id>`;
  its single parent's ledger is a prefix of its own; the appended rows hold
  exactly one accepted direct receipt for that operation and concept; the
  concept blobs before and after equal the receipt's base and version; the
  commit changes only that concept, `log.md` and the ledger; and the concept
  is still at that version at `HEAD` and in the working tree. This is the
  proof the pinned OKFy itself checks.
- *uncommitted*: a receipt row, a changed concept or a ledger that differs
  from `HEAD` without such a commit. A working-tree receipt is not a commit
  and never settles anything.
- *not-landed*: no commit, no receipt row, the concept at its base at `HEAD`
  and in the working tree, and no writer of the operation can still commit:
  it was never dispatched, OKFy answered a refusal, or it was dispatched
  through a Review client of this same running Host whose OKFy processes the
  framework has confirmed exited. For that last case the Host closes its own
  Review client first (the framework's close resolves only on the child's
  exit), reads the evidence again, and opens a fresh client afterwards.
- *writer-unsettled*: as *not-landed*, but the writer's exit is not proven.
  The hold stays.
- *unclear* (only with `gitPublication`): OKFy excluded every earlier writer and
  its evidence contradicts itself. The attempt is closed with a fixed reason,
  the operation is never sent again, nothing is credited, and the stretch is
  recorded as a gap. The hold goes only after the current `main` was validated
  afresh as the confirmed memory (`main-not-validated` otherwise).
- *diverged*: anything else. The hold stays.

With `gitPublication: true` (default off) Review writes only through OKFy's Git
publication, and each attempt and OKFy's intent are in Chronicle before a ref
moves. One Review's whole plan is one publication: OKFy applies every write, fold, move
and delete in order in one private clone and publishes them as one commit, or none.
Only when OKFy holds its writer lock with the finished commit does the Host ask once
more whether the Review may write, and open the one attempt of the plan. Until then
nothing is durable or live, so a refusal, a moved branch, a withdrawal or a killed
process leaves the old memory, holds nothing, and the stretch is reviewed again.
The private clones are in the system's temporary directory (`TMPDIR`), not in the session
store and so not in its backup: `okfy-publication-<uid>-<digest of the bundle path>`, one
directory with mode 0700 for this user and bundle, the same after every restart. The Host
makes it at the start, and again before a plan if it is gone by then, and refuses one that
is a link, another user's or open to others; it never changes such a one. The clone goes
with its plan. The directory itself stays, empty: another process of this user may be about
to use it, and no lock would tell. If it is lost while a plan is staged, nothing is
published or credited and the stretch is reviewed again; once an attempt is open, only the
attempt and OKFy's evidence say what became of it. Once publications are settled after a start, OKFy itself removes the
clones that a killed process left there, and none whose lock is still held. The clones are
copies of the memory. Before each plan, and again before it is published, the Host has OKFy
settle a ledger row that a killed client left incomplete.

Before a session's first publication, at the start with this option and again if that did not finish,
the Host validates the branch that `HEAD` names as it finds it: the commit and its tree, the DNA pin,
`core/` and the ledger on disk, and every stored generation against the branch's history. It then notes that
version once in the stored memory state (`confirmedMain`: branch, commit, tree) and changes nothing else; an
active and a different pending core, credit and gaps stay as they are, and no Review is run or repeated for
it. Until it is noted no plan is sent. A detached `HEAD`, an unfinished Git operation, a generation outside
the branch's history, a publication by another session, or later another branch or one that lost the noted
commit keeps Review writes stopped (`main-not-validated`; the Host's stderr has the exact check) and is never
reset or adopted; it is looked at again with a growing pause. Commits on top of the noted one are allowed.
An uncommitted file under `core/` that the memory never reads, such as `core/.DS_Store`, does not stand in
the way: the Host names it on stderr and leaves it. That is a dot-named ordinary file in no dot-named
directory that is neither Markdown nor one of Git's own (`.gitattributes`). Any other file counts, and `dna/`
takes none.

OKFy keeps `refs/okfy/epoch` from the first publication on. A Host that finds it, and has no session or only a
Chronicle without any memory state, refuses to start instead of beginning an empty conversation: check that the
data directory is the right one and mounted, or restore the resident's data directory (`sessions.json` and
`sessions/`) from a backup that goes with the bundle. Leave the epoch in place; it is the record of what was
published. A new install has none and starts as before. A bundle whose repository cannot be read is refused too.

The hold of an interrupted publication is then reconciled by the Host
itself, at start, before each Review, and again with a growing pause, by the same checks; a child that
ended or did not answer is drained and replaced. Interruptions that repeat with
no write going through wait longer each time, and after five in a row for the
operator (`publication-repeated`). Damaged evidence, or a writer that is not
excluded, keeps Review writes stopped (notice `bundle-publication-held`, with the
code and, for each open attempt, whether its evidence is mixed or undecided and which Git
lock files are left; `-clear` when they may go on; the hold view shows the same) while ordinary turns continue. Any other hold
still needs the operator, also one in memory alone, and one whose write OKFy
answered while the Host's own check of it failed (`credit-not-finalized`). One such
hold the Host lifts itself: the plan is published and the answer was right, but the live
core was not the published one. Once exactly the published core is back, on disk and in
HEAD, the hold ends and nothing is sent again; the stretch is credited from the plan's
timeline page, or without one reviewed anew. Until then it stays. A hold recorded before this version stays the operator's. An
OKFy adapter that does not offer the publication contract (`publication-link.ts`)
gets no writes; there is no fallback to direct ones. An open intent of the earlier
experimental form (version 1, one for each write) is not converted and not sent to OKFy:
the stop stays, and the notice says why.

Under `v1Window` and `v1AutoStart` such a stop does not end the conversation.
While a turn fits, nothing moves. When one no longer fits, the window moves past
the older rows as an ordinary unreviewed gap (`write-unconfirmed` with the cause
`publication-unsettled`, or `review-not-started` with the code of the stop), with
the notice of any gap. The rows stay stored, nothing is credited, and the attempt
and its plan stay held. The open plan has the bounds of its Review's stretch
(`origin`) and, only when the rows were verified to be the ones that were read,
their digest (`sourceSha256`; no text). That stretch is a gap of its own. If
every write of the plan is later proven published and settled, the rows are
unchanged and no Review answered for the gap, the reconciliation adds one
timeline entry that credits exactly this stretch (`v1Timeline` needed; no late
Review is made for it). The reviewed frontier does not move. A plan with a write
that did not land, or without `sourceSha256`, is never credited. The digest goes
with the plan when it is settled; earlier states in the append-only store keep it.
The entry says that the model is unknown: the plan does not record it.

Limits:

- With `v1CarryTurnsPercent` the moved window can keep turns that the plan's Review
  had read. The gap is then shorter than the plan's stretch, and the plan is never
  credited, also not in part. Nothing is lost: the kept rows are reviewed again by a
  later pass, the gap only by a late one (`v1GapReview`), so a note can be written twice.
- Going back to rc.3: it cannot read an open plan that has `sourceSha256` (the stop
  stays and cannot be reconciled there). Go back only after every open plan is
  settled on this version, or restore one complete backup that is compatible with rc.3
  (Chronicle store and bundle of the same time) and reconcile what came after it:
  later writes (bundle commits and stored history) and the cursors of the channels.
  The Host does not check this.

Under `gitPublication` the ledger need not equal the one at `HEAD`. Once the
attempts are settled the Host asks OKFy (`okfy_publication_ledger`) what the file
holds beyond `HEAD`, and takes the answer only for the same `HEAD` and the same
bytes; every other check above stays. An adapter without that call, or without
`okfy_publication_reconcile`, gets no writes.

- Pending proposals do not hold the settlement up. They are neither committed nor
  counted by it, and stay behind the committed rows in the file after it. The same goes for a
  whole proposal that lacks only its final line end.
- `ledger-fragment`: the last row is incomplete. `ledger-short`: the file is shorter than
  the one at `HEAD`. If nothing else stands against the settlement, the Host asks OKFy
  once (`okfy_publication_reconcile`, with OKFy's own complete answer) to settle exactly
  that. OKFy moves the fragment to `log.md`, or appends the missing bytes from `HEAD` when
  the file is a first part of it, byte for byte. Without OKFy's confirmation the hold
  stays, and nothing is asked again before the next look has read the ledger anew.
  Beside contradictory evidence nothing is completed from `HEAD`.
- `ledger-invalid`: an uncommitted row is not a proposal. `ledger-changed`: committed
  rows are altered or missing. Both are the owner's to settle.
- `ledger-unknown`: OKFy could not say, or its answer did not fit. The Host asks again.

The Host itself never writes the ledger. It looks at it also when no publication is
held, so a ledger that was cut after its publication was settled is found before the
next Review. It looks again ahead of each publication, because another OKFy client
may have been killed in the middle of a row meanwhile. While another client is only busy
with the ledger, that look waits, up to 5 seconds in all. If the ledger cannot be settled
by then, the plan is given up unpublished: nothing is credited, and
the same history is reviewed again with a later Review, not at once. The Host never sends
a plan a second time.

A client can still die in the moment between that look and OKFy taking its lock. OKFy
then refuses the whole plan (`E_PUBLICATION_LEDGER_UNREADABLE`), nothing is held for it, and the
next look settles the ledger. Until then OKFy refuses new proposals too
(`E_MEMORY_LINE`). A repair credits nothing
and moves no frontier. An attempt recorded as `diverged` becomes `settled` only when
OKFy says so when asked again.

Two notices say what was not recorded. Neither stops writes, and neither has any text of
a page, a proposal or a row:

- `bundle-ledger-row-incomplete`: a command was interrupted while it wrote its row.
  What it was to record does not count as done, whatever the fragment in `log.md` says.
- `bundle-proposal-missing`: proposal files that `HEAD` has are missing in the working
  tree, with their paths and whether the ledger has a decision about them (`-clear` when
  that ends). The cause is not known: an interrupted decision and a file deleted by hand
  look the same. The Host restores none. Look at `git show HEAD:<path>`, restore it with
  `git restore --source=HEAD -- <path>` if it is still wanted, and decide anew.

Limits: a proposal that was never committed is not named when it is missing, so no notice
does not prove that none is. While the ledger ends in a whole proposal without its line
end, OKFy is not asked (it would refuse), so nothing is named until a later write has
ended that line. `bundle-ledger-row-incomplete` can be lost when OKFy cut a fragment and
its answer did not reach the Host. It is not sent if the Host then ends too, or if the
ledger or `HEAD` changes before the Host's next look, for example because another client
filed a proposal: OKFy can then no longer match the Host's earlier question. The bytes are
in `log.md` in each case (`salvage: torn last row`), so no such notice does not prove that
no row was cut. The Host keeps no record of this.

The Host looks at start, before each Review, and while something is held again
from agent-framework's maintenance pass, between ordinary turns. So with `maintenanceIntervalMs: 0` only a maintenance pass asked for by
the operator, the end of a Review, a reconciliation or a restart makes it look.

**Where the reviewed boundary is.** With `v1TimelineFiles` a Review's one commit holds everything it wrote and its
timeline page, whose name is bound to the session, the Chronicle branch and the first and last message it read. So the
commit says what was reviewed, and the Chronicle state repeats it. At each look the Host compares the two:

- `main` has the page of a Review the state has no credit for (a crash between the two, a fork, a copy of the
  data directory from before it): the stretch is credited with that page's record, once, and not reviewed again.
  Nothing beyond the page's last message is credited, and nothing where one of its two messages is not in this branch.
- The state has a credit whose commit and page `main` no longer has (the bundle was put back from an older copy, or the
  history was rewritten): the stretch is a gap again (`memory-restored`, notice `bundle-memory-reviews-lost`) and gets a
  Gap Review where `v1GapReview` is on. The core that `main` has becomes the next generation.
- A Review without a page (`v1TimelineFiles` off, or no readable time) has only the state's credit. After an
  interruption its stretch is reviewed again.

`epoch-stale` means that `main` no longer has the last published commit in its *first-parent* history (an amend,
a rebase, a reset, a merge the other way round). OKFy then refuses every write. Once every attempt of its own is
settled the Host tells OKFy that `main` was rewritten (`okfy_publication_rebase`), and writes go on from `main` as it
is. The stop stays only where the last publication is of an attempt this Chronicle does not know, and with an OKFy
that lacks the call; it then ends when the commit is back. The Host changes no branch. Do not edit or delete
`refs/okfy/epoch`.

The same option takes the ordinary notes reads from Git (`main-reads.ts`): each
call reads once which branch the bundle has checked out (its symbolic HEAD, as
OKFy does; `main`, `master` or any other), resolves that branch once, answers from
that commit alone and names it (`commit`). A commit on that branch is seen by the
next call; an uncommitted note or another branch is not. With a detached HEAD no
branch is guessed: the tools say so, and that the notes cannot be read now. Only
the version the branch names now is served, so a deleted
note does not come back through an older commit. For a next page the agent gives
the `commit` of the page before beside `offset`. If the branch has moved since, or
`commit` is left out with an `offset` above 0, the call succeeds without contents
or a list: `status` is `restart`, `reason` is `commit-not-current` or
`commit-missing`, and `notice` says to start again from the first page. If the branch or an object
it needs cannot be read, the tools say that the notes cannot be read now; they do
not fall back to disk. This also holds when `notes/` has more than 100,000 entries,
counted once for each path, or folders more than 32 deep. `epoch` in an answer
compares OKFy's last publication record with that branch (`on-main`, whatever
its name, `mismatch`, `none`, `unverified`) and never stops a read. `okfy_show` takes only
`concept_id` and `max_chars`.

The journal's recorded core file list is then bound to evidence the journal
does not supply, before it is used. The trusted value is the confirmed
generation's snapshot digest in the stored state (the pending generation's,
else the active one's). The Host rebuilds the core before the plan from the
bundle: the on-disk core files (each equal to its committed blob), with every
landed core write undone to the blob at its own commit's parent. That
reconstruction's snapshot digest must equal the trusted digest
(`core-not-confirmed` otherwise), and the journal's list must be exactly its
files and digests (`recorded-core-unbound` otherwise). The digest field the
journal itself carries does not vouch for the list beside it; when the
binding cannot be established the hold stays.

Only when every operation is *landed* or *not-landed*, every on-disk core
file equals its committed blob and that binding holds, are landed core writes
staged as the pending generation and the stop cleared
(`bundle-review-write-uncertain-clear`). The reviewed frontier is never
advanced: the span is reviewed again by a later pass, which reads what
landed, unless the window has moved past it (a recorded gap, or with
`gitPublication` the timeline credit above).

The stored journal is read strictly. Every field must have its exact type
and no other field may be present; operation IDs, targets and core paths
must be unique; the statuses must be an order the writer can produce; and
the record must name the state's own active generation, reviewed frontier
and confirmed core. A record that fails any of this is still a stop, names no
operation, and cannot be reconciled. While a generation is pending the stored
state holds that core's digest only, so this read cannot check the recorded
file list against it; the reconciliation binding above does, from the bundle.

Limits, and the scope this is qualified for: one Host process on one machine
that is the bundle's only writer. A dispatched operation with no committed
receipt whose writer belonged to an earlier Host process (a lost process, a
restart) cannot be settled as *not-landed*: this Host cannot prove that
process exited, so the result is `writer-foreign` and the hold stays until
the operation's commit appears. If that writer never commits, there is no
route to *not-landed* at all, by design: waiting, a timeout, a restart, an
operator's assertion, or the fact that nothing has appeared so far are not
evidence that nothing will, and there is no override. The smallest seam that
would settle it does not exist yet and is one of:

- an **operation fence in OKFy**: a committed record voiding one operation
  ID, which every OKFy writer checks at its own commit boundary (where the
  pinned OKFy already looks up `Okfy-Operation`), so that a late writer of
  that operation refuses instead of committing. Absence after a committed
  fence is then proof; or
- a **persisted, verifiable writer exclusion**: an identity of the writer
  process recorded in the journal that a later Host can check against the
  operating system as certainly exited (not a PID alone, which is reused),
  or a bundle-level exclusive writer lock that every writer must hold for
  its whole write and that the later Host holds while it reads.

Neither is in this change, and neither can be added in the Host alone: the
first needs the pinned OKFy to check the fence, the second needs every writer
to honor it. The exclusion covers the Host's own Review writer only; an OKFy
writer started outside the Host (a manual CLI, a second Host) is not fenced,
though its effects are still read only as commits, and comparisons of `HEAD`
are comparisons, not a repository lock. A bundle that is not its own Git
repository offers no committed evidence and cannot be reconciled. A stop
latched without a journal (the non-native Review lanes) stays in-memory as
before.

`credit-unproven` means no write or credit; the budget notice gives the
first unproven eligible sequence and a fixed exposure reason, plus bounded
counts (including rounds and read calls). Both the service home and the
WebUI ops strip show `credit-unproven` as a fixed-text warning (never
`Unrecognized warning`) built only from those allowlisted integers and an
exposure stop that is exactly one of the eleven fixed stops (any other
value, even one shaped like a code, is dropped and the known figures kept).
The warning ends on `bundle-native-review-budget-clear`, which the Host sends
when a later native pass is credited and also when a pressure episode
settles with a recorded gap and no credit; the cleared notice therefore
claims no completed pass. A matched provider terminal alone does not
establish exposure.
`invalid-decision` rejects an answer the parser does not accept, including
any update whose path is `dna/` or otherwise outside `notes/` and `core/`, a
delete or other unsupported mode, and a plan of more than four updates;
these never reach the scope check. `plan-scope-refused` rejects an empty
plan, a repeated path or repeated body within one plan, a core body that
embeds the verified DNA, and a `notes/` or `core/` create of a concept that
already exists (with a fixed `detail`: `update-count`, `path-outside-scope`,
`duplicate-path`, `duplicate-body`, `core-embeds-dna`, or
`create-target-exists`); `plan-read-context-unproven` rejects an altered
private lookup tail. For each update, `plan-search-required`,
`plan-target-unread` (including a core create whose absence was not read in
this pass), `plan-target-truncated`, and `plan-base-mismatch` (the page
changed after the pass read it, or the plan names an older of several versions
it read) identify the failed read-before-write check. A missing or wrong
`baseSha256` alone refuses nothing: the Host writes against its own read.
`plan-write-preflight-failed` means the Review client, confirmed core
(including `confirmed-core-unavailable` before the loop) or write journal
was unavailable before the first dispatch. `lookup-failed` names
`query-failed` or `show-failed`, `dna-unavailable` names the hyphenated DNA
failure token, and `revalidation-refused` / `credit-revalidation-refused`
carry the fixed revalidation code (including pre-loop `opening-span-missing`,
`opening-span-changed`, `rbw-disabled`, `assistant-participant-missing`,
`no-reviewable-prefix`, and `source-fence-missing`). `write-refused` means
OKFy returned a recognized no-write refusal for the plan's first write, not
a missing receipt.
`write-unconfirmed` means a write may have landed, but there is
no verified transition, and `write-incomplete` means a plan stopped after a
confirmed write; either way the reconciliation stop described above holds
Review and rollover, with no frontier credit. Other codes include
`input-accounting-refused`, `withdrawn`, `credit-revalidation-refused`, and
`persistence-failed`. The outcome line carries no payload, identity or
state fields. Only the line is screened; keep the surrounding Host log private.

`bundle-native-review-finished` carries confirmed effect counts
(`notesCreated`, `notesUpdated`, `coreCreated`, `coreUpdated`) and renders
either `confirmed memory writes: ...` or `no memory writes` only when actual
confirmed OKFy writes (verified direct receipt, matching disk core, and
persisted credit) can be distinguished from offered/refused/uncertain writes
and unknown history. When effects are unknown — historical credit
(`attempts: 0`), a persisted `v1Pressure` record without
`confirmedEffects` at any attempt count (a legacy record, or one whose
counts a non-pressure credit invalidated; a new episode always saves zero
counts at its start, so absence is never read as zero), a non-pressure
credit during a pressure episode, or a legacy/partial notice lacking any of
the four counts — the four fields and write clause are omitted rather than
guessed. Both the service home and the WebUI ops broadcast
(`withReviewEpisodeText`) render start/finished/failed notices from
allowlisted tokens and integers only, with no user/model content,
credentials, note IDs, or operation IDs. A failed episode's `detail` is read
by closed membership (a known failure category, optionally joined to a known
stage detail; a known category with an unknown stage keeps only the
category; anything else is dropped). A start/finished/failed frame that
does not classify reaches the WebUI as one fixed text with no data, never
the producer's message.

Without that switch, a native pass that **fails** is also reported to
operators as one `bundle-native-review-pass-failed` ops notice (WebUI ops
strip, the service home's incidents topic, failures.log), with only its
fixed code and one of seven fixed categories: `reply-unusable`,
`lookup-failed`, `plan-refused`, `write-refused`, `state-check-refused`,
`credit-not-saved` or `unclassified`. Its fixed text states what the code
establishes (no memory write, note or core, was sent, except for
`write-refused` and `unclassified`; nothing credited; frontier unchanged) and where to look.
For every category but `credit-not-saved` it says the same backlog is not
retried in this process and that, once newer history is reviewable, a later
pass is only *eligible* for reassessment, subject to the remaining gates
(budget, DNA, ordinary-work priority, quiescence). `credit-not-saved`
(`persistence-failed`) instead states the storage fault: the strategy then
refuses every later pass in this process, newer history does not resume it,
and the host must be restarted after the data directory is fixed. It
is raised once per category until a later native pass is credited, which
clears it. Not raised: `credited`, `withdrawn` (yielding to ordinary work),
and outcomes with their own notice (`round-exceeds-ceiling`,
`credit-unproven`, and any outcome while an uncertain write is held). When a
plan's write record cannot be saved before its first dispatch, nothing is
sent and the pass reports `persistence-failed` (the same storage fault), not
`plan-write-preflight-failed`.

The service home and the WebUI ops strip both show the write stop
(`bundle-review-write-uncertain`) as fixed text, and the WebUI frame's data
is cut to `reviewedThroughSequence`, `reconciliationRequired`, `inMemoryOnly`
and, when the stop is typed, `cause`: the note and operation ids are omitted
from both. A native write plan types its stop, and each cause has its own
fixed sentence that says only what that cause establishes:

- `uncertain-effect`: a dispatched write's outcome is unknown; it may or may
  not have landed.
- `incomplete-plan`: the write the plan stopped at was refused or never sent
  and did not land; any earlier write of the plan that was confirmed is kept.
- `credit-not-finalized`: the write was confirmed, but the reviewed position
  could not be credited or saved; do not repeat it. With `gitPublication` also:
  OKFy answered the write, and the Host's check of the answer or of the core
  failed. Where only the core did, the Host lifts the hold, without credit, once the
  published core is back.
- `process-lost`: a plan was still open when an earlier host process ended;
  whether its open write landed is not known.

`inMemoryOnly: false` (read from that exact value only) means a saved write
journal backs the stop: the text then says it is kept across a restart, that
nothing is replayed, and that it is cleared only by a reconciliation (the
authenticated one above, or the Host's own for an interrupted Git publication);
the next host process raises the same notice again. A typed stop the host could not confirm saved says not to rely on it across a
restart. A stop with no recognized cause (the non-native Review lanes) keeps
the one text that covers both an unknown outcome and a confirmed write whose
later step failed, names neither, and says it is in memory only. The stop's
clear (`bundle-review-write-uncertain-clear`) is raised only by a successful
reconciliation, the operator's or with `gitPublication` the Host's own
(`byHost`): the service home closes the stop it reported and both destinations
show fixed text (no write repeated, reviewed position unchanged, and whether the
plan's stretch was credited in the timeline, is a recorded gap, or is reviewed
again: `stretch`) with `reviewedThroughSequence`. It is not a credit of a pass
and does not clear a pass-failure notice.

That replacement is local to those two destinations: the producer's own
messages, which carry the ids, still go to failures.log and, when an ops
webhook is configured, to that webhook as well, so treat a configured webhook
as receiving them. The failures.log append is best-effort. The pass-failure
notices are in memory and not persisted: a restart neither repeats nor clears
them, and they add no recovery or retry of their own. After a reconciliation
the held history is assessed again by the next maintenance tick, also over a
blocked window where no ordinary turn can run in between.

Neither recipe `agent.thinking.enabled: false` nor runtime
`reasoning_enabled: false` guarantees no thinking on Haiku 5.5. With no
explicit reasoning config, the Host still sends adaptive thinking to carry
the model's binding control. Omitted display is not disabled thinking.
A private response may hold its own reasoning and a text decision; that
does not prove that the eligible stored prefix was carried or credited.

Offline check from this checkout with the pinned closure already installed:

```sh
test/fixtures/haiku-native-host/run.sh /absolute/path/to/bun-1.4.3 passive
```

The fixture uses a fake connector and fake Anthropic Messages SSE under
network denial. It exercises the normal Host wake and tool dispatch
(`send_message`), publish, and the native background Review and frontier path.
It checks capture enabled, unset and an output file that cannot be created
exclusively. It checks live, fixed application codes for a credited pass
and a matched-terminal thinking-plus-text reply with an invalid decision,
and that default-off emits no line. It does not qualify live connector/provider behavior or
permissions for release of any artifact.

## Ordinary Zulip connector (opt-in)

By default `memory` is the only connector. To let the agent take ordinary
Zulip traffic, name the connector in the extension config **and** define it
(the shell, below, is a separate opt-in of its own):

```json
"config": { "...": "...", "ordinaryConnectors": { "zulip": { "kind": "zulip" } } }
```

```json
"mcpServers": { "zulip": {
  "command": "/absolute/path/to/node", "args": ["/absolute/zulip_mcp/build/index.js"],
  "toolPrefix": "zulip", "enabledTools": ["send_message", "get_channel_history", "list_streams"],
  "env": { "ZULIP_RC_PATH": "${ZULIP_RC_PATH}", "ZULIP_STATE_DIR": "/absolute/zulip-state" }
} }
```

Before AF launches anything, the Host refuses the whole configuration if any
connector beside `memory` is not named in `ordinaryConnectors` (file servers
and agent overlays included). With an ordinary connector resolved, it also
refuses the configuration if any recipe `mcpServers` entry sets an `id` other
than its own key, if two resolved connectors share an id, or if a named one:

- lacks an explicit literal `toolPrefix` (`[a-z][a-z0-9_]*`), or uses one
  starting with `memory`;
- is not an absolute legacy MCPL stdio launcher with full presentation;
- has `enabledTools` that are missing, wildcarded, or name anything outside
  the Zulip connector's own tool list (so `okfy_*`, `exec` and other shell
  names cannot be enabled through it);
- sets `allowHostCommands`, `inheritEnv`, `access`, `url`/`token`, tool
  lifecycle or any other unlisted field, sets `ZULIP_UPLOAD_ROOTS`
  (local-file attachments), or names, in its command, args or env, an absolute
  path inside the bundle or the Host session store;
- would have stock zulip_mcp write to a relative path or inside the bundle or
  the store. Its state directory is `ZULIP_STATE_DIR`, or
  `$HOME/.zulip_mcp_state` when that is unset or empty (HOME is the
  connector's `env.HOME`, else the Host's); `ZULIP_FILTERS_FILE` names the
  filters file when set. Each must resolve to an absolute path: the child runs
  in the Host's working directory, so a relative value lands wherever the Host
  was started. `ZULIP_SESSION_ID` (or, without `ZULIP_RC_PATH`, the
  username/email that stands in for it) names the state files and must not
  contain `/`.

These are configuration checks on the stock options, not a sandbox. They do
not resolve every relative argument or option, they do not see a zuliprc's
email, and they do not stop a modified launcher, a wrapper or a symlink placed
after the check from writing elsewhere.

A recipe connector's id is its `mcpServers` key. An agent-overlay entry under
the same key replaces the recipe's definition, as usual; that replacement is
the operator's trusted choice and is validated as above, not checked against
the recipe's launcher. The check cannot see overlay keys: an overlay entry
under another key that sets `"id"` is refused when that id is already taken,
but if nothing else has that id it is admitted under it, validated like a
same-key replacement. Do not set `id` inside overlay entries.

The accepted connector reaches AF with its own `enabledTools`/`disabledTools`
unchanged, `toolHints: false`, and `contextHooks` and `inferenceRequest`
added to its `disabledCapabilities`, so it cannot inject into or start model
requests. Channel ingress, publish and its tools work as usual. The memory
gate is unchanged. Ordinary turns still read only `notes/` and AF still
refuses memory mutations. In the AF agent config, isolation denials are added
to any `denyToolsAtDispatch` already there, never replacing it. That matters
only for an AF agent config supplied programmatically: a recipe has no
`agent.denyToolsAtDispatch` field (the loader warns and ignores that key), so
no recipe denial reaches AF. A recipe's `agent.allowedTools` passes through.
Memory Review is still a separate tool-free completion: no connector
or native tool definitions. It reads stored Zulip rows as quoted evidence,
like any other conversation.

This is still not audience isolation (see below): Zulip messages,
including DMs, enter the same history, Review input and core. The launcher
is operator-pinned and not attested, like OKFy's.

## Ordinary shell (opt-in, trusted private pilot)

For a trusted private pilot the agent can also have the standard shell our
agents use: stock terminal-sessions-mcp as pinned in connectome-agents
(`theaspirational/terminal-sessions-mcp` commit `4d4f879`, package
`term-sessions-mcp` 1.7.3), a per-agent stdio frontend that talks to a
token-authenticated session daemon on loopback. Name it as its own kind:

```json
"config": { "...": "...", "ordinaryConnectors": { "zulip": { "kind": "zulip" }, "shell": { "kind": "shell" } } }
```

```json
"mcpServers": { "shell": {
  "command": "/absolute/path/to/node",
  "args": ["/absolute/terminal-sessions-closure/dist/src/mcp/mcp-stdio-server.js", "--disable-screenshot"],
  "toolPrefix": "shell", "enabledTools": ["runCommand", "tailLogs", "sendInput", "sendSignal"],
  "env": { "SESSION_SERVER_TOKEN_FILE": "${SESSION_SERVER_TOKEN_FILE}", "SESSION_SERVER_HOST": "127.0.0.1",
           "SESSION_SERVER_PORT": "${SESSION_SERVER_PORT}" }
} }
```

**Recipe key, not catalog name.** `shell` above is an operator-chosen
recipe key, the same string as the opt-in id; it is not an alias of the
connectome-agents catalog descriptor, which is named `terminal-sessions-mcp`
and keys `mcpServers` by that name. The hyphenated catalog name is not a valid
opt-in id, and the descriptor supplies only node, args and a token
requirement, not this pilot's literal `toolPrefix` and `enabledTools`. So
adding `"shell": { "kind": "shell" }` to a generated recipe is not enough:
hand-author (or re-key) the Host recipe entry under the opt-in id, with the
literal policy shown, as in the example. Any other valid key works if the
opt-in names the same id (`terminal` with `toolPrefix` `shell` is fine); a
key that differs from the opt-in id is refused.

**The daemon, its token and local rights are operator-managed.** The Host
does not start, configure, authenticate or inspect the session daemon. Run it
as for any agent (docs/DEV-ENVIRONMENT.md §4, docs/DEPLOYMENTS.md "Shell"):
bound to loopback, with its own token, and `--disable-screenshot`. Creating,
storing and rotating that token, choosing the OS user the daemon runs as (and
so the rights every command has), and its flags are the operator's; the Host
cannot see any of them and checks only the frontend's config below.

Before launch, beyond the Zulip section's shared checks (opt-in id, key = id,
literal non-`memory*` prefix, absolute legacy stdio launcher, no grants or
other unlisted fields, no bundle or store path in command, args or env), the
Host refuses a shell connector unless:

- `args` are exactly `[<root>/dist/src/mcp/mcp-stdio-server.js,
  --disable-screenshot]` and `<root>/package.json` names `term-sessions-mcp`
  1.7.3. This identifies the frontend; it does not attest its bytes, like the
  OKFy and Zulip launchers;
- `enabledTools` is literal and names only `runCommand`, `launch`,
  `tailLogs`, `searchLogs`, `sendInput`, `sendSignal`, `listSessions` or
  `killSession`. `takeScreenshot` (a browser render the payload does not ship,
  written wherever the caller names) and `killAll` (every session on the
  daemon, other agents' included) are not admitted, nor are Zulip, OKFy or
  wildcard names. The sample enables the smallest working set;
- `env` sets only the frontend's own options (`SESSION_SERVER_TOKEN`,
  `SESSION_SERVER_TOKEN_FILE`, `SESSION_SERVER_URL`, `SESSION_SERVER_HOST`,
  `SESSION_SERVER_PORT`) plus the Host's `AGENT_TIMEZONE`: no
  `NODE_OPTIONS`, `HOME` or other variables;
- the address the pinned frontend will actually dial is usable and loopback.
  That address is `SESSION_SERVER_URL` if set and nonempty (HOST/PORT are then
  unused), else the string `ws://$SESSION_SERVER_HOST:$SESSION_SERVER_PORT`
  (defaults `localhost`, 3100), interpolated as given, to which the client
  appends `?token=...`. It must contain no `?` or `#` at all (a trailing bare
  `#` would swallow the token). Both as given and with a synthetic
  `?token=...` appended (the Host checks the appended form because that is
  the string the client parses), it must parse as a plain
  `ws://localhost|127.0.0.1|[::1]:port`, port 1-65535, with no credentials or
  path, and the token must be the whole query. So a trailing space, as in
  `ws://localhost:3100 ` or `SESSION_SERVER_PORT="3100 "`, is refused: it
  parses alone but lands in the port once the token follows. Bracket IPv6:
  `SESSION_SERVER_HOST=::1` is refused, `[::1]` admitted.
  This names the address, not the listener: the daemon's bind and
  authentication are the operator's (above);
- its `toolPrefix` is not another connector's.

An agent overlay cannot add host commands, inherited environment or other
operator-only grants to it (the Host drops those fields from overlays), and
a same-key overlay replacement is validated as above. Like Zulip, it reaches
AF with its tool policy intact, `toolHints: false`, and `contextHooks` and
`inferenceRequest` masked.

**What the shell can do.** A command runs as the session daemon's OS user,
with that user's full local rights. In the documented deployment that is the
Host user, who owns the DNA, the OKFy bundle (including `.git`), the Chronicle
store, the recipe and the Host checkout, and whatever credentials that user
can read. There is no isolation or confinement: the working directory is a
convenience, not a boundary, and the token authenticates the frontend, not a
command. The Host grants no `sudo` or other privilege, and the operator should
not add any for this pilot. Sessions on a shared daemon are visible to every
frontend holding its token; give the pilot its own daemon and token if that
matters.

**Memory goes through Review by instruction, not enforcement.** The shell can
technically write the bundle. The agent is told (in its DNA or operator
guidance) to leave the bundle and Host data alone and to let Memory Review
carry memory. The existing checks still notice an out-of-band `core/` change:
a disk digest mismatch blocks Review writes, rollover and reopen until the
operator restores the confirmed files (see above). Nothing detects a change
to `notes/`, `.git` or Chronicle made by a shell command.

The memory facade and its denials are unchanged: ordinary turns read only
`notes/`, AF refuses memory mutations, and Memory Review is still a separate
completion with no connector or native tool definitions, so no shell or Zulip
call can run from it. Shell output enters history and, as quoted evidence,
Review input and possibly core, like any other tool result.

## Check connector admission before start (`--admission-only`)

The connector checks above run when the Host starts, before AF launches
anything. To get the same verdict without starting the Host, run the preflight
on the recipe that will actually start (for a Kitchen build, Cook's runtime
recipe `cook-config/<build>/recipes/cook-recipe.json`, not the input recipe),
from the Host tree of that build:

```bash
cd "$DATA_DIR"   # the directory the service starts in
bun <build>/app/extensions/bundle-memory/scripts/preflight-bundle-memory.ts <cook-recipe.json> --admission-only --json
```

Run it as its own process, started in the directory the service starts in (a
Kitchen service `cd`s to its `DATA_DIR`), with the service's environment
(`DATA_DIR`, `AGENT_TIMEZONE`, `MODEL`, `MCPL_AGENT_OVERLAY_FILE` if set, and
the variables the recipe's `${VAR}`s name). Like the Host, it reads
`mcpl-servers.json` and the agent overlay from its **working directory** and
resolves a relative recipe path, `DATA_DIR` and an overlay entry's `./` and
`../` args against it; from anywhere else, or with another environment, it
checks other files and values. There is no option to point it at another
directory, and calling `runBundleMemoryPreflight` (in
`extensions/bundle-memory/scripts/preflight-bundle-memory-check.ts`) in-process with another
working directory or a substitute `hostEnv` does not simulate a service: the
verdict matches start only for the CLI run as above. `--data-dir` overrides
`DATA_DIR` (default `./data`, from the working directory).

Before it imports any extension code it requires a local recipe file (not a
URL) whose only extension is `bundle-memory`, kind `strategy`, at this build's
own `extensions/bundle-memory/index.ts` (in a Cook build,
`<build>/app/extensions/bundle-memory/index.ts`, beside the script). A
companion extension, or another module under that name, is refused without
being imported. A URL-valued `agent.systemPrompt` is refused as non-empty and
never fetched. It then imports that extension and calls the `toolIsolation`
it registers, the function the Host calls at start, on the same server set:
the recipe's `mcpServers` merged with `mcpl-servers.json`, then the agent
overlay (`MCPL_AGENT_OVERLAY_FILE`, else `mcpl-servers.agent.json`).

These three files, the recipe, `mcpl-servers.json` and the agent overlay, are
each opened once with `O_RDONLY|O_NOFOLLOW|O_NONBLOCK`; the type is checked
with `fstat` on that same descriptor and only a regular file is read, from
that descriptor. The Host's own loaders (`loadRecipeFileText`,
`loadMcplServersText`, `readAgentOverlayText`, the text forms of what start
calls) are given those bytes and never open the path again, so the merge,
overlay, `${VAR}` substitution and path resolution are the Host's. A FIFO
(with or without a writer), a symlink as the file itself, a directory, a
device or a socket is refused at once with a fixed code (`recipe-not-regular`,
`server-file-not-regular`, `overlay-not-regular`), never by the time-out.
The recipe is required (`recipe-not-found`, as the loader's "Recipe file not
found"). `mcpl-servers.json` and the overlay are optional: absent, they add no
servers, as at start (`loadMcplServers` and `readAgentOverlayFile` in
`src/mcpl-config.ts` return nothing for a missing file). Only the last path
component is not followed: a symlinked directory above the file is. After
admission the three are read again the same way and any observed difference
refuses (`recipe-changed`, `server-files-changed`).

The session store it protects is the whole `<DATA_DIR>/sessions` tree, where
the Host protects only its active session `sessions/<id>`: a connector naming
any path under `sessions/` is refused, which is stricter than start, never
looser. That holds only for the supported layout, and anything else is
refused with a fixed code, never followed or repaired:

- `<DATA_DIR>/sessions` is a plain directory that resolves inside
  `DATA_DIR`, and everything below it is a plain directory or regular file:
  no symlink, FIFO, socket, device or other special file at any depth
  (checked with `lstat`; links are not followed and a FIFO cannot block
  the check) and no other filesystem mounted inside
  (`sessions-symlink`, `sessions-not-directory`,
  `sessions-symlink-inside`, `sessions-special-file`,
  `sessions-mount-point`, `sessions-outside`).
- There is no legacy `<DATA_DIR>/store` (file, directory or symlink). With no
  `sessions.json` the Host would migrate it into `sessions/<new id>` at
  start; the preflight refuses it (`legacy-store`, `migrationPending`) and
  migrates nothing.
- `sessions.json` is absent on a fresh install, or a single-link regular file
  (a symlink, hard link, FIFO, socket, device or directory is refused
  without being opened or followed:
  `session-index-not-regular`; it is opened with `O_NOFOLLOW` and
  `O_NONBLOCK` and accepted only if `fstat` shows the same regular file),
  and a readable index whose session ids (the active one, the keys and each
  entry's `id`) are single plain path components
  (`session-index-unreadable`, `session-id-not-plain`). The index must
  select a store with a plain `MANIFEST` and every key must match its entry.
  The check refuses unindexed session data other than reserved staging
  directories, resident state without its session roots, collisions and
  invalid pending installations (`session-layout-refused`). For a pending
  first selection only, the check compares the exact index text and verifies
  the pristine files in **either** the bound stage **or** the renamed store,
  never both. It reads those files without following links or blocking and
  never opens a Chronicle or finishes the install. Start the same Host
  bundle after admission to finish it; the store audit still refuses until then.
- With no `sessions.json` beside exactly one store, the preflight asks the
  Host's own check whether a start would select that store again
  ("A missing session index" in `ARCHITECTURE.md`). It passes with the fact
  `reselects`, or refuses with `session-not-reselectable`; then a start of the
  Host refuses too, changes nothing and names what stops it. The Host must be
  stopped. This check opens a Chronicle, but only a private copy, made in the
  CLI's own directory under `TMPDIR` (which needs room for the store) and
  removed with it. The memory must be settled: a state that is sound, matches
  the recipe's DNA and the bundle's `core/`, and has no Review write in doubt,
  publication never settled, generation waiting to become active, held turn, window move, wake or
  timeline entry owed. Otherwise restore `sessions.json`.

The verdict is a snapshot of stable files of an immutable prepared build. It
re-reads the layout (the index text and the inode and type of every entry
under `sessions/`, plus the pending fingerprint if any), the recipe file,
`mcpl-servers.json`, the agent overlay and the build's extension entry after admission and
refuses the differences it observes (`layout-changed`, `recipe-changed`,
`server-files-changed`, `build-changed`), and it imports the
extension by the canonical path it checked. It does not protect against
changes it does not observe: a change made and undone between the two
reads, a change during or after the run (between the preflight and start),
or mounts and bind mounts it cannot see (a bind mount of the same
filesystem looks like a plain directory). It is not a sandbox.

`--admission-only` runs the `recipe` and `host-isolation` checks only. The
CLI starts only its check child (below); the check starts no connector, no
OKFy launcher and no `git`, opens no Chronicle but the private copy above,
makes no network call and writes nothing else (the check child writes only its
report file, below, which the CLI removes); it exits 1 when the Host would refuse. It shows that the Host admits the configuration, not that
any connector connects or authenticates. Without the flag the preflight goes
on to the DNA, bundle-policy, Git identity, OKFy launcher handshake (which
starts the OKFy launcher) and provider checks.

### Output: a child process, codes, counts and booleans

The CLI is a parent process. The check itself (recipe load, extension import
and `register`, the admission and, without `--admission-only`, the other
checks) runs in a child process (`preflight-bundle-memory-check.ts` of the
same build, started with `bun --no-install`), in the parent's working
directory and with its environment. The child's stdin is `/dev/null` (it
reads end of file) and its stdout and stderr, file descriptors 1 and 2, are
`/dev/null` too: whatever writes
there (the recipe loader's warnings, the extension, the framework, direct
writes to fd 1 or 2, a launcher or `git` the child starts) never reaches the
CLI's output. The child returns exactly one report through a dedicated
channel: a fresh file (created `0600`, `O_EXCL`, `O_NOFOLLOW`) in a private
`0700` temporary directory the parent creates and removes. The parent opens
it without following links or blocking, requires a regular file with one
link, owned by its own uid, as the only entry in the directory, accepts at
most 16 KiB (it reads one byte more to detect an over-size report), and
accepts it only if it is exactly the one encoding of a report in a closed
schema: the check names in
their order, codes from a fixed list (`ok` exactly when a check passed), and
facts that are only counts or booleans, from a fixed list of names. The
check has 120 seconds; it runs in its own process group, which the parent
stops (`SIGKILL`) on time-out or when the CLI is interrupted. The parent
reads the report only after an uninterrupted exit zero with no signal.
Otherwise it returns a fixed refusal code: `preflight-child-exit` for a
non-zero exit, `preflight-child-signal` for a signal, `preflight-timeout` for
a time-out, `preflight-child-failed` for a CLI interruption (even if the
child exited zero) or an unknown outcome, and `preflight-error` if it could
not run the check. A missing, over-size or invalid report gives
`preflight-no-report`, `preflight-report-too-large` or
`preflight-report-invalid` respectively. The parent never prints anything
the child wrote other than the validated report.

These checks on the report file are a format check, not authentication. Code
running in the child knows the file's name and could write a valid report of
its own choosing and exit 0; the schema then limits it to the fixed codes,
booleans and counts, but nothing proves they are true. A descendant of the
child that leaves its process group, or outlives a normal exit, is not
stopped. Process-group kills happen on time-out and on interrupt only.

The CLI prints exactly one result: in `--json` one JSON document,
`{"ok": …, "checks": [{"name", "ok", "code", "facts"?}]}` or
`{"ok": false, "error": "<preflight-* code>"}`; in text one line per check
with a fixed sentence for each failing code. Passed or failed, in both
modes, what varies with the input is only fixed codes, booleans and counts
(such as `connectors`, the number of admitted ordinary connectors,
`notOptedIn`, `migrationPending`, `sessionIds`); the counts are taken from
the server set and the layout, never from a refusal message. The text form
also prints fixed labels and sentences of this build, which can include
literal variable names and example paths (such as the Git identity hint's
`git -C <bundle> config --local …` or the usage text), but no string derived
from the input. It prints no id, no path (not even the recipe path it was
given), no key or key path, no `errno`, no connector, server, extension or
session entry name, no kind or other value from the recipe, no environment
variable name, and no recipe name, bundle path, provider, Git identity or DNA
digest. Usage errors are fixed text too. For the detailed reason, call
`runBundleMemoryPreflight` in-process: its checks keep a free-text `detail`
(names, paths, messages), which can quote substituted values and on-disk
names.

This isolates the diagnostics of a trusted build from the CLI's output; it is
not a sandbox. The child runs the build's bundle-memory extension code (its
module load and `register`) with the service's environment and files, and
the "nothing started" statements are about this build's code. The tests
watch the process and network entry points of the runtime and the files
created, which is evidence for this build, not a guarantee about arbitrary
extension code.

## Limits of the experiment

Review does not certify sharded rows, unsupported content (such as images), incomplete exchanges or
uncertain rows. When such a row is needed for a cut, progress can stop; alerts
are preferable to deleting its history. The cut planner uses CM message
estimates, not exact billed tokens. Only the last confirmed note is an input,
not every note in the bundle. There is no cross-store crash transaction.

Access does not grant disclosure. This is DNA guidance, **not technical audience
isolation**: review, ordinary inference and history search can see private
details. Core is injected into later turns. No filter checks whether generated
text discloses something inappropriately. Use only synthetic data, not mixed-trust or live conversations.
Session switching in-process is refused for recipes with request guards; do
not share the process-wide Membrane guard across agents.

The pilot refuses workspace mounts (including the default workspace), code
execution, connector administration, subagents/fork readers, conversations,
extra extensions, connectors not opted in as `ordinaryConnectors` above, and
other modules outside its small known set. This is an invocation boundary, **not an OS sandbox**. The operator
must control the recipe, overlays, code, launcher, local environment, bundle,
store, filesystem topology, and processes with OS access to them. Use the
pinned, unmodified OKFy launcher without a usage journal; do not give other
tools/processes access to change the bundle or move its files during a run
(an opted-in shell has that access and is trusted, by instruction, not to).
There is no connector binary attestation or containment of a malicious
launcher. Without the shell opt-in, no shell or filesystem capability is
granted; with it, commands have the daemon user's full rights (see "Ordinary
shell").
