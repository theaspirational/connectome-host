- **bundle-memory:** Under `gitPublication` a change of `core/` that somebody else committed on top of the confirmed
  version (a person, another Host) becomes the next memory generation by itself and is in use from the next window on,
  with the notice `bundle-core-commit-adopted`; before, Reviews stopped until the recipe named it in `ownerAdoption`,
  which still goes first where it is set. A draft that is not committed is not taken, nor is a rewritten history.
