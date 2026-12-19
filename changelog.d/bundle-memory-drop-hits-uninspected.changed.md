- **bundle-memory: a Memory Review create no longer depends on which search
  hits were opened.** The Host refused a create of a new page until every hit
  the pass's searches returned in `results` had been read in full with
  `shows`, and also when one of those reads came back truncated or
  unreadable, or a search came back incomplete. The protocol already asks the
  agent to open every page a new page might duplicate; that is now the
  agent's judgement, not a Host check.
  - **Now:** a `notes/` or `core/` create is written whatever hits were
    opened, in every Review lane. The refusal code `plan-hits-uninspected`,
    its details (`unopened`, `truncated`, `unavailable`,
    `search-incomplete`), its one correction and the late codes
    `late-plan-hits-*` are gone. The note on a truncated read no longer says
    that a create after a truncated hit is refused.
  - **Recipes:** `prompts.corrections.hitsUninspected` and
    `prompts.corrections.hitsReadsLeft` are no longer sent. A recipe that
    still sets them loads as before; their texts are ignored, and
    `scripts/bundle-memory-prompts.ts` no longer lists them.
  - **Unchanged:** every other create check: a create of a concept that
    exists (a hit of the pass, a page `shows` found, or a core file on disk),
    a create base other than `absent`, a core create whose absence was not
    read, duplicate paths and bodies, the page size limit, page structure,
    the rules for timeline pages, and the create-only write
    (`expect_sha256: absent`).
