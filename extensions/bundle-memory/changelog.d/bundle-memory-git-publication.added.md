- Bundle Memory: `gitPublication` (default off) makes Review write only through
  OKFy's publication by Git refs. The attempt and OKFy's intent are in the
  resident's Chronicle store before a ref moves. After an interruption the Host
  settles the attempt through OKFy and lifts the stop that belongs to it by
  itself; contradictory evidence closes the attempt as unclear, with a gap, no
  credit and no replay, also where its commit is visible. Unproven or damaged
  evidence, or a `main` that lost the last published commit (OKFy then refuses
  every write), keeps Review writes stopped, with a notice, while ordinary turns
  continue and the Host looks again from agent-framework's maintenance pass,
  between turns, which never wait for it. A write that OKFy answered and the
  Host's own check refused stays for the operator. The one exception: a
  published plan whose answer was right but which found another live core. The Host
  lifts that hold by itself, with no credit and no replay, once exactly the
  published core is back. Pending proposals in the
  memory ledger, filed before, during or after the interruption, do not hold
  this up: OKFy itself says whether the ledger is intact, and only OKFy takes an
  incomplete last row out of it or completes one that was cut short, also when
  that happened after the publication was settled, or to another OKFy client
  while the Host was up: the Host looks before each Review, ahead of its plan and
  again ahead of the plan's publication, and there waits up to 5 seconds for a
  client that is only busy. OKFy's private clones are in the system's temporary
  directory, one directory with mode 0700 for each user and bundle and not in the
  session store; after a start OKFy removes those that a killed process left. The
  Host makes the directory again before a plan if it was cleaned away meanwhile. A
  Review that was withdrawn during that wait does not send the write. A write that
  still meets such a row stops its plan; if OKFy says so by its code
  (`E_PUBLICATION_LEDGER_UNREADABLE`, which 1cb44a8a does not have yet), the Host
  lifts that stop by itself once it is proven that no write of the plan had any
  effect. An
  interrupted command that was not recorded, and tracked proposal files that are
  missing, are told by notice; none is restored. It needs an OKFy adapter that
  offers the publication contract (`publication-link.ts`).
  With `v1Window` and `v1AutoStart`, a stop for a publication does not end the
  conversation: only when a turn no longer fits, the window moves past the older
  rows as an ordinary unreviewed gap (cause `publication-unsettled`, or the code
  of the stop), with a notice, the rows kept, nothing credited, and the attempt
  still held. If all writes of that plan are later proven published and the rows
  its Review read are unchanged, the timeline (`v1Timeline`) credits exactly that
  stretch once, without a late Review; a partial plan never is, nor one whose
  stretch the moved window kept in part (`v1CarryTurnsPercent`). For that the open
  plan has the digest of the verified rows (`sourceSha256`), which rc.3 does not
  read: settle open plans before going back to it (`pilots/README.md`).
