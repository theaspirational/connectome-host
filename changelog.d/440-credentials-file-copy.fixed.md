- A refreshed or pasted Anthropic credential no longer silently drops the
  other keys of an `ANTHROPIC_OAUTH_CREDENTIALS_FILE` that stopped being
  valid JSON while the host ran, for instance through a hand edit (#440).
  Before replacing it, the host copies the file as it is to `<file>.unparsed`
  beside it, readable by its owner alone, and a new `credential-file-copied`
  ops alert names the copy. An earlier copy is never overwritten.
