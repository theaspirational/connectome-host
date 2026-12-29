Memory Review commits can now say in their subject which Review made them. When the connected OKFy lists
the fields `label` and `span` on `okfy_write` (the Host asks its `tools/list` once per client, before a plan's journal
is saved), each write of a Review also carries the reason it was started and the rows it read. OKFy puts the first in the
subject (`memory(cache-ttl): write: <id>`, `memory(gap #3): write: <id>`) and the second in the trailer `Okfy-Span`. The plan's
journal records that form (`originStructured`), so the request of an operation is still given by the journal
alone. With an OKFy that does not list the fields nothing changes: the `note` alone, and OKFy's subject as it
was. `actor` is unchanged. A Host older than this one does not read a journal that has the new field:
reconcile a held write on this version before going back.
