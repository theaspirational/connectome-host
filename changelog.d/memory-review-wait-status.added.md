- While a turn waits for a Memory Review that is running, the Host's terminal (attached or not) and its log say
  "Memory Review is running. Your message is queued; no need to send it again.", once for a wait, and then that the
  message is being answered or why it can't be. `/status` and the Web UI's health panel say `waiting for Memory Review`.
  A turn held for any other reason reads as before, and nothing of this is sent to a channel.
