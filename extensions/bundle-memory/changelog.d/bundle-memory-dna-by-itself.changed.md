- Bundle Memory with `gitPublication`: a committed change of `dna/` no longer stops the agent. It is in the next window by
  itself, as one of `core/` is, and the window that is open keeps the DNA it began with, over a restart too. One notice says
  which commit it was, by whom, and which files. An edit that is not committed is not read, and a file that can't be used leaves
  the last good DNA in place; both are told. A `dnaSha256` or `ownerAdoption.dna` in such a recipe is ignored. Without
  `gitPublication` the pin and `ownerAdoption.dna` are as they were.
  An older Host pins the DNA in its recipe. On the way back to one (`update back`), its recipe gets the digest of the DNA as it is now, so that it starts; where the DNA isn't committed or can't be used, nothing goes back and the reason says what to do first.
