- A running host's request log no longer grows in one file without end: once its
  `llm-calls.<iso>.jsonl` reaches 64 MiB, the host goes on in a new file, named
  the same way by the time it was begun (#640). Before, one file lasted the whole
  run, and could fill the disk while cleanup by age never touched it. Nothing is
  deleted by this. Tools that follow one file of a run have to move on to the
  newest. `/bug` and `scripts/connectome-doctor` read across a run's files. On
  the `anthropic` provider, the full request that a repeated failure's
  `copySha256` names can be in an earlier file of the same run.
