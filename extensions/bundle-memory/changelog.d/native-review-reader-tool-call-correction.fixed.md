- **bundle-memory, native Review on Anthropic Messages: a native tool call
  the private reader refuses gets the pass's one correction.** In a live
  pass, round 2 (after the private lookups) began a client `tool_use` block.
  The Host's private Messages reader refused it at its block start, as
  before, and the pass ended `round-failed
  detail=reader-client-tool-call`.
  - **Now:** that refusal is answered like a tool call membrane cancelled.
    When the pass has not used its one correction and a round is left, the
    next round carries the fixed `Host refusal (tool-call-refused)` text,
    joined to the Host's own last message. Nothing of the refused reply
    goes with it. A valid answer in that round is checked and credited as
    usual, and the pass reports `correction=tool-call-refused`.
  - **Unchanged:** the tool call never runs and is never sent again. The
    reader still fails that stream closed and drops the block's name, id and
    input; none of them is logged. Before anything is sent, the corrective
    round runs every round's own checks: stop, hold, ordinary priority,
    fence, DNA and ceiling. A second refusal, a refusal in the last round,
    and any other reader, provider, deadline or cancellation failure still
    end the pass, which is reported as before
    (`round-failed detail=reader-client-tool-call` with its round and cause).
    Nothing is credited without a later valid round.
