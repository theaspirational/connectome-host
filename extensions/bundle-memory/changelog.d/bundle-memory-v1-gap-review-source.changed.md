`nativeReview.v1GapReview`: what a late Review is given to read, and what it may write on it.

- **The source keeps what was said.** A tool call's input has the room of a message text (12 000 characters
  in the stretch, 6 000 beside it; it was 800 and 200), under one rule for every tool: an agent that answers
  through a tool has its replies there. The context on each side of the stretch is up to 16 000 characters
  (was 4 000), and the handoffs of later Reviews are shown whole (2 400 characters; was 600). A stretch
  that does not fit is shortened in stages: results first (2 000 to 500), then message texts and call
  inputs (to 4 000), and last the form used before (inputs at 300), so a stretch that fitted still fits.
- **A cut can be read on.** Every cut text, input and result carries a `ref` of its omitted part, and a late
  lookup takes `"source": [refs]` beside `queries` and `shows`. The Host serves only the omitted part of a
  block that source shows cut (no other stored row, no block left out, no part already shown), at most
  eight refs in a lookup and, in one pass, no more than 200 000 characters and no more than the source left
  free under its own bound of 400 000.
- **No note is written on what was not read.** A late update may name the rows of the stretch it rests on
  (`"evidence": [sequence numbers]`). Before any write the Host refuses a plan when a named row, or the
  other half of its tool exchange, has a cut whose omitted part the pass has not read to its end
  (`evidence-unread`), when it names a row outside the stretch (`evidence-outside`), and, while any cut of
  the stretch stands unread, when an update names no rows (`evidence-required`). Each is answered with the
  pass's one correction, and fails the pass after it. The Host checks the rows the Review named; it does
  not prove that the Review named every row it used.
- **A gap is left open by the Host's own count.** A late Review that did not read to its end a cut message
  text or call input of the stretch is recorded as `NOT CLOSED`, whatever it said. Cut results it did not
  read are counted in the entry (`late.unread`, with `late.sourcePages`) and do not by themselves leave the
  gap open.
- **A late pass has instructions of its own.** It is no longer given the recipe's instructions for an
  ordinary Review, nor a second copy of a pending core that equals the active one; its first line says that
  it reads as the Memory Review and that the memory pack is the agent's, given for reference.
- **A refused field is named.** The correction for a field of the wrong size or type says which field, with
  its index, and the size against the limit (`candidates[1]: 302 > 300`), never its content.
