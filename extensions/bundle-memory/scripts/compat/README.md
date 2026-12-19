# Bundle Memory state compatibility fixture (offline)

Does a candidate Host start, answer and review on state an earlier Host wrote?
This directory answers that offline. It writes synthetic previous-version state
with the **real code of a pinned, materialized Host tree**, then runs a candidate
tree on disposable `cp -a` copies of that state. It uses no provider, network,
credentials, live store or live bundle, and copies nothing from a live agent.

It is a fixture, not a closure gate. `check.sh` does not run it. It is also not a
migration tool and not an upgrade approval.

## Run

Both trees are `extensions/bundle-memory/scripts/closure/materialize.sh` outputs. The previous tree
is materialized at the previous Host commit; the candidate tree at the candidate
commit. Each has `host/`, `okfy-venv/` and `receipt.json`.

```sh
BUN=/path/to/bun-1.4.4 OKFY_REPO=/path/to/okfy.git \
  extensions/bundle-memory/scripts/compat/run.sh "$PREV_OUT" "$CAND_OUT" "$WORK"   # WORK must not exist
```

`run.sh` took about 70 seconds here. It writes, all under `$WORK`:
- `state-{pending,owed,held}/`, the generated state, with `manifest.json`: the
  stored strategy state, each row's id, sequence and digest, and the store's
  file digests;
- `check/<variant>-<case>/`, one disposable copy per case;
- the logs.

The steps can also run separately:

```sh
bun generate.ts --variant pending|owed|held --host $PREV_OUT/host --okfy-repo $OKFY_REPO \
  --okfy-python $PREV_OUT/okfy-venv/bin/python --bun $BUN --out $WORK/state-pending
bun check.ts --host $CAND_OUT/host --okfy-python $CAND_OUT/okfy-venv/bin/python --bun $BUN \
  --state $WORK/state-pending --work $WORK/check [--case <name>]...
bun inspect.ts --host $CAND_OUT/host --store <a COPY of a session store directory>
```

Run them from an empty directory. Bun reads a `.env`, `bunfig.toml` or
`tsconfig.json` from the current directory.

The scripts import every Host and stack module from the tree named by `--host`,
through `Bun.resolveSync` on that tree. Nothing is imported from this checkout.
The in-process assembly is the one the closure's `native-okfy` gate runs:
- a real AgentFramework over a real Chronicle store;
- the real bundle-memory coordinator, strategy and module;
- pinned OKFy over stdio;
- a scripted transport;
- AF's default error policy, as `src/index.ts` uses it.

## What `generate.ts` writes

The real entry point, `src/index.ts` with the provisioned recipe and v1 native
Review, runs on the mock provider and creates the session store (gen.0). The
in-process Host then runs, in order:
1. ~34.5k tokens, answered.
2. A ~34.5k wake over the 70k cap is held. Every Review reply is unusable, so
   3 attempts end in a **gap**: `review-failed`, no credit. The window moves and
   the wake is answered.
3. A wake over the cap starts a pressure Review. Through pinned OKFy it creates a
   core concept and a note. The pass is credited through B, the window moves and
   **gen.1 is active**.

Then one of three variants. They cannot stand in one store: the next ordinary
select after a credit moves the window and activates the pending generation first.
- **`pending`**: a ~36k answered wake, then a context-limit pass updates the
  core concept. It is credited and **gen.2 is pending**, not active. The window
  (~84k) is over the Review ceiling, so the pass is the **bounded recovery
  lane**, not a v1 window pass. Its source stops before the last answered
  exchange: the credit (69) is short of the stored WAKE-D exchange (71–74), and
  **no window move is owed**.
- **`owed`**: the same with a ~28k wake. The window fits the Review ceiling, so
  the context-limit pass is a **whole-window v1 pass**. It credits through the
  last stored row and stages **gen.2 pending**, and it **owes the next window's
  start**, not yet taken when the Host stops.
- **`held`**: a wake over the cap opens a pressure episode. Its first attempt
  fails, and the **episode stays open**: attempts 1 and boundary B are
  persisted, and the held row is stored but not answered.

Every row stays in the store.

## Cases in `check.ts`

Each case prints `RESULT <variant>/<case> pass|FAIL|KNOWN-FAIL|UNEXPECTED-PASS <detail>`.

