- **Extensions:** `registerBranchMemory` lets an extension whose agent's memory lies outside the session store move it
  along when a command takes the conversation to another branch. `/branchto`, `/restore`, `/checkout` and the Web UI's
  rollback ask it first, move nothing where it refuses, and end their answer with what became of the memory (the Web UI:
  `memory` in `surgery-result`). Without such an extension nothing changes.
