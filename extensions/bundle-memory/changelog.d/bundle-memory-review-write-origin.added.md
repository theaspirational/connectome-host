Memory Review writes now say why their Review started. The Host fixes the trigger at the start of the pass
from its own facts (`early`, `cache-ttl`, `context-full`, `gap` with the timeline entry's number, `manual`,
`proactive`, or `unknown` when it cannot name one; never the model's words), keeps it once in the plan's
write journal (`origin`, with the bounds of the source in Chronicle when the Host has them), and sends it to
OKFy as the `note` of each write: one fixed line such as `review=cache-ttl seq=1451-1610` or
`review=gap#3 seq=980-1199`, which OKFy puts in the bundle's `log.md`. The bounds name the source, not how
much of it was read. The commit subject is OKFy's and is unchanged. A journal written before this field
existed is read as it is, with no origin put in its place. A Host older than this one does not read a
journal that has the field: reconcile a held write on this version before going back.
