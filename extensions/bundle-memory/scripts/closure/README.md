# Bundle Memory v1 Pilot closure: reproducible local candidate

**Prepare and verify only.** This builds a *disposable, local* Bundle Memory v1
candidate from exact inputs and checks it offline with a mock provider. It
does not bind a provider, credentials, Zulip, a service unit or live state.
It is not a launch approval, not a portable bundle, and **not
stock-Host-compatible** (see [Stock Host differential](#stock-host-differential)).
Kitchen and the Service Home (owned separately) consume a materialized tree;
this directory doesn't change them.

**The pins are of the stack of 19 December 2026** (Agent Framework 0.37.2). Nothing builds a release from them:
releases are built by Kitchen's `scripts/build-release.mjs` from the commits in the template's `sources.json`
(OKFy's Python requirements with `okfy-requirements.py` from here). `materialize.sh` refuses a Host commit whose `package.json`
takes other stack versions, before it builds anything. The current stack also has builds of our own Context
Manager and Membrane, which this directory, made for their npm releases, cannot pin yet.

## What is pinned

| Input | Pin | Source |
| --- | --- | --- |
| Host | the commit you materialize (`HOST_REV`, default `HEAD`); it must carry this directory, byte for byte | this repository, `git archive` |
| Agent Framework 0.37.2 | `b60f1e4e8c4202d7aec7cb29429af471ea897e9e` (tree `4b6cfc18…`), branch `port/bundle-memory-upstream`, on AF main `cd3eec50`; packed `sha512-+o3Omi…`, payload digest `cab225f4…` | [Agent Framework fork](https://github.com/theaspirational/agent-framework) (npm `0.37.2` is a different commit) |
| Context Manager | `0.30.1`, `sha512-d0IRF7…` | npm registry |
| Membrane | `0.10.4` (stock), `sha512-Go22o0…` | npm registry |
| Chronicle | `0.8.1`, `sha512-n+w/3I…`; linux-x64 addon `573c4dc8…` | npm registry |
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
  the packed tarball. The other 86 entries equal the stock lock.
- `okfy-requirements.txt`: from OKFy's `uv.lock` (runtime deps only; OKFy
  itself runs from the pinned archive, as provisioning does with `--okfy-repo`).
- `pins.json` `agentFramework.tarballIntegrity` and `installedTreeDigest`:
  `npm pack` of the build, and the digest of its payload. It repeated byte
  for byte across separate builds, and on Node 22.12.0 / npm 10.9.0 too;
  other versions could gzip differently, so `materialize.sh` refuses tool
  drift unless `PILOT_ALLOW_TOOL_DRIFT=1` (the integrity check still decides).

The stock `package-lock.json`/`bun.lock` are upstream's and resolve AF 0.37.2
from npm (a different commit), CM 0.30.0, Membrane 0.10.4 and Chronicle 0.8.0.
A stock checkout is not this candidate.

## Provenance and environment

- **One closure per Host commit.** `materialize.sh` refuses unless this
  directory equals `HOST_REV:extensions/bundle-memory/scripts/closure` file for file, so the
  scripts, pins and locks used are the Host commit's own. The receipt
  records the Host commit and tree, the closure tree and every closure file's
  blob ID (`closure.ls-tree`). `check.sh` refuses a tree another closure
  made: run the check of the commit that made it (any checkout of that commit,
  or `$OUT/host/extensions/bundle-memory/scripts/closure/check.sh`).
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
"$H/extensions/bundle-memory/scripts/closure/materialize.sh" "$OUT"    # fresh: fills PILOT_CACHE from the network
"$H/extensions/bundle-memory/scripts/closure/check.sh" "$OUT"          # RESULT <gate> pass|FAIL, exit 0 only if all pass
# Cache-only: no network at all, from the same PILOT_CACHE, into a new OUT
PILOT_OFFLINE=1 "$H/extensions/bundle-memory/scripts/closure/materialize.sh" "$OUT-offline"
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
[extensions/bundle-memory/pilots/README.md](../../../extensions/bundle-memory/pilots/README.md)).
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
"$BUN" --no-install extensions/bundle-memory/scripts/provision-bundle-memory.ts --dir "$OUT/agent" \
  --okfy-repo "$OKFY_REPO" --okfy-python "$OUT/okfy-venv/bin/python"
cd "$OUT/agent"
"$BUN" --no-install "$OUT/host/extensions/bundle-memory/scripts/preflight-bundle-memory.ts" ./recipe.json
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
claims it is.** The whole Host suite (395 files, 8,022 tests) ran on the same
Host commit twice: once with the stock lock, once with this closure, with the
same Bun and environment. **4 tests pass on stock and fail here.** 45 fail on
both, from this environment (no loopback listener, no provider network); one
long-standing one is listed under `failOnBoth` (`every tag connectome-host's
own strings begin with is a named tag`). `pins.json` `hostCompatibility` lists
the 4 and three controls. On every check the `stock-differential` gate runs
exactly those 7 cases (Bun's `-t` filter) and requires: each listed failure
fails and each control passes, each reported once; no other case; and one run
that ended normally (Bun's exit 1 for failing tests) with one complete summary
agreeing with those counts. An aborted runner, a missing summary or a runner
error fails it. A change in the outcome of any of these cases fails the check
until it is reviewed. **What it does not check:** why a listed case fails (a
case that starts failing for a new reason still matches), and every other
test. A claim about the rest of the suite needs its own stock/candidate
comparison, as above.

**Release-set ranges read the pinned package.json (4).** The materialized
Host `package.json` takes each stack package at its exact pin and AF as the
packed tarball (`file:`), so the checks that read the release ranges from it
fail by construction. The membrane check, whose pin equals the stock release,
passes on both and is a control.

- `dependency-ranges`: takes agent-framework from 0.37.2, the first that admits context-manager 0.30.0: not 0.37.1, which takes only 0.29, nor 0.36.0, the first that takes context-manager 0.29.0 and admits chronicle 0.8.0, nor 0.35.4, nor 0.35.3, the first whose workspace takes outsideMounts, nor 0.35.2, the first whose listMcplServers rows carry each server's serverInfo, nor 0.35.1, the first whose sameRoundSkipReplyTextPolicy 'ask' holds text on the XML tool path and which agent_settings switches, nor 0.35.0, the first with sendSilencing and primaryWaitsForAuxiliary
- `dependency-ranges`: takes context-manager from 0.30.0, the release the stack runs on, which agent-framework 0.37.2 admits: not main's 0.23.0 or 0.24.0, which have no window APIs, nor 0.25.0 to 0.28.0, which would be a second copy beside the framework's, nor 0.29.0, the release before it
- `dependency-ranges`: takes chronicle from 0.8.0, the first whose write retries a failed fsync of the log on the same store: not 0.4.0, or the published 0.5.0, which have no batched append, nor 0.6.0 to 0.7.1, the releases before it
- `dependency-ranges`: declares each @animalabs package agent-framework and context-manager depend on within their range, so an install takes one copy of each

**What the port onto upstream main settled.** The earlier closure (AF
`2ca607ce`, CM 0.27, Chronicle 0.6) listed 18 stock tests that failed here:
fork inheritance of rows written outside the framework (11), subagent retry
classification (2), wording and shape (4) and the Web UI trace table (1).
On this stack all 18 pass, because the Host and AF they ran against are now
upstream's, with the Bundle Memory changes carried on top.

Controls (pass on both):

- `subagent-fork-turn-history`: carries the parent's history into the child's first request
- `subagent-fork-turn-history`: a parent turn whose tool call is no fork sends no child request
- `dependency-ranges`: takes the membrane the stack runs on

None of these is the native v1 memory cut, write or recall, which the gates
above exercise.

## Not covered

- Exhausted pressure stays held with no gap; there is no reviewed-overlap
  setting. Nothing here changes either.
- The joined case is scripted: it proves ordering, a checked write and
  read-only recall, not model judgement, provider fidelity, crash/cold-restart
  durability or a live resident.
- Only Linux x64 / CPython 3.12 was checked. Web UI is not built (its own
  stock lock carries no stack package).
