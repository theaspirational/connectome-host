- **bundle-memory:** Every Memory Review now leaves one line in the Host log that says which Review it was, its trigger
  and how it ended: `Idle Review · trigger=cache-ttl ended: reviewed through sequence 412.`, `... ended: nothing
  credited (<code>); what follows sequence 398 waits for a later Review.`, or `... ended: sequences 399–412 are a gap:
  not reviewed in full, kept in history.` It takes the place of the lines `v1 pressure gap recorded` and `v1 late Review of`;
  a Gap Review that could not read its whole stretch is told as a gap that stays open. The names and triggers come
  from one place (`reviewLabel` in `write-origin.ts`).
  - The start and end notices say `Pressure Review · trigger=context-full` in place of `approaching context limit`.
  - The notice of a failed pass names the trigger (`data.trigger`).
