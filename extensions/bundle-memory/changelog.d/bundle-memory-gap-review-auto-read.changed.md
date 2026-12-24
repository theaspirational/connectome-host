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
- **It does not use the one correction**, so it may also follow it.
- **More than 32 rows in one update** is still refused and never shortened by the Host. The correction now says how
  to mend it: name for each conclusion only the rows it directly rests on, and give separate subjects
  separate updates.
