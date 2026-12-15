- **bundle-memory pilot:** optional `reviewInstructions` string (Read-Before-Write
  only) gives Memory Review per-recipe guidance on what to retain and when to
  update versus return `no_change`. It is inserted verbatim after the Host's
  Review protocol and cannot change that protocol, its limits or the Host's
  write rules. Omitted, Review requests are unchanged; set without
  `readBeforeWrite.enabled: true`, or blank, non-string, over 2000 UTF-16 code
  units, with an ASCII control character other than newline or tab, or with a
  `${NAME}` / `${NAME:-default}` environment reference (refused before recipe
  substitution), the recipe is refused at load.
