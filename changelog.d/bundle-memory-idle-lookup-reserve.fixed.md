- A Bundle Memory idle start (`v1AutoStart` early window fill or approaching
  cache TTL) now holds room under the Review ceiling for the lookups it may
  make. Before, it checked only that the first round fit, while its reserve was
  sized for the ordinary lookup limits, so a pass with the wider
  `nativeReview.v1IdleReview` limits could run out of room mid-pass
  (`round-exceeds-ceiling`) and end with nothing written. The reserve is now
  sized from the limits the pass runs with. When the room cannot hold them,
  rounds and reads are narrowed together toward the ordinary limits, and the
  pass names them in its budget line. When not even the ordinary reserve fits,
  the idle start is skipped with reason `idle-lookup-room` and no alert; the
  context-limit start still reviews the window when it fills. Starts at the
  context limit, on pressure and on request are unchanged.
