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
  Host's own check refused stays for the operator. Pending proposals in the memory
  ledger, filed before, during or after the interruption, do not hold this up:
  OKFy itself says whether the ledger is intact, and only OKFy takes an incomplete
  last row out of it. It needs an OKFy adapter that
  offers the publication contract (`publication-link.ts`).
