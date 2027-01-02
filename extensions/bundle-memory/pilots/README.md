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

## DNA that is taken up by itself (`gitPublication`)

With `gitPublication` the DNA is what the bundle has committed, and the recipe
pins none: a `dnaSha256` of an older recipe is ignored, and so is
`ownerAdoption.dna`. A commit that changes `dna/` (a first file, another text,
a file taken away, all of them) is in the agent's next window, as one that
changes `core/` is. No restart, command or edit of the recipe is needed.

- **When.** The window that is open keeps the DNA it began with, whose text is
  in the memory state, so the cached prefix stays as it is, over a restart too.
  The next window is the one after a credited Review, whatever started it
  (Pressure, Idle or a manual one), or after `/newtopic`. Its first turn takes
  what is committed by then. A Gap Review opens no window, so nothing changes with it.
  With `bundle-memory-autobiographical` the window that counts is the memory's
  own. A fork has the DNA of the window that it goes on from.
- **Told.** One notice, `bundle-dna-taken`, names the commit, who wrote it and
  the files. Whoever can commit in the bundle can change the DNA, an agent with
  a shell included; a Memory Review can't.
- **Not committed.** It is not read. The notice `bundle-dna-uncommitted` says
  so once, and Reviews go on. The agent itself gets a note on it in each window,
  as on an edit in `core/` or `notes/`, and tells its person.
- **Broken.** A file with another name than `NN-slug.md` or a number twice, one
  that is no UTF-8, empty, a link, or has other frontmatter than below, a
  `dna.md`, or more bytes in all than the context limit has tokens (about a
  quarter of it): then the last good DNA stays whole, and
  `bundle-dna-unusable` says which file and why. At a first start, which has no
  last good one, the agent has the files that can be used. Names that begin
  with a dot are left out, as in `core/`.
- **Files and notes beside it.** A page of `core/` that repeats the DNA stays in
  the core here; the pinned form leaves such a page out.

An agent that an earlier Host ran goes on with the DNA it had. If that Host
refused to start over an edit of `dna/`, the committed DNA is in use at once.
`dnaSha256` in the memory state stays the digest of the newest DNA that was
taken or waits, and `going-back.ts` writes it into the recipe of an earlier
release when the agent goes back to one, so that Host starts on the same store.
Where the DNA isn't committed or can't be used, that release couldn't start, so
nothing goes back, and the reason says what to put right.

What an edit that nobody committed does, for each kind of memory:

| | committed | not committed |
|---|---|---|
| `dna/` | next window | not read; nothing is held |
| `core/` | next window | not read; no Review writes until it is committed or undone, since OKFy publishes only over the committed core |
| `notes/`, facts, rules | the next read, in the same window | not read; a Review leaves that page alone, or its plan is refused |

## Seed and pin DNA (fresh pilot only, without `gitPublication`)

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

The manifest accepts a flat `dna/` directory with names like
`10-discipline.md` and `20-disclosure.md`. Each name starts with a unique
two-digit ordinal and a lowercase ASCII kebab slug. Order is ascending
filename byte order. Only unlinked, regular UTF-8 Markdown files with
nonempty bodies are allowed. Extra entries, legacy `dna.md`, aliases,
missing or unreadable files, and digest changes are refused. Do not
normalize line endings or other bytes when copying a pinned seed.

A bundle may also have no DNA: no `dna/`, or nothing in it. `dna-digest.ts`
prints the digest of that, the same for every such bundle, and the recipe pins
it like any other.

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
original digest (without `gitPublication`). A deliberate owner edit is adopted only at a start, through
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
  From then on each bundle has a `dna/` of its own.

It is a repository of its own with one commit and the local Git settings of
the old one, without its remotes: nothing can push it over the old backup, and
it has no backup until you set one up. Reviews, notes, timeline and ledger of
the old one are not in it. If it cannot be made (no room, for one), the command says why and the session goes on.

The old conversation and bundle are not changed. A Memory Review that runs when
you give the command ends with the old session and is settled when that session
is opened again. A lost conversation is not `/session new`: without its
Chronicle the Host still refuses to start and keeps the bundle, whichever
session it belonged to. `/session delete` deletes no bundle.

