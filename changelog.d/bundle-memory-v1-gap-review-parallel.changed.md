`nativeReview.v1GapReview`: an ordinary turn no longer ends a late Review. The Host waits for no idle time
before it starts one, and an ordinary turn inside its window's room neither ends its model round nor
withdraws it: the turn is answered and the round already sent goes on. A pressure episode still ends the
round, and so does an ordinary start whose window is over its room. This is not full parallel work: the
framework still gives a strategy no tick, and holds its further requests by the agent's own route, while the
resident's provider request is in flight. A late Review's writes meet the resident's own only in OKFy: a
write OKFy refuses because the note moved since the pass read it (`E_WRITE_BASE_MOVED`) ends the pass as
`withdrawn (write-conflict)` with no timeline entry and is never sent again; the gap is taken again after the
pause, at most three times by one process, by a pass that reads and decides anew. That holds only for a pass
with no confirmed write. When notes of a plan were confirmed and a later write of it is refused or not sent,
the notes are kept, no entry is recorded and the process does not take the gap again: `failed
(late-write-refused-partial/<OKFy's code>)` or `failed (late-write-withdrawn-partial/<gate's code>)`. Every
other refused late write is labelled `late-write-refused/<OKFy's code>`.
