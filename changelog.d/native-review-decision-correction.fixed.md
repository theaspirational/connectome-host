- **bundle-memory pilot, native Review: a refused Review reply is named,
  tolerated where it is safe, and corrected once.** A live v1 pressure
  episode recorded `invalid-decision` twice with no way to tell why.
  - **Named stages.** Every native pass failure carries a fixed lowercase
    detail beside its code: the decision refusal (`no-json-object`,
    `multiple-decisions`, `action-missing`, `conflicting-fields`,
    `path-refused`, `too-many-updates`, `mode-unsupported`,
    `content-invalid`, `base-invalid`, `field-invalid`, `lookup-empty`,
    ...), the reader's stage (`stop-<reason>`, `block-<type>`,
    `provider-refusal`, `provider-<class>[-http-<status>]`, ...) and the
    round. The Host log always names them
    (`native review pass failed: invalid-decision detail=no-json-object
    round=2 correction=...`), the v1 gap cause keeps them
    (`invalid-decision-no-json-object`), and the Home pass-failed and gap
    notices show the code. Never reply text, input values or provider text.
  - **Tolerated replies (native lane only).** One JSON object inside prose,
    or in a Markdown fence with prose after it, is the decision. Keys the
    protocol does not define are ignored at the top level and in query and
    update entries. A field of another action (`queries`/`shows` on a
    no_change or plan, `updates` on a lookup) still refuses the reply, and
    every required field, type, size, path, mode, scope, base and
    write-authority check is unchanged. Two differing decision objects, a
    repeated key, or a valid object beside an unparseable draft refuse the
    reply (`multiple-decisions`): the Host never picks one. The legacy
    Read-Before-Write lane keeps its strict parser.
  - **Unusable round.** A reply with no text (none, or only its own
    reasoning) fails as `reply-empty` (`thinking-only` / `no-text`), with no
    correction.
  - **One corrective round.** After a reply that is not a decision, a
    refused native tool call (nothing dispatched; the refusal joins the
    Host's own last private message), a plan outside scope or a base that
    does not match this pass's own reads, the pass sends one more private
    round with a fixed refusal code and text asking for just the JSON
    object, inside the existing round budget (never at the last round) and
    every existing per-round check (ceiling, DNA, priority, hold). One per
    pass; nothing of the refused reply is executed, written or credited,
    and a cancelled tool round does not withhold a later proof.
  - **Opt-in round diagnostic.** Under `CONNECTOME_NATIVE_REVIEW_OUTCOME=1`
    (disposable synthetic Pilot only), each private round writes one local
    stderr line: round, outcome, stop reason, block types, tool call count
    and at most the first 800 characters of the reply's plain text,
    screened for secrets and JSON-escaped. Never thinking, signatures, tool
    input, headers or provider error payloads; never a notice, Home post,
    trace or call log.
  - **Service Home.** The v1 `ordinary-admission-held` alert is a plain
    warning, "Ordinary turn held for Memory Review", with the request
    estimate, the admission cap and the configured limit, closed by the
    budget kind's clear, instead of "Unrecognized warning".
  - Checked offline with AF tree `85122764` only; not qualified for a live
    resident.
