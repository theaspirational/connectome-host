- **A bundle may have no DNA.** Without `dna/`, or with an empty one, the agent starts: the system text opens with the text over the
  core (`prompts.corePreamble`), and there is no heading of the DNA. Such a manifest has a digest of its own, which the recipe pins
  like any other, so DNA that goes missing, and DNA that the recipe doesn't know, still stop the agent. A file in `dna/` with an
  empty body is refused as before.
