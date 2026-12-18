- **bundle-memory: the second edition of the texts the model reads.** The
  Host's default wording is shorter, speaks to the agent as "you" and uses
  the memory vocabulary (core memory, notes, topic page, timeline record,
  Memory Review, host). A recipe that sets its own `prompts` keeps them.
  - **Memory Review:** a new protocol (no "prefer updating/combining", a
    step 2 that opens the pages a plan may change or a new page may
    duplicate, a "Budget:" line in words), shorter core and plan-scope
    rules, a content format that asks for `verified_at` and, when known,
    `expires` on facts that go stale, shorter guidance headers, the
    timeline record in three parts (Decided, Open, Last) in place of the
    handoff's Done/Open/Last, and a shorter wake hint.
  - **Gap Review:** its lines in the order of the new text, with a
    "For core:" part in its record for rules that may belong in core; the
    source is headed "Gap Review source" and its sections "Later timeline
    records".
  - **Corrections:** every correction opens "Your last reply could not be
    used: ..." and no longer names the refusal code (the Host's log still
    does). The correction after a create past unopened search hits names
    them as pages the new page may duplicate.
  - **What the agent reads:** the memory pack opens with `# DNA` and puts
    the core under `# Core memory` (it no longer names the generation tag);
    one note opens a window with the latest timeline record, whether a page
    or a handoff; the note after messages that did not fit no longer points
    to history search; the automatic wake is marked `[host]`. New keys:
    `dnaPreamble`, `corePreamble`, `latestTimelineNewer`, `skipNote`.
- **bundle-memory: a Review plan may set `verified_at` and `expires`.** The
  Host passes both through as before; set, each must be an ISO 8601 date or
  date and time, or the plan gets one correction
  (`plan-frontmatter-date`) and, repeated, is refused before any write
  (`plan-scope-refused`, detail `frontmatter-date`). A line the page
  already had is kept as it is.
