- **bundle-memory:** a first start that was killed between registering the
  memory state and writing it no longer makes every later start fail with
  "Missing stored memory state": the next start begins as a first one. A state
  whose timeline has entries, or whose bundle was already published to, is still
  taken for a lost one and refused. Whether a state is registered is now told by
  Chronicle's error code, not by the words of its error.
