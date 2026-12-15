- **bundle-memory pilot, native Review:** opt-in `nativeReview.v1AutoStart`
  (boolean, default off; requires `v1Window`) lets a whole-window v1 pass
  start by itself when the context limit approaches. Without it nothing
  changes. Qualified offline only, against a local companion build: not yet
  for a live resident.
  - **Approaching context limit.** The pass is due when the assembled
    ordinary request (system, tools and messages, as estimated) reaches the
    agreed split: 70% of the configured ordinary context limit, leaving 30%
    for Review. The split is fixed, not a setting. No planning margin
    (`startHeadroomTokens`), suffix or output reserve is added to the
    request, and a Review-only ceiling, tighter or larger, does not move the
    threshold. Whether the pass fits the Review ceiling is still checked
    separately, as before. Under `v1AutoStart` the legacy reserve-only and
    idle-only starts do not apply to these windows.
  - **Measured on the provider reading.** Once this window has an ordinary
    provider reading (see the v1 pressure episode entry), the start and the
    ordinary admission compare that reading plus later rows, not the
    assembled estimate. With an agent framework that asks a strategy to
    admit an assembled request, an ordinary start over floor(70%) is
    refused before transport and a bounded pressure episode follows.
  - **Idle + approaching cache TTL is withheld.** The host cannot tie a
    provider cache entry to this request lineage or tell when its TTL began:
    a positive aggregate cache usage count shows that something was cached,
    not which prefix or since when. So this start never begins. The
    assessment reports `idleStart: 'cache-expiry-unknown'`, as does
    `getV1IdleStartFact()`. There are no cache TTL settings.
  - **Readiness.** A new backlog, or one whose decline retry delay has
    passed, asks for an assessment before its size is known. Readiness then
    says "Native Memory Review assessment due". That is not a pass due: the
    assessment may measure the request below the threshold and send nothing.
  - **Announcement.** A pass that actually began on the context-limit reason
    is announced once. The ops notice is `bundle-native-review-started` with
    `data.reason: 'context-limit'`. The service home posts it to the
    incidents topic with fixed text: "approaching context limit". It is not
    an incident and has no clear. The home also classifies the second fixed
    reason, `idle-cache-ttl`, which nothing emits for now. Manual passes,
    bounded recovery passes and assessments that start nothing are not
    announced. Delivery is best effort and not awaited: a failure neither
    stops nor changes the pass or its result.
  - **Fixes from the last review.** A v1 opening that fails before the
    opener is called (span or tail read) no longer arms the yield to a
    parked wake. The assessment-only `assessNativeReview` comment now says
    that only a held v1 result's sends are fenced.
