- **Recipe authors:** two bundle-memory options now have an effective default when an enabled `nativeReview` omits them.
  - `nativeReview.maxNoteBytes` is 8192 (before: no limit below the Host's 262144). An ordinary or idle Review that
    writes a longer `notes/` or `core/` page gets the `plan-note-too-large` correction round. Late (gap) Reviews and the
    pilot itinerary are still not limited.
  - `nativeReview.v1IdleReview.fold` is `true` where the recipe already has `v1IdleReview` and `v1TimelineFiles: true`
    (before: `false`). Nothing else turns it on, and neither `v1IdleReview` nor `v1TimelineFiles` is turned on by it.
  - **To keep the earlier behaviour:** write `maxNoteBytes: 262144` and `v1IdleReview.fold: false`.
  - **Unchanged:** values a recipe sets, every refusal of an invalid one (`fold: true` without `v1TimelineFiles: true`
    included), and a disabled or absent `nativeReview`. No stored page is cut or rewritten because of the limit: a page
    already over it stays as it is, and an update that makes it smaller is accepted.
