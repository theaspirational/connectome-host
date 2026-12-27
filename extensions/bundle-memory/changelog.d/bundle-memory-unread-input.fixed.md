- **bundle-memory:** A message that came while the agent wrote a long answer is no longer moved out of the window unread. Where
  that answer took the conversation past its limit, the Pressure Review and the next window took everything through the answer
  as read, and the turn started for the message did not hold it. The window now moves only past what a request that was answered
  carried, by the Agent Framework's own account, and keeps such a message with the answer after it. Only where the two fit no
  window does it move past them, after a Review that reads them. New stored field: `v1Pressure.wakeRows`, the IDs of the messages
  the held turn is to read.
