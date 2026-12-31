- **Operators:** `fleet--relay` passes on the reply a child finished before its
  parent connected, such as one from a turn it ran as it started, where the
  child's subscription includes `inference:speech`. It answered that the child
  hadn't finished a reply. A headless host now sends its first client the
  latest `inference:speech` from before it connected, marked `replay: true`,
  with the boot events it replays, unless the end of that reply was cut from
  them or the host lost events before its socket code started. Restart a fleet
  parent on this version before it launches children on it: where a child's
  subscription leaves `inference:speech` out, an older parent can keep passing
  on the child's boot reply as its latest (#558).
