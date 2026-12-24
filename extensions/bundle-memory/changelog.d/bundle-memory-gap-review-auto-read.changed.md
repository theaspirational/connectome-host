`nativeReview.v1GapReview`: a late plan that rests on cut text it did not read is shown that text.

- **The Host reads on by itself.** When an update's `evidence` names rows (or the other half of their tool
  exchange) whose cut text the pass has not read to its end, nothing is written, and the next round of the
  same pass carries the omitted parts, with their refs, places and lengths, as stored history. The plan is
  not kept: the Review decides again, and that decision is checked in full. Before, the plan was refused and
  the Review had to ask for the text itself, which took the pass's one correction.
- **Bounded.** At most three such rounds in a pass, each one of its `maxRounds`, with at most 32 parts in a
  round, under the same source allowance and request ceiling as a part the Review asks for. A part that
  cannot be read to its end within them is not begun, or, where the pass can fold, is read on in a further
  round. When nothing can be read on, the plan is answered as before (`evidence-unread`): with the one
  correction if it is still there, else the pass ends unwritten. Text folded away before it was sent counts as unread.
- **With `nativeReview.compaction`, supplied text is evidence only while the request that decides holds it.** What a
  fold removes of a block the Host read on counts as unread again, whatever its summary says. A plan that still
  rests on it is not written: everything the Host supplies for that plan is sent again in one message, within the same rounds,
  source allowance (what was shown stays spent) and ceiling, or the plan is refused. So a part, or parts together,
  that one request cannot hold is no evidence by this way.
- **The same holds for text the Review asked for itself, once the Host has read on.** Cited cut text that stood in the
  request then, whole or in part, or that is asked for later, is evidence only while the request holds it: the Host's own
  round may be what pushes it out. A later plan that names such a row for the first
  time is checked the same way. In a pass where the Host reads nothing on, and for text wholly folded away before it did,
  what the Review asked for keeps its credit after a fold, as before; where a fold removed some of it, the Host does not
  read on the rest and answers with the correction.
- **The Review is told it can read on** what is still unread while rounds are left (name the rows again, or a
  `source` lookup), and to leave it out and add `incomplete` only when it cannot:
  a part over what the pass may still read, or refused for room with no fold to come. With one to come it may fit later.
- **It does not use the one correction**, so it may also follow it.
- **More than 32 rows in one update** is still refused and never shortened by the Host. The correction now says how
  to mend it: name for each conclusion only the rows it directly rests on, and give separate subjects
  separate updates.
