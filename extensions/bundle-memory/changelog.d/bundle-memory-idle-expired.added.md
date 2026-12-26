- **bundle-memory:** With `nativeReview.v1IdleReview.fold`, the idle task list also names topic pages whose `expires`
  date has passed: at most 5, the longest past first (prompt key `idleFoldTasksExpired`). Each pass reads at most 200
  page heads for it and goes round a longer bundle with a cursor of its own (`expires` beside `timeline` and `sizes`
  in the stored idle scan cursor). A date holds through its whole day in UTC. A page without `expires`, or with one
  that is not a date, is not listed.
