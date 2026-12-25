- **bundle-memory:** With `nativeReview.v1IdleReview.fold`, a Gap Review now says in the field `"idle_work"` (true or
  false) whether its timeline record stays open for Idle Review (new prompt key `gap.idleWork`; an override must keep
  `"idle_work"`). The Host no longer searches the record for `Decided:`, `Open:`, `Last:` or `For core:`: it looks only
  at `idle_work`, `incomplete` and whether the pass changed memory. A Gap record without the field stays open. The part
  names remain captions for the reader. Other Reviews are unchanged: a `no_change` without `idle_work` is folded at once.
