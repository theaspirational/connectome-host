- A running host's request log no longer grows in one file without end: once its
  `llm-calls.<iso>.jsonl` reaches 64 MiB, the host goes on in a new file, named
  the same way by the time it was begun (#640). Before, one file lasted the whole
  run, and could fill the disk while cleanup by age never touched it. Nothing is
  deleted by this. Tools that follow one file of a run have to move on to the
  newest. `/bug`, the web UI's call ledger and `scripts/connectome-doctor` read
  across a run's files. A run of failures on the `anthropic` provider has its full
  request copied into the new file too, within the same daily budget; where it
  doesn't fit, the row names the file with the earlier copy as
  `rawRequestOmitted.copyFile`.
