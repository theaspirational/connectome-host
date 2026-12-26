- `nativeReview.carryReasoning` (default false): the model's own reasoning goes on from round to round of one Review. The
  reasoning blocks of each reply go back beside its text, as the provider gave them (Anthropic: signed or redacted
  thinking; OpenAI Responses: encrypted reasoning items), in every kind of Review and in the Timeline record written later.
  Without the option every request is as before.
  - It is counted against the Review ceiling, and leaves the Review where a fold is due, where the request or an answer of
    the Host has no room beside it, and where the provider refuses the request that holds it (sent once more without it).
  - A block the provider reports as not used does not put the Review's plan in doubt.
  - It is kept in memory for the Review only: no note, record, notice or log line of a Review holds any of it.
- The line of a Review's end in the Host log says what the Review took:
  `[rounds=4 input=183200 cached=171900 cache-written=2100 output=5400 corrections=1 folds=0 seconds=96]`, and with
  `carryReasoning` in how many of the rounds the request held earlier reasoning (`reasoning-rounds=3`). Numbers only.
