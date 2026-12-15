# Bundle Memory v1 Pilot closure: reproducible local candidate

**Prepare and verify only.** This builds a *disposable, local* Bundle Memory v1
candidate from exact inputs and checks it offline with a mock provider. It
does not bind a provider, credentials, Zulip, a service unit or live state.
It is not a launch approval, not a portable bundle, and **not
stock-Host-compatible** (see [Stock Host differential](#stock-host-differential)).
Kitchen and the Service Home (owned separately) consume a materialized tree;
this directory doesn't change them.

## What is pinned

| Input | Pin | Source |
| --- | --- | --- |
| Host | the commit you materialize (`HOST_REV`, default `HEAD`); it must carry this directory, byte for byte | this repository, `git archive` |
| Agent Framework 0.34.0 | `2ca607ce85ce63b3c93ed9e1dd6bc14da1120658` (tree `85122764…`), branch `bundle-memory`; packed `sha512-4Kz2VE…`, payload digest `d9b08ad7…` | [Agent Framework fork](https://github.com/theaspirational/agent-framework) (npm `0.34.0` is a different commit) |
| Context Manager | `0.27.0`, `sha512-7keQwf…` | npm registry |
| Membrane | `0.10.4` (stock), `sha512-Go22o0…` | npm registry |
| Chronicle | `0.6.0`, `sha512-qKfVoX…`; linux-x64 addon `2ef50d02…` | npm registry |
| OKFy | `ebb8827d0cfd587c01da666a8ad8864bf9df7d32` (tree `f8b604b3…`), public fork `main` | `https://github.com/theaspirational/okfy` |
| OKFy Python deps | OKFy's own `adapters/mcp/uv.lock`: 30 requirements active on Linux CPython, hash-checked wheels | PyPI |
| Tools | Node 22.23.3, npm 10.9.9, Bun 1.4.4, Python 3.12 (enforced); git, Python patch and binary hashes recorded in the receipt, not enforced | caller |

Full values: [pins.json](pins.json). The registry package trees are the same
bytes as the tested pilot staging (same per-file tree digests).

**Derived files, not hand-written.** `relock.sh` makes them with the public
registry; review their diff when regenerating:

- `af-build.package-lock.json`: AF commits no lock; this one resolves AF's
  own `package.json` at the pin, which builds `dist` with AF's stock `tsc`.
  It records the ranges as resolved when generated, not forever.
- `host.package-lock.json`: the Host's stock `package-lock.json` with only the
  four stack entries (and the root's dependencies) moved to the pins, AF as
  the packed tarball. The other 163 entries equal the stock lock.
- `okfy-requirements.txt`: from OKFy's `uv.lock` (runtime deps only; OKFy
  itself runs from the pinned archive, as provisioning does with `--okfy-repo`).
- `pins.json` `agentFramework.tarballIntegrity` and `installedTreeDigest`:
  `npm pack` of the build, and the digest of its payload. It repeated byte
  for byte across separate builds, and on Node 22.12.0 / npm 10.9.0 too;
  other versions could gzip differently, so `materialize.sh` refuses tool
  drift unless `PILOT_ALLOW_TOOL_DRIFT=1` (the integrity check still decides).

The stock `package-lock.json`/`bun.lock` are unchanged and still resolve AF
0.30.0, CM 0.24.0, Membrane 0.8.0 and Chronicle 0.5.0. A stock checkout is not
this candidate.

## Provenance and environment

- **One closure per Host commit.** `materialize.sh` refuses unless this
  directory equals `HOST_REV:scripts/pilot/closure` file for file, so the
  scripts, pins and locks used are the Host commit's own. The receipt
  records the Host commit and tree, the closure tree and every closure file's
  blob ID (`closure.ls-tree`). `check.sh` refuses a tree another closure
  made: run the check of the commit that made it (any checkout of that commit,
  or `$OUT/host/scripts/pilot/closure/check.sh`).
- **Clean environment.** All three scripts re-run themselves under `env -i`
  with `PATH` and only: `AF_REPO OKFY_REPO BUN PYTHON HOST_REV PILOT_CACHE
  PILOT_OFFLINE PILOT_ALLOW_TOOL_DRIFT TERMINAL_SESSIONS_ROOT
  TERMINAL_SESSIONS_NODE` and the proxy variables. `PIP_*`, `npm_config_*`,
  `PYTHON*`, `NODE_OPTIONS`, `GIT_*`, `HOME` and the rest of a workstation's
  settings are not seen. pip also runs `--isolated`. Git runs without system
  or global config, so `AF_REPO`/`OKFY_REPO` must be owned by the caller.
- **Private config from the first probe.** The tool version checks run in an
  empty scratch directory with a private `HOME`, `TMPDIR` and npm user/global
  config, npm's project config pinned there (`--prefix`), and Python `-I -S`.
  (npm loads every config file before it answers `--version`; with no `HOME`
  it falls back to the account's `~/.npmrc` and a `.npmrc` above the caller's
  directory.) `PATH`, the tool binaries, `AF_REPO`/`OKFY_REPO` and any proxy
  variables are still the caller's and must be trusted.
- **Inventory before receipt.** The venv must hold exactly the requirements
  whose markers hold here, at their versions, from wheels whose sha256 the
  requirement pins (`okfy-venv-check.py`, with pip's install report), or no
  receipt is written.

## Run procedure (Linux x64)

Needs `git`, `openssl`, Node 22.23.3 with npm 10.9.9 on `PATH`, Bun 1.4.4,
Python 3.12 with `venv`, and a git directory containing the AF pin (`AF_REPO`;
clone the fork’s `bundle-memory` branch with its history). The first run reads
registry.npmjs.org, PyPI and GitHub (public, no credentials).

```sh
H=/path/to/connectome-host            # a clean checkout of the candidate commit
OUT="$HOME/pilot-candidate"           # must not exist
export AF_REPO=/path/to/agent-framework BUN=/path/to/bun-1.4.4 PYTHON=python3.12
export PILOT_CACHE="$H/tmp-pilot-cache"
"$H/scripts/pilot/closure/materialize.sh" "$OUT"    # fresh: fills PILOT_CACHE from the network
"$H/scripts/pilot/closure/check.sh" "$OUT"          # RESULT <gate> pass|FAIL, exit 0 only if all pass
# Cache-only: no network at all, from the same PILOT_CACHE, into a new OUT
PILOT_OFFLINE=1 "$H/scripts/pilot/closure/materialize.sh" "$OUT-offline"
```

Two materializations of one commit from one set of pins have the same
`nodeModulesDigest`, `nodeModulesEntriesDigest` and Python inventory in their
receipts; compare them.

`check.sh` runs offline, in two stages.

**Admission: read and hash, nothing of the candidate runs.** Before any
gate, the venv's `bin/python` must resolve to the base interpreter the
receipt names, with the same sha256; that base interpreter, `-I -S`, is the
one that probes and checks the venv. Then, always, all of: `host-source`
(every Host file is the commit's; package.json and lock are the pinned
ones; no extra file such as a `.env`, `bunfig.toml` or `.npmrc`), `tree`
(`npm ls --all`, exact stack, `node_modules` as materialized: the regular
files' bytes (`nodeModulesDigest`) and every entry's type, mode and link
target (`nodeModulesEntriesDigest`, which covers `node_modules/.bin/*`),
with no link leaving `node_modules`), `stack-bytes` (installed
CM/Membrane/Chronicle trees vs pins; the installed AF equals the pinned
tarball's payload file for file, `dist/` included, and its `src/` equals
the commit) and `python` (the venv inventory above, RECORD hashes intact, no
`.pth`, system site-packages off). The first admission gate that fails stops
the run: every later gate prints `RESULT <gate> NOT RUN`.

**Execution: only after admission passed.** `resolution` (Bun → AF source,
Node → AF dist, both import with the private main-round seam), `types-host`,
`types-bundle-memory` (the verified `typescript/bin/tsc` file, not the
`.bin` link), `native-controls` (v1 assembly, held wake, cannot-start gap
and release, restart while held, provider-reading trigger), `native-okfy` (joined native v1 write → cut →
read-only recall with pinned OKFy and real Chronicle; pinned OKFy's
undeclared-type refusal answered by the one correction, then written), `pilot-provision`
(`check-bundle-memory.sh`) and `stock-differential` (below). A failing
execution gate doesn't stop the next one.

A gate passes only if every command in it succeeds. A test gate needs exit 0,
its exact pass and skip counts and an explicit `0 fail`: a skipped or missing
target case fails it. **Only `check.sh <out>` with no gate names gives the
verdict**, `RESULT all pass`, exit 0: the tree is what its pins say and its
Bundle Memory gates pass on the mock provider. It does not mean the Host is
compatible with its stock behavior, nor that a resident is ready. Naming
gates (`check.sh <out> native-okfy`) runs admission and those gates; passing,
it ends `RESULT partial check passes (…): not the candidate verdict`.

**Optional actual shell.** `pilot-provision` has one case that drives the
stock terminal-sessions shell (`theaspirational/terminal-sessions-mcp`
`4d4f879`, package 1.7.3, see
[recipes/pilots/bundle-memory/README.md](../../../recipes/pilots/bundle-memory/README.md)).
This closure does not pin or build that closure. To run the case, give
`check.sh` both `TERMINAL_SESSIONS_ROOT=/absolute/built-closure` and
`TERMINAL_SESSIONS_NODE=/absolute/node` (one that loads its `node-pty`); the
gate then needs 35 passes and no skip. Without them it needs 34 passes and the
one skip, and says the actual-shell case was not established. Giving only one
is refused.

## Isolated mock candidate (not a launch)

A disposable agent from the materialized tree, offline, mock provider:

```sh
OKFY_REPO=$(node -p 'require(process.argv[1]).okfy.repo' "$OUT/receipt.json")
cd "$OUT/host"
"$BUN" --no-install scripts/pilot/provision-bundle-memory.ts --dir "$OUT/agent" \
  --okfy-repo "$OKFY_REPO" --okfy-python "$OUT/okfy-venv/bin/python"
cd "$OUT/agent"
"$BUN" --no-install "$OUT/host/scripts/pilot/preflight-bundle-memory.ts" ./recipe.json
printf 'Hello synthetic smoke.\n' | "$BUN" --no-install "$OUT/host/src/index.ts" ./recipe.json
```

This shows that the candidate provisions, preflights its 12-tool OKFy stdio
handshake and completes a synthetic turn. It is **not** a real launch: there is
no provider or Gate binding, no `nativeReview` v1Window/v1AutoStart recipe, no
service identity, unit or fencing, no Zulip, and no live history.

## Handoff to Kitchen and a second machine

What another machine needs, all of it outside this repository:

1. **The AF object.** Use the exact pilot commit from the public fork.
   The branch tip can contain later changes. Verify the tree in `pins.json`.
2. **A clean checkout** of the exact Host commit (branch name plus SHA), not
   a copied tree, venv or receipt: those are path-bound. Materialize there.
3. **Linux x64 glibc** (Chronicle's addon), CPython 3.12 with `venv`, and the
   pinned Node/npm/Bun, with git and openssl.
4. **Either public network access** for the first materialization (npm,
   PyPI, GitHub), **or a seeded `PILOT_CACHE`** with the npm cache, the
   platform's wheels and the OKFy objects (`okfy.git`), then `PILOT_OFFLINE=1`.
   Keep the OKFy repository at the receipt's path for provisioning.
5. Run `check.sh` there. Do not rerun `relock.sh` as an install step: it
   re-resolves, and its output is a new set of pins to review.

What Kitchen must still do (the detached Kitchen recipe targets other
inputs: Host `d13749…`, different AF and patched direct-transport Membrane
tarballs, Bun 1.4.3/Node 24.14.0, and its own `sourceMeta` preflight refusal):
port these input pins and this build, reconcile transport and the generated
recipe/preflight, and rerun these checks in Kitchen. Version labels alone do
not bridge those differences. Provider/Gate binding, the `nativeReview`
v1Window/v1AutoStart recipe, service identity/unit and fencing belong to
Kitchen and the Service Home, under their own approval.

## Stock Host differential

**This candidate is not compatible with the stock Host, and nothing here
claims it is.** The whole Host suite (285 files, 4,772 tests) ran on an
archive of the same Host commit twice: once with the stock lock, once with
this closure. Both runs used the same Bun, Bun on `PATH`, and an empty HOME;
the files not identical-pass were rerun with loopback allowed. **18 tests
pass on stock and fail here.** Two more fail on both and are not attributed
(`queued explicit prompt and maxTokens precedence survive caller disposal`,
a 5 s timeout, and `every tag connectome-host's own strings begin with is a
named tag`). `pins.json` `hostCompatibility` lists the 18 and two controls.
On every check the `stock-differential` gate runs exactly those 20 cases
(Bun's `-t` filter) and requires: each listed failure fails and each control
passes, each reported once; no other case; and one run that ended normally
(Bun's exit 1 for failing tests) with one complete summary agreeing with
those counts. An aborted runner, a missing summary or a runner error fails
it. A change in the outcome of any of these cases fails the check until it
is reviewed. **What it does not check:** why a listed case fails (a case
that starts failing for a new reason still matches), and every other test,
in these files (the run reports some 300 as `filtered out`) or elsewhere.
A claim about the rest of the suite needs its own stock/candidate comparison,
as above.

**Fork inheritance of rows written outside the framework (11).** AF
`2ca607ce` with CM 0.27 present rows into each agent's window (AF #291). A
row written straight into a context manager with `addMessage`, outside the
framework, stays out of the window until the framework presents it at a turn
start or tool boundary. A fork's dry compile of its parent reads that window.
These tests write their parent history that way, so the fork doesn't
inherit it. With the test's own writes presented, all 11 pass unchanged. A
fork launched from the parent's own turn does carry the parent's history
(controls, which pass on both stacks, in `subagent-fork-turn-history`):

- carries the parent's history into the child's first request
- a parent turn whose tool call is no fork sends no child request

The first identifies the child by a model only the fork uses, and requires
the parent's next request to come after the child's and carry its answer.
The second is the same turn with the call renamed to a tool no module
serves: no request for the child's model may appear, so the first can't
pass on parent requests alone. They show one sync fork inheriting a
turn-delivered message, not arbitrary history, queued forks or direct
writes. The residual risk is Host code that writes to an agent's context
manager directly while it runs (e.g. `notices-module`, `panel-data`): such
rows reach a fork only once presented.

- `subagent-unsent-compiles`: a fork compiles its parent's context dry and seeds its stream from that compile; its launch check is a real compile
- `subagent-allowed-tools`: fork queued acceptance survives ephemeral caller exit and permission mutation
- `subagent-allowed-tools`: fork retry reuses admission tools after ephemeral caller exit, untouched by what the first attempt and the caller changed
- `subagent-launch-orientation`: a fork on a model override: receipt and first context state the same launch; the start says what happened
- `subagent-launch-orientation`: a fork call with no id inherits the whole context, and says why
- `subagent-launch-orientation`: a fork's seed leaves the parent's stored injections out
- `subagent-launch-orientation`: structural: the call's exchange keeps its other blocks; later messages are dropped
- `subagent-launch-orientation`: a parent that has left the framework by the start: the fork still inherits its context, cut at the call, and its tools are not compared
- `subagent-launch-orientation`: carries the orientation, and its tools are the ones the orientation names
- `subagent-launch-orientation`: a fork refused for its call is told the way out its caller's own rules allow: a spawn, or its own stream
- `subagent-launch-orientation`: in XML tool mode, a fork's first request shows no sibling fork, and each result names its tool, so its own is told apart where it leads

**Subagent retry classification (2), a behavior change.** AF words a failed
model call as `the model call failed (<membrane type>[, HTTP <status>])` and
does not echo the provider's text. The Host retries a subagent on words in
that text (`overloaded`, `econnreset`, `network`, `timeout`, 5xx, 429). A
`network`, `timeout`, rate-limit or 5xx-status error is still retried. An
error Membrane classifies as `unknown`, or as `server` with no status (a bare
"the provider is overloaded"), is no longer retried, where stock retried it.

- `subagent-lifecycle-tools`: a retry after its run was adopted registers under the adopter, not under the launcher's nearest live ancestor
- `subagent-lifecycle-tools`: a retry after the caller ended registers under the caller's nearest live ancestor and returns to it

**Wording and shape (4).** Exact-text expectations, with the semantics
otherwise unchanged. With only its wording assertion removed,
`subagent-provider-wait` passes all 10 cases here (no restart, no throttle).

- `subagent-lifecycle-tools`: a queued launch whose caller ended and which then fails tells the primary whose run it was (AF failure wording)
- `subagent-provider-wait`: fails a subagent without a restart on the framework's own error, built as the framework builds it, for a long wait, one that can't be represented and one that isn't a number (AF failure wording)
- `update-audit-stores`: a store that opened and won't close isn't audited, and every store opened is closed, its answer standing (CM's topology refusal now contains `;`)
- `autobio-progress-snapshot`: returns the expected shape after branch state is initialized (CM adds `l1WaitingOnTools`, `mergesWaitingOnTools`)

**Web UI trace table (1).** The Web UI's table has no entry for AF's newer
trace types (`presentation:*`, `inference:held`/`hold_ended`, `gate:*`,
`message:lost`, …).

- `web-ui-observers`: every trace type the installed agent-framework defines has an entry in the table

None of these is the native v1 memory cut, write or recall, which the gates
above exercise. Use the Host's forks and subagent retries on this stack only
after the next slice (outside this closure) settles them. That slice should
decide whether Host writes to an agent's context should go through framework
presentation, classify retries on Membrane's structured type rather than
words, update the trace table, and bring these tests to assertions that hold
on both stacks without dropping what they check.

## Not covered

- Exhausted pressure stays held with no gap; there is no reviewed-overlap
  setting. Nothing here changes either.
- The joined case is scripted: it proves ordering, a checked write and
  read-only recall, not model judgement, provider fidelity, crash/cold-restart
  durability or a live resident.
- Only Linux x64 / CPython 3.12 was checked. Web UI is not built (its own
  stock lock carries no stack package).
