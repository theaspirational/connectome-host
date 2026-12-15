- **bundle-memory, v1 window: the resident can read its timeline
  (`nativeReview.v1TimelineTool`).** Opt-in, with `v1Timeline`. The
  bundle-memory module offers one read-only tool, `timeline` (`from`,
  `to`, optional `query` and `cursor`): the entries that describe a
  period, oldest first, each with its stable name (`[h12]`), its stretch,
  the Review's summary, the notes written and the handoff. The period
  selects by the time of the conversation an entry describes. A text
  filter leaves out only entries that have handoff text of their own:
  stretches without text, unreviewed gaps and markers of missing entries
  are always listed. A result holds at most 20 entries and 12 000
  characters in all; no entry is cut, and one too long for a page is
  named without its text. The cursor is bound to the period and the text.
  The tool takes nothing that names a store, a session or an agent, and
  reads only the timeline of the strategy that serves the agent. It is
  one more tool in every request: turn it on at a window boundary.
