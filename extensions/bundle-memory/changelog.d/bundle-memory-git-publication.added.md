- Bundle Memory: `gitPublication` (default off) makes Review write only through
  OKFy's publication by Git refs. The attempt and OKFy's intent are in the
  resident's Chronicle store before a ref moves. After an interruption the Host
  settles the attempt through OKFy and lifts the stop that belongs to it by
  itself; contradictory evidence closes the attempt as unclear, with a gap, no
  credit and no replay. Unproven or damaged evidence keeps Review writes stopped,
  with a notice, while ordinary turns continue. It needs an OKFy adapter that
  offers the publication contract (`publication-link.ts`).