Without `gitPublication`, `/session new` is refused: one bundle, one session.

## Going back to an earlier message

With `gitPublication`, the memory goes along when `/branchto`, `/restore`, `/checkout` or the Web UI's
rollback takes the conversation to another branch of it. The agent then has the rules, notes and timeline
of that point, and what later Reviews wrote is not in its searches either:

- A new branch of the conversation gets the memory as it was before the first Review that read a row the
  branch does not have, on a Git branch of its own (`memory-<the branch's name>`). A Review is known by the
  rows in its commit (`Okfy-Span`, before rc.7 `Okfy-Review-Seq`; a write that names none, and the tidying step of an
  Idle Review, by when it was made), and only one that this conversation published counts. A Review that read past the message stays behind whole, and its rows that the branch
  has are reviewed again. A person's commit before that point stays in; a later one stays behind.
- Where nothing would stay behind, no file is touched. The conversation in use goes on on the Git branch that
  is checked out, and the old one gets a branch of its own when somebody goes back to it.
- Going back to a branch checks out its memory as it was left. Each is written to for itself.
- `dna/`, `protocols/`, `.gitignore` and what else is no memory (all but `core/`, `notes/`, `proposals/`,
  `index.md`, `log.md` and the ledger) belong to the agent. Where the two differ they are carried along as they are
  now, in one commit. So change them on the branch that is checked out: a change on another one is written over
  when the conversation goes there.

The answer of the command says how much stayed on the old branch and what that is called in Git; a move that no
command asked for is told in the notice `bundle-memory-branch`. Nothing is deleted, and memories are never merged.
`/undo` and `/redo` move no branch, so they change no memory; `/newtopic` moves none either, and writes the old topic
into the memory with a Review. The Web UI's suppression takes rows out
of the conversation and goes back to no earlier point: what Reviews wrote from those rows stays in the memory.

The command is refused, and moves nothing, while a Memory Review is at work, a publication is not settled, a
lock file of Git's own is there, no branch is checked out, or the folder has a change that nobody committed: it
would go over to the other memory. Commit or undo it first. A proposal that waits for a decision is such a change
too: accept or reject it. `/checkout` of the branch whose memory is checked out is never refused for these. Where the
conversation was moved in another way all the same, or the change came in between, Review writes stop (`memory-branch`,
notice `bundle-publication-held` with the reason), and the memory follows by itself once nothing stands against it.
Until then searches show the memory of the branch before.

A point before a change of the DNA can be gone back to: its window has the DNA of that time, and the next one has the newest.

Which Git branch belongs to which branch of the conversation is recorded in Chronicle, over all of its
branches. A move is recorded before Git is touched, and one that was cut off is ended at the next start.
A person who checks out another Git branch by hand moves the memory of the conversation in use to it, as before.
Where the folder was put back from a copy without the branch, the point is worked out again from what is there.
Branches of the conversation from before this version go on from the memory they had together at the update.

A backup has to push the `memory-` branches beside `main`; the schedule of `kitchen remote` does from rc.7 on. `git branch` in the folder shows them.

## Owner edit of DNA or core (explicit adoption)

