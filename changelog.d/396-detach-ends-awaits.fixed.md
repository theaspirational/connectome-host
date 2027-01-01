- **Fleet:** quitting with `d` (detach) while a child is still starting no
  longer leaves the host's process up long after. A `fleet--await` still
  waiting ends at once, saying that the host is shutting down and leaves its
  running children for the next host; on a starting child it used to hold the
  process until its timeout, 5 minutes by default. A launch that connects to
  its child only after the detach closes that connection, which used to hold
  the process for as long as the child kept it open. A launch whose child
  isn't ready yet can still hold it until the launch's own timeout (#396).
