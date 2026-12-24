- **bundle-memory:** The three idle starts of Memory Review are now told under one name, each with its trigger:
  `Idle Review · trigger=early`, `Idle Review · trigger=cache-ttl` and `Idle Review · trigger=quiet`, in the start
  and finish notices (service home and Web UI). They share one set of guidance and limits (`v1IdleReview`); the
  trigger says why the pass began. Only the text changed: the stored reasons (`idle-window-fill`, `idle-cache-ttl`,
  `idle-quiet`), the write triggers, the timeline tag `review-idle`, the recipe options, and when and in which order
  a pass starts are as before. The context start, Gap Reviews and explicit requests are not Idle Reviews.
- **bundle-memory:** `getV1IdleReviewStatus()` on the strategy gives an operator the estimated window of the
  cache-ttl start: `[cacheTtlMs - cacheTtlMarginMs, cacheTtlMs)` after the last confirmed ordinary request
  began (5 minutes with a margin of 30 seconds: `[4m30s, 5m)`), where the start stands, and one line of text. It is the
  Host's scheduling estimate from the recipe, not a measurement: the actual provider TTL is always given as `unknown`,
  and so is every value that is not configured or not known yet, including an invalid anchor. The Host reads it
  in process for the operator's `/status` reply only; it is not broadcast or stored.
