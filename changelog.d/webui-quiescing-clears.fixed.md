- Web UI: the header's "quiescing" turns to "quiesced" once the host has
  drained, also when that takes longer than the quiesce waits (two minutes by
  default). A page granted only `health` used to keep showing "quiescing".
