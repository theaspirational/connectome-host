- **bundle-memory, native Review: a create refused because returned search
  hits were never opened is named and, where the pass can still mend it,
  corrected once.** A native plan that created a concept while some
  canonical search hits of the same pass (`results` or `omitted`) had not
  been opened via `shows` was refused by the read-before-write check with no
  fixed code, so the pass was reported as `pass-failed` (unclassified).
  - **Now:** that refusal is `plan-hits-uninspected` (category
    `plan-refused`) with a fixed detail: `unopened`, `truncated` (a hit read
    only up to `maxShowChars`), `unavailable` (a hit that could not be read
    in full) or `search-incomplete`. A truncated or unreadable hit or an
    incomplete search decides a mixed case. Only `unopened` is corrected,
    and only when the pass has not used its one correction, at least two
    rounds are left (one to open the hits, one to decide) and the read calls
    left cover every unopened hit. The corrective round's fixed text names
    those hit IDs; it reports `correction=plan-hits-uninspected`.
  - **Unchanged:** nothing of the refused plan is written or credited, and a
    later plan is checked again in full: read-before-write, same-pass reads,
    duplicate and scope checks, bases, the round and read caps, priority,
    hold and revalidation. `truncated`, `unavailable`, `search-incomplete`,
    a spent correction or too little left still end the pass. The hit IDs
    appear only in the private Review rounds, never in the Host log line,
    the ops notice or a gap record. The non-native Review lane keeps its
    reason and behaviour.