| Case | Asserts |
| --- | --- |
| `load-turn-review` | The loaded strategy state equals the stored one and all rows are kept. An ordinary turn is answered: `pending` activates gen.2, `held` resumes the episode, credits B and answers the held input. A native Review commits a note through pinned OKFy (exactly one bundle commit, bundle clean). The stored gap is unchanged. A cold reopen reads back what was written. |
| `restart-keeps-owed-window-move` (`owed` only) | After a restart, the first turn moves the window at the stored credit, with no hold, no Review round and no new gap. The credit is unchanged, the pending generation activates, the saved owed move is dropped with the move, and every row is kept. On state with a saved `v1WindowMove`, its boundary must equal the credit. |
| `pending-bounded-credit-tail-no-new-gap` (`pending` only) | The first turn after a restart is held, and its episode reviews the rows after the bounded credit through B as a bounded follow-up source: one Review round whose source has `WAKE-D` but neither the reviewed rows (`WAKE-C`) nor the held input. It credits through B, with no new gap. The window starts at the first stored row after B (in the fixture, AF's own notice row 78, then the held input), the pending generation activates, every row is kept, and the held input is answered in the moved window. No maintenance tick runs before the turn: one would let the ordinary recovery lane review the tail first, which is not the case under test. Fixed by the bounded follow-up pass. A reader without the fix FAILs it. |
| `cli-start-turn` | The real `src/index.ts` starts on the copy and answers one line (mock provider). History, gap and generations are kept. |
| `control-chronicle-open-close` | What a plain Chronicle open+read+close changes on disk. |
| `refuse-*` | Newer state version (4), non-object state, missing `pendingGeneration`, unknown gap reason, active-core digest mismatch, newer Chronicle format (MANIFEST 9). Also these DNA and core witnesses: untrusted DNA drift (recipe pin unchanged); a committed DNA change the recipe now pins; uncommitted core drift; an operator's committed core hand edit (committed with `--no-verify`, the bypass the bundle's OKFy hook names). In every case, both the in-process Host and the CLI refuse. Chronicle's record log, MANIFEST, branches and blobs stay byte-identical, the content Chronicle reads back is unchanged, and the bundle is unchanged. The new DNA and core cases are witnesses that this Host has **no transition**: today they stop safely. |
| `corrupt-record-log-*` | A damaged middle of the record log is refused with nothing changed. The torn tail case is a known failure, below. |
| `hold-unreadable-write-journal` | The Host starts under the durable write hold and does not rewrite the strategy state. |
| `accept-*` | Unknown top-level or gap fields, and absent optional v1 fields: whether the state loads, and whether the field survives the strategy's next write. |

`KNOWN_FAIL` in `check.ts` lists the confirmed defects of the legacy Host and
Chronicle 0.6.0. They print `KNOWN-FAIL` and are not counted. If one passes, it
prints `UNEXPECTED-PASS` and fails the run, so a fix shows up; remove it from the
list then.
- `restart-keeps-owed-window-move` (`owed`), **only on state without
  `v1WindowMove`** (state an earlier Host wrote). Before the move was persisted, a
  credited v1 window pass kept the move it owes only in memory
  (`v1WindowBoundary`). Only a settled pressure episode persisted its
  `moveThrough`, so a restart lost the move. The first turn after the restart
  then saw the unmoved window over the cap and was held. Its pressure episode
  settled at the credit with no Review round, and the window moved only after
  that hold.
  - **Fixed for new credit.** A credited v1 window pass saves its
    owed move as `v1WindowMove: { throughSequence }` in the same state write as
    its credit. A restart restores it, so the first turn starts the next window
    right after the pass's own boundary. On state the candidate itself wrote, the
    case is expected to pass. Run with an earlier reader on that state (`--case
    restart-keeps-owed-window-move`), it fails: that reader ignores the field.
  - **Not recovered on legacy state.** State written without the record does not
    say which pass credited the frontier: a bounded pass credits and stages a
    pending generation too. The credit or the pending generation alone is not cut
    authority, so no move is derived, and legacy state behaves as before. Use
    `inspect.ts` before a restart: it names an unrecorded owed move. Restart such
    a store only after the next ordinary exchange has moved the window.
- `pending-bounded-credit-tail-no-new-gap` (`pending`) is **fixed and no
  longer listed**. It was not a restart defect:
  the bounded pass owes no move, and an intermediate Host version recorded
  the same gap in the generating process, with no restart. The first over-cap
  turn was held, with B = 74. The pressure view from the anchor through B
  (~84k) was over the Review ceiling, so the episode recorded **gap 71–74**
  (`review-not-started/start-exceeds-ceiling`) and moved the window to 78
  without credit.
  - **The fix.** The episode now reviews the rows after the credit through B as
    a bounded follow-up source, with the reviewed rows and the held input left
    out. It credits through B and moves the window past B, as a credited
    episode does. The bounded credit itself is never a window start.
  - **On an earlier reader** the case FAILs with the old gap.
  - **In `load-turn-review`** the `pending` variant now provides that follow-up's
    one Review reply. A reader without the fix leaves it unused and drops it.
- `corrupt-record-log-torn-tail`. Chronicle's open truncates a torn tail record,
  as its documented crash recovery, and the Host then starts and appends records.
  A corrupt tail therefore cannot "stop without rewriting the store" at the Host
  level.

`inspect.ts` checks a stopped agent's session store before a restart. Run it on a
**copy** only: Chronicle 0.6.0 rewrites `state.bin` and `state-indexes.bin` on
every open, even a read. It prints the state and these preconditions, and exits 3
when one fails:
- version 3;
- no unknown fields;
- no write journal;
- no open episode;
- no unrecorded owed window move. A move saved as `v1WindowMove` (at or past the
  anchor) is restored by a reader supporting the owed move and passes. A move whose credit is
  only implied by `reviewedThroughSequence >= anchor` fails.
