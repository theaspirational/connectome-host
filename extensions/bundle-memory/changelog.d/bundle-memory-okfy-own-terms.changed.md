- **bundle-memory:** The Host talks to an OKFy that knows nothing of it. A Review write goes with OKFy's `label` and `span`
  in place of `write_origin`, so the list of reasons for a Review is the Host's alone; a plan names the folder it watches
  (`core/`); and OKFy asks the Host by methods of its own (`okfy/publication-ready`, `okfy/publication-record`), with no
  `host/command` and no authority over the Host's commands. The commit subjects are what they were. The rows a Review read
  stand in the trailer `Okfy-Span`, and in `Okfy-Review-Seq` in commits from before; the Host reads both. A publication
  that an older Host left open is recovered as before.
- **bundle-memory (operators):** Needs the OKFy and the agent-framework it is released with: under `gitPublication` an OKFy
  without `label`, `span` and `watch` gets no Review write, and the Host says so. Without that option it gets the write with no
  reason and no rows in its commit. A Host from before this one, started again on the same
  memory, sees no rows in the new commits: it then tries no open gap a second time after a longer wait, and may write again
  what a new Review already wrote of a gap.
