- Web UI: the header's "quiescing" turns to "quiesced" once the last turn ends,
  also when that takes longer than the quiesce waits (two minutes by default).
  A page granted only `health` used to keep showing "quiescing".
