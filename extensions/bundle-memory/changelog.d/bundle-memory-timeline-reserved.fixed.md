- **bundle-memory:** the concept type `timeline` and every page under `notes/timeline/` are the Host's alone. Before, a
  Review could create or update a page there, or give a page anywhere else that type, and an ordinary search then left
  that page out as if it were a timeline record.
  - A plan of any Review (ordinary, Idle or Gap) with a create or update that names a path in that folder, or whose
    frontmatter has that type, is refused whole before any write. The type is read from the YAML frontmatter only; text
    in the body never counts. Moves into the folder stay refused as before.
  - The pass gets its one correction (`plan-timeline-reserved`, `prompts.corrections.why.plan-timeline-reserved`) while a
    round is left. Refused again, an ordinary or Idle pass fails as `plan-scope-refused` / `timeline-reserved` and a Gap
    Review as `late-plan-timeline-reserved`. Nothing is retried after a write was sent.
  - The Host no longer lists `timeline` among the types a Review may use (`contentFormatTypes` and the `E_UNKNOWN_TYPE`
    correction). The bundle must still declare it for `v1TimelineFiles`.
  - **Pages that already have the type by mistake:** the Host changes none of them. A Review can no longer update such a
    page, and its type cannot be changed in place. Idle Review, where the store can delete, is told how to replace it:
    create a page of another type at a new path, and delete the old one in the same plan with `replacedBy`; the links to
    it are checked and rewritten.
  - The Host's own timeline pages, folding, and reading or searching timeline records work as before.
