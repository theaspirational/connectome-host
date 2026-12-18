- **bundle-memory:** With `nativeReview.v1IdleReview.fold`, a Review that changes nothing (a `no_change`, or a late
  plan whose writes all fell away) writes its own timeline page already `folded: true`, so the idle task list is no
  longer filled with records of passes that had nothing to fold (an idle start after every pause writes one). The
  exception is a Gap Review whose record Idle must still weigh: one that is `incomplete: true`, or whose handoff has
  a `For core:` part that names something (the text after the label up to the next `Decided:`, `Open:` or `Last:`,
  not empty and not a word such as "none"); its page stays `folded: false`. A pass that writes anything keeps
  `folded: false` on its own page, and without `fold` every page is written as before.