For a recipe without `gitPublication`. With it both are taken up by themselves ([above](#dna-that-is-taken-up-by-itself-gitpublication));
an `ownerAdoption.core` still works there, and while it stands no other core is taken.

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
  three reads, whatever `enabledTools` names, and with `v1TimelineTool` the read of its timeline
  (`memory--timeline`), and check their arguments before
  OKFy sees any. AF also denies enabled non-read names for the resident.
  Generic Host, unknown-caller and module-origin AF calls meet the same checks.
  Neither actor strings nor the review's running state grant authority.
- `enabledTools` names the reads as OKFy does (`okfy_query`, `okfy_show`,
  `okfy_overview`); the agent has them as `memory--search`, `memory--read` and
  `memory--overview`. A call by an old name (`memory--okfy_show`) is still answered.
- `memory--read` accepts a single canonical ID under `notes/`, not batches,
  links, or core/DNA IDs. The Host itself lists the notes (`memory--overview`);
  `memory--search` is OKFy's own search, which the Host limits to `notes/` and,
  under `gitPublication`, to the confirmed commit. A Memory Review searches
  the same way. No lexicon expansion, passages, tag filters, history, index
  text, or shard views. Use `memory--search`
  with `text` (and optionally `n`, `max_tokens`, `expand:false`,
  `passages:false`; `max_tokens` is an approximate budget for the excerpts of all results together), and `memory--overview` with `listing:true`, optionally
  `max_items` and `offset`. The search leaves the Host's timeline records
  (`notes/timeline/`) out; `type:"timeline"` searches them alone, and no other
  `type` is taken. `from` and `to` (ISO 8601, as `memory--timeline` reads them) keep the records whose stretch of
  conversation reaches into the period, and make it a search of the records alone. It takes the first 1000 characters of a longer text and says so. With an OKFy that cannot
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

With `gitPublication` this holds for files of `core/` that are not
committed (for `dna/` see [above](#dna-that-is-taken-up-by-itself-gitpublication)). A `core/` that somebody else committed on top of the confirmed
version, or that an older copy of the bundle holds, is taken by itself, as the next generation, with the notice
`bundle-core-commit-adopted`: at the look before a Review, at a start, or as
the next window opens. Meanwhile, and while a file in `core/` is only
edited, the agent goes on with the confirmed core, which it reads from the
commit where it needs it anew, and no Review writes.

The sample routes separate status notices for disk core verification, the
active pack, DNA manifest verification and missing DNA in a formatted request.
A disk incident clears only after a fresh read matches the confirmed digest;
a pack incident clears only on an exact formatted active pack. A verified DNA
prefix in a later request clears the omission notice even if its core is wrong.
Reloading the DNA manifest can clear only the file notice. These checks describe
local observations, not provider delivery or inference success.

## The Web UI (`modules.webui`)

Accepted beside Bundle Memory, whole: it is the person's own page over the same
agent, for somebody who knows what its buttons do. It needs `basicAuth`:
without it every program of this computer, the agent's own connectors included,
could use the page as you. Give the password by `${NAME}`, not written out: a
recipe is kept in the data directory. Whoever has it can run programs as the
Host's account, by an entry in the page's connectors. Its other settings are the Host's (`docs/webui-deployment.md`).

Kept closed to it, as to the agent: the memory's own tools
(`/puppet memory--okfy_write` is refused). And one tool is closed to the agent
because of it: `observers--grant`, which would give a key to read the
conversation from outside. Write a grant into `observers.json` instead, with
`"protected": true`, or the agent can revoke it. This guards against what the
agent reads and is talked into, not against an agent with a shell or connectors
of its own: they run as the Host's account and can write that file and read the
password.

What the page does and the memory does not follow, or feels:

- **Suppress** takes messages away before a Review has seen them, and nothing
  of them gets into the memory.
- **Rollback** takes the conversation back and leaves the memory as it is. A
  Review after it finds the changes of `core/` as somebody else's commit and
  goes on from there. That needs `gitPublication`: without it a rollback past a
  Review that changed `core/` stops the turns until the core is adopted again
  (`ownerAdoption`).
- **Settings** can make the conversation larger, and a Review then starts that
  much later. The page's number outlives a restart and wins over the recipe,
  until the provider refuses a request as too long, or it leaves no room for the
  messages that wait.
- **`/quit`** stops the Host, as at the terminal, with exit code 0: a service
  that restarts only on a failure stays down.
- **An entry in the page's connectors** replaces the one of the recipe with that
  id, its environment included. One for `memory` stops the next start, and one
  for another connector can: take it out of `mcpl-servers.json`. An entry under
  an id that the recipe does not have does nothing.

## Memory Review: outcomes and stops

For a live application verdict, optionally set
`CONNECTOME_NATIVE_REVIEW_OUTCOME=1` on the Host at startup. In headless
mode, look for the exact `[bundle-memory] native-review-outcome=` line in
`DATA_DIR/headless.log` while the Host is running. There is one fixed code per finished native pass, not one per
provider round; a pass that never starts produces no line. `credited`
means the Review frontier was persisted, either after a proven `no_change`
or after every write of the plan was confirmed. It does not mean a pending
generation was activated. Memory Review accepts a plan of one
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
refused, and ordinary memory tools keep no write authority.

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
  --bundle-dna-sha256 <the pinned DNA manifest digest from your recipe, or what dna-digest.ts says of the bundle where it pins none> \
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
`basicAuth` is configured (an operator deployment decision, see "The Web UI"
above); do not edit the stored state by hand.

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
the Host validates the branch that `HEAD` names as it finds it: the commit and its tree,
`core/` and the ledger on disk, and every stored generation against the branch's history. It then notes that
version in the stored memory state (`confirmedMain`: branch, commit, tree) and changes nothing else; an
active and a different pending core, credit and gaps stay as they are, and no Review is run or repeated for
it. Until it is noted no plan is sent. A detached `HEAD`, an unfinished Git operation, a generation outside
the branch's history or a publication by another session keeps Review writes stopped (`main-not-validated`; the
Host's stderr has the exact check) and is never reset; it is looked at again with a growing pause. Commits on top
of the noted one are allowed. Where the owner then takes another branch, or rewrites this one, the version as it is
now is validated and noted in its place, and its core is the next one.
An uncommitted file under `core/` that the memory never reads, such as `core/.DS_Store`, does not stand in
the way: the Host names it on stderr and leaves it. That is a dot-named ordinary file in no dot-named
directory that is neither Markdown nor one of Git's own (`.gitattributes`). Any other file counts. What is in `dna/` is not asked.

OKFy keeps `refs/okfy/epoch` from the first publication on. A Host that finds it, and has no session or only a
Chronicle without any memory state, refuses to start instead of beginning an empty conversation: check that the
data directory is the right one and mounted, or restore the resident's data directory (`sessions.json` and
`sessions/`) from a backup that goes with the bundle. Leave the epoch in place; it is the record of what was
published. A new install has none and starts as before. A bundle whose repository cannot be read is refused too.

The hold of an interrupted publication is then reconciled by the Host
itself, at start, before each Review, and again with a growing pause, by the same checks; a child that
ended or did not answer is drained and replaced. Interruptions that repeat with
no write going through wait longer each time, and after five in a row a day
(`publication-repeated`). Damaged evidence, or a writer that is not
excluded, keeps Review writes stopped (notice `bundle-publication-held`, with the
code and, for each open attempt, whether its evidence is mixed or undecided and which Git
lock files are left; `-clear` when they may go on; the hold view shows the same) while ordinary turns continue. The same
holds for a plan whose publication went through while the Host's own check of the answer or of the
credit failed (`credit-not-finalized`): the commits say what became of it. Where the live
core was not the published one, the hold ends once exactly the published core is back, on disk and in
HEAD. Nothing is sent again; the stretch is credited from the plan's
timeline page, or without one reviewed anew. A hold in memory alone, and one recorded before `gitPublication` was
on, still need the operator. An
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
(`origin`), and that stretch is a gap of its own. If the publication is later
proven, `main` has the timeline page of that Review (`v1TimelineFiles`), and the
gap is credited from it, with its record and without a second Review. A plan that
was not published, or without such a page, is never credited.

Limits:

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
- The page of a Gap Review also says whether that Review read its stretch to the end (`gap_closed`). One that was
  published while the Host ended is settled from it: the gap is closed, or stays open and is taken again as usual.
- Every page says whether it holds the record its Review gave (`has_record`) and how long that part is (`lead_chars`).
  Credited from a page without one, the stretch still owes its record, as after any Review that gave none.
- A Review without a page (`v1TimelineFiles` off, or no readable time) has only the state's credit. After an
  interruption its stretch is reviewed again.

`epoch-stale` means that `main` no longer has the last published commit in its *first-parent* history (an amend,
a rebase, a reset, a merge the other way round). OKFy then refuses every write. Once every attempt of its own is
settled the Host tells OKFy that `main` was rewritten (`okfy_publication_rebase`), and writes go on from `main` as it
is. The attempt of that publication may be one this Chronicle does not know, as in an older copy of it. The stop stays
only where nothing shows that this conversation ever published here, and with an OKFy
that lacks the call; it then ends when the commit is back. The Host rewrites no branch. The same call follows a move of the
memory to another branch of the conversation. Do not edit or delete
`refs/okfy/epoch`.

`git-locked` means that a lock file of Git's own (`.git/index.lock`, `HEAD.lock`, `packed-refs.lock`, one of the branch) is
in the memory folder's repository and outlasted five seconds. Nothing can be published beside it, so no Review is
asked for: the model is not paid for a plan that would be thrown away. The notice names the file. The Host looks
again by itself, at most ten minutes apart, and goes on once the file is gone. While a turn waits for its Review, each look
that still finds the lock is one of that Review's attempts, with their pauses; when they are used up, the turn goes on and
its stretch is an open gap. A git at work
(`git commit -a` with its editor open) takes it away when it ends. One that a killed git left is moved aside by
OKFy, on Linux, once it is ten minutes old and no git can own it; on macOS, in a container and on a network file
system nothing proves that, and the file waits for a person to remove it.

`memory-branch` means that the conversation went to another branch and its memory could not follow yet
([Going back to an earlier message](#going-back-to-an-earlier-message)). The notice says why.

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
its name, `mismatch`, `none`, `unverified`) and never stops a read. `memory--read` takes
`concept_id`, `max_chars`, `section` and `outline`.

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
  failed. The Host settles it itself from the commits.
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
connector of the operator's beside `memory` is not named in
`ordinaryConnectors` (file servers included). With an ordinary connector resolved, it also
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

A recipe connector's id is its `mcpServers` key.

**Connectors of the agent's own.** With `modules.mcplAdmin` on, the agent adds,
changes, restarts and unloads connectors itself (kept in `own-connectors.json` in the data directory),
those above included, and none of them needs to be named in
`ordinaryConnectors`. A connector is a program: such an agent can start any
program that the Host's user can, also without a shell connector. The Host
keeps from it only what protects the memory: the id and tool prefix `memory`
(and every name that begins with it), a path of a memory folder, of the session
stores or of the private clones as the command, an argument or a value of `env`,
and the capabilities `contextHooks` and `inferenceRequest`. That guards against
mistakes; it confines no program. An entry that can't be used is left out at a
start, which goes on, and the agent is told why. With `mcplAdmin` off the
agent's entries stay in the file unused. `modules.selfRestart` lets the agent
restart its Host, which its own settings need to take effect.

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

**Cut tool results.** With a shell connected, a tool result over the inline
cap (24000 characters, or its share of a round) keeps its whole text in a file
of `tool-results/` in the Host's data directory, and the notice in the cut
result gives the `tail -c … | head -c …` that reads the elided part. The folder
is the account's alone, Git ignores it, and past 200 MB its oldest files are
removed. A file can hold whatever a tool returned, secrets included. Without a
shell nothing is kept, and the notice says so; a writable workspace mount takes
the file instead where there is one.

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

An agent's change to it cannot add host commands, inherited environment or
other operator-only grants (the Host drops those fields from overlays). A shell
that the agent changed is a connector of its own as above, without this
section's checks. Like Zulip, it reaches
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
(`DATA_DIR`, `AGENT_TIMEZONE`, `MODEL` and the variables the recipe's `${VAR}`s
name). Like the Host, it reads `mcpl-servers.json` from its **working
directory** and resolves a relative recipe path and `DATA_DIR` against it; from anywhere else, or with another environment, it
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
the recipe's `mcpServers` merged with `mcpl-servers.json`. The agent's own
connectors (`own-connectors.json`) aren't read: a start leaves out what it
can't use of them, and nothing there stops it.

The recipe and `mcpl-servers.json` are each opened once with `O_RDONLY|O_NOFOLLOW|O_NONBLOCK`; the type is checked
with `fstat` on that same descriptor and only a regular file is read, from
that descriptor. The Host's own loaders (`loadRecipeFileText`,
`loadMcplServersText`, the text forms of what start
calls) are given those bytes and never open the path again, so the merge,
`${VAR}` substitution and path resolution are the Host's. A FIFO
(with or without a writer), a symlink as the file itself, a directory, a
device or a socket is refused at once with a fixed code (`recipe-not-regular`,
`server-file-not-regular`), never by the time-out.
The recipe is required (`recipe-not-found`, as the loader's "Recipe file not
found"). `mcpl-servers.json` is optional: absent, it adds no servers, as at
start (`loadMcplServers` in `src/mcpl-config.ts` returns nothing for a missing
file). Only the last path
component is not followed: a symlinked directory above the file is. After
admission the two are read again the same way and any observed difference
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
  the DNA that the recipe pins (if it does) and the bundle's `core/`, and has no Review write in doubt,
  publication never settled, generation waiting to become active, held turn, window move, wake or
  timeline entry owed. Otherwise restore `sessions.json`.

The verdict is a snapshot of stable files of an immutable prepared build. It
re-reads the layout (the index text and the inode and type of every entry
under `sessions/`, plus the pending fingerprint if any), the recipe file,
`mcpl-servers.json` and the build's extension entry after admission and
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

The pilot refuses workspace mounts that reach the memory folder, the Host's
session stores or the private clones of a publication (the default workspace is
checked too, and `outsideMounts` and `configMount` are refused),
`conversations`, extra extensions, connectors not opted in as
`ordinaryConnectors` above, `agent.toolPresentation`, and `modules.setup` and
`modules.selfUpdate`. `modules.instructions` needs `"position": "afterUser"`,
since the system text of the agent is its memory and nothing else.

Everything else of the Host may stand beside this memory: subagents, readers of
tuned-out channels (`subconscious`), code execution, lessons and their
retrieval, fetch, fleet, identity, wake rules and the rest. The Host tells the
agents apart by what the framework marks on each provider request:

- **The agent this memory belongs to** (`agent.name`) is held to its exact pack
  as before, and so is a request that names nobody.
- **A fork of it** (`subagent--fork`, a reader with `reader: "forks"`) goes on
  under the same pack. It takes no Review, activates nothing and writes nothing.
  A reader has the window as it stood when it was made.
- **A worker** (`subagent--spawn`, the persistent reader) works by the prompt it
  was given, without the pack.

Both compact by context-manager's `CompactingStrategy` (the Host's
`StreamCompaction`), each on its own: old tool results are left out first, then
the older messages become one summary, by a prompt without the pack, and the
task stays word for word. The measure is the agent's own room
(`contextBudgetTokens` less `maxTokens`), never the window of the model, which
only lowers it, and there is no setting for it. Compaction begins at 80% of that
room. A fork born with nearly that much, or more, begins just under the whole
room, since until then its requests begin as the agent's do (tools, system text
and messages), from the provider's cache. The rule is `compactsAt(limits, born)`
in the Host's `src/strategies/stream-compaction.ts`: it takes a start and a
ceiling, and `streamLimits` makes the two from the recipe.

`modules.fleet: true` lets the agent start any recipe, its own or one from a web
address, and a recipe can name any command. It is a shell in another form, and
a child can reach the memory's files. `allowedRecipes` narrows it.

Forks and workers may search and read the notes and the timeline. Only the
owner's conversation is reviewed: of a subagent the memory gets what it reports.
Another agent's turn does not hold up a Review.

This is an invocation boundary, **not an OS sandbox**. The operator
must control the recipe, overlays, code, launcher, local environment, bundle,
store, filesystem topology, and processes with OS access to them. Use the
pinned, unmodified OKFy launcher without a usage journal; do not give other
tools/processes access to change the bundle or move its files during a run
(an opted-in shell has that access and is trusted, by instruction, not to).
There is no connector binary attestation or containment of a malicious
launcher. Without the shell opt-in and with `workspace: false`, no shell or
filesystem capability is granted; with it, commands have the daemon user's full rights (see "Ordinary
shell").
