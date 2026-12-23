- If selecting a session fails after the agent stops, the Host now restores
  the terminal and shows the error before exiting nonzero. Headless clients
  receive the failed command's reply before shutdown. They can still request
  shutdown as soon as the Host sends `ready`.
- `/bug` recognizes the `[session]` log tag for automatic naming failures.
