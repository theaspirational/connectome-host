- Non-itinerary Native Memory Review can now apply one to four independent
  updates in one plan, each a create or update of a different `notes/` or
  `core/` concept, including creating a `core/` concept when the pass itself
  read it as absent (create-only write against the pinned OKFy). Every update
  is validated against the pass's own reads before the first write; a repeated
  path or body refuses the plan. The writes are separate OKFy operations, not
  a transaction: the plan is credited only when all are confirmed, a stop
  after a landed write keeps it and credits nothing (`write-incomplete`), and
  an unknown outcome stops as before (`write-unconfirmed`).
- The exact operation record of each native Review write (concept, OKFy
  operation ID, base and digests, no content) is saved and synced before
  dispatch. A stop on an uncertain or incomplete plan now survives a restart
  or a lost process and is cleared only by an explicit reconciliation, which
  never replays a write and never advances the reviewed frontier.
- Reconciling that stop now requires committed evidence. An operation is
  *landed* only on its own `Okfy-Operation` commit proving the receipt and
  the concept transition; a receipt row or changed file in the working tree
  without that commit is *uncommitted* and keeps the stop. *Not-landed* needs
  more than absence: the operation was never dispatched, was refused, or its
  writer was this running Host's own Review client, which the Host closes
  and has confirmed exited first. A dispatched operation of an earlier Host
  process with no commit stays stopped (*writer-unsettled*).
- The stored write journal is validated strictly (exact fields and types,
  unique operations and targets, a producible status order, and the state's
  own generation, frontier and confirmed core); a malformed or unbound record
  keeps the stop and cannot be reconciled.
- Every write of a native plan now passes the new-effect gate: an ordinary
  turn with priority or a quiesced Host stops the plan before its next write.
  The write already dispatched is still finalized and the partial plan is a
  durable `write-incomplete` stop.
- Reconciliation binds the journal's recorded core file list to the
  confirmed generation's digest before using it, also while a generation is
  pending: the core before the plan is rebuilt from the bundle (committed
  on-disk files, landed core writes undone to their commits' parent blobs),
  its snapshot digest must be the stored confirmed digest
  (`core-not-confirmed`) and the journal's list must be exactly its files
  (`recorded-core-unbound`); otherwise the stop stays. The journal's own
  digest field no longer vouches for the list beside it.
- Operator workflow over the Web UI socket, accepted only from a session
  authenticated with the configured `basicAuth` credentials (never an
  observer, never a slash command): `request-memory-review-holds` lists the
  current holds with the exact binding (identifiers, digests and statuses
  only, bounded), and `memory-review-reconcile` (`agent`, `bundleDnaSha256`,
  `operationId`, the hold's current open operation) settles one, answered by
  `memory-review-reconcile-result`. `scripts/memory-review-hold.ts` is the
  operator client (`list`, `reconcile`); the browser frontend has no button.
- Reconciliation results are a closed set of codes, each with one fixed
  sentence. Exception text is never sent to a client or written to the
  operator log (one bounded line on the Host's stderr instead), and the
  operator-log entry carries the code and outcome counts, not concept IDs.
  `reconcileReviewWriteHold` results gain `code`; `reason` is the fixed
  sentence.
- Native Review instructions no longer contradict themselves on core IDs: an
  update takes its ID from a pack heading; a create proposes a new canonical
  ID no heading shows and is accepted only on same-pass absence evidence.
- Not done: settling a dispatched, uncommitted operation after a restart
  (`writer-foreign`; the stop stays, with no timeout and no override). That
  needs either an OKFy operation fence (a committed void of one operation
  ID, checked by every writer where OKFy already looks up `Okfy-Operation`)
  or a persisted, verifiable exclusion of the earlier writer process. The
  qualified scope is one Host process that is the bundle's only writer.
- README: a `dna/` or other foreign update path is reported as
  `invalid-decision` (the parser refuses it), not `plan-scope-refused`.
- Private Memory Review search is notes-only: `core/` concepts no longer
  appear as search hits or omitted IDs (the confirmed core is already
  injected). A core concept is read only by its exact ID, which the Review
  instructions now tell the resident to take from the pack's
  `## core/<path>.md` heading.
- `memory-review-reconcile` accepts a correlation ID of at most 128
  characters, as discovery does, so the echoed result stays bounded.
- With bounded recovery sources: every write of a plan and its
  finalization are checked against the whole active ancestry, not only the
  rows the bounded request carried. A plan whose write record cannot be
  saved before its first dispatch sends nothing and reports
  `persistence-failed` (the storage fault that stops later passes), not a
  plan refusal. After a reconciliation the held backlog is assessed again by
  the next maintenance tick, also over a blocked window where no ordinary
  turn can store anything in between.
