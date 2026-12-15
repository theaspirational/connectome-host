- **bundle-memory, v1 window: a silent reply no longer makes its whole window an
  unreviewed gap.** A reply with no text is stored as one empty text block.
  AF's request sanitizer leaves blank text blocks out of every request and
  sends no message left without blocks, so the Review proof
  (`proveOfferedBoundary`) found no request message for that row and stopped
  with `assembly-loss`. A retry met the same row, and after the episode's
  attempts the window was moved past as a gap without Review.

  That case is now accounted for, after the provenance and version links
  hold for the row: every block of the compiled message is a well-formed
  text block (`type: 'text'`, a string `text`) whose text is blank. The row
  has nothing a request carries. It is passed and counted in the new figure
  `noContentCount`, never as carried content. One block of another kind, one
  malformed text block, or one text the sanitizer keeps, and the row is lost
  as before.

  Not changed: a reply of signed reasoning beside a blank text. AF sends the
  stamped reasoning block as a copy without its pricing stamp, the proof
  matches by object identity, and the stop stays `assembly-loss`, now
  labelled `stamped-only`.

  An `assembly-loss` stop now carries a fixed label of what the compile shows
  of the message, without content: `no-blocks`, `shared-blocks`,
  `stamped-only` or `no-block-in-request`. The `credit-unproven` notice shows
  it beside the row's sequence, for example
  `first unproven: assembly-loss (stamped-only) at sequence 25050`. A label
  states a fact about the message's blocks; it names no cause.
