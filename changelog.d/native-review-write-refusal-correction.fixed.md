- **bundle-memory pilot, native Review: an explicit OKFy write refusal is
  named, and corrected once when the store shows no effect.** A live native
  pass reached its plan, and then pinned OKFy refused the note's write with
  `E_UNKNOWN_TYPE`: the plan's frontmatter `type` was `note`, but the bound
  bundle declares only `Memory`.
  - **Format in the protocol.** The native protocol now states the format of
    an update's `content`. It is Markdown with YAML frontmatter carrying
    `type`, `title` and `description`, and `type` is one of the bundle's own
    declared types. The Host reads those types from the `types` of
    `meta/extraction-plan.md`, as a list or a mapping, exactly or not at all.
    No type is hardcoded.
  - **One correction after an explicit, zero-effect refusal.** The
    correction applies only when all of these hold:
    - OKFy refused the plan's first write with `effect: "refused"` and a code
      for a fault in the text itself (`E_UNKNOWN_TYPE`, `E_FRONTMATTER`,
      `E_PROPOSAL_TRUNCATED`, `E_DIRECT_RETYPE`, `E_DIRECT_OWNER_FIELD` or
      `E_DIRECT_INVALID`);
    - nothing was confirmed and the plan's journal is removed;
    - the Host still sees the target at the plan's base, no OKFy receipt for
      the refused operation and no held write.

    The pass then sends the round as its one correction, with fixed text
    naming the code and, for a type, the declared types. The replacement is
    checked again in full, and its writes are new operations with new IDs.
    No correction is given after a refusal that follows a confirmed write, an
    unconfirmed write, a moved base (`E_WRITE_BASE_MOVED`), an uncoded
    refusal, the last round, or a pass that already used its correction.
  - **Named refusal.** A write refusal carries OKFy's code as a fixed detail
    (`okfy-e-unknown-type`). The detail appears in the Host log
    (`native review pass failed: write-refused detail=okfy-e-unknown-type`),
    the Home notice and the v1 gap cause. OKFy's text appears in none of
    them. Under `CONNECTOME_NATIVE_REVIEW_OUTCOME=1`, which is for a
    disposable synthetic Pilot only, one stderr line adds OKFy's text,
    screened and cut to 400 characters.
  - **Closure.** The `native-okfy` gate also runs the pinned OKFy
    undeclared-type case.
- **bundle-memory pilot, v1 automatic start: an ordinary window over the
  ordinary room takes the v1 hold.** This is the case where the window
  passes the ordinary room before the admission runs. The ordinary room is
  the configured context limit less the reply reserve.
  - **Before:** in a live 20k trial (`maxTokens` 16384, room 3616), one large
    input met the strategy's select with no safe reviewed cut, before the
    70% admission ran. The select took the legacy path: `bundle-rollover-blocked`
    and an inference failure (`inference-exhausted`), with no pressure
    episode and no gap.
  - **Now:** under `nativeReview.v1Window` + `v1AutoStart` with a configured
    limit, that select starts the same bounded pressure episode as an
    admission refusal. AF's budget hold keeps the wake, and the stored input
    and history are unchanged.
    - The held notice says it is over the ordinary room
      (`basis: "ordinary-room"`), not the admission cap.
    - When the input held after the last complete exchange is by itself over
      the room, Review still runs through that exchange. The turn then stays
      held with `held-input-exceeds-room`, the held-input and room figures,
      and a plain notice on the ops/Home route. It does not loop.
  - **Startup check:** such a recipe is refused at load when
    `floor(70% x contextBudgetTokens)` is not below
    `contextBudgetTokens - maxTokens`. The error names both figures, for
    example cap 14000 against room 3616.
  - Legacy Bundle Memory and recipes without v1 automatic start are
    unchanged.
- **bundle-memory pilot: the core pack carries each core concept's Markdown
  body, not its OKFy frontmatter.**
  - **What changes.** The "Active Core Memory" section of every ordinary
    request, and the pending core shown to Review, now hold each
    `## core/<path>.md` heading and the body only. The body is split exactly
    where pinned OKFy's `frontmatter.parse` splits it.
  - **Why.** In a live probe the core component was 5484 characters,
    dominated by `evidence.ref`.
  - **What stays the same.**
    - The frontmatter stays in the file. That includes type, title,
      description, identity, `generated` and the `evidence.ref` provenance.
    - The snapshot digest is still over the full bytes, so no generation,
      pending core or receipt changes.
    - An exact-ID `shows` still returns the complete file.
- **bundle-memory pilot, v1 automatic start: finished notice on every
  credited automatic pass.** An automatically started pass whose credit
  commits now posts "Native Memory Review finished … through sequence N".
  Before, only a settled pressure episode did.
- **Service Home: no duplicate "Context processing refused".** The
  framework's generic context-refusal alert is no longer posted for the
  same held turn the typed "Ordinary turn held for Memory Review" warning
  already names. "Same turn" means the same agent, budget and actual. Any
  other context refusal is still posted.
