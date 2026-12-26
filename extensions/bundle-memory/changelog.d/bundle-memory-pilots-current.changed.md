- **bundle-memory: the pilot samples are for a current OKFy.** The commit is named once, as `okfySourcePin` in `pilots/okfy-memory-profile.sample.json`;
  the provisioning, the check script and the quickstart read it there. The old pin had no `okfy_history`, which the sample recipe enables. Removed, because nothing here can
  run them: the detached Kitchen pilot, the two Haiku recipes for it and the parts of the pilot README on captures and scratch files of the old branch's Host.
