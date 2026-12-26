- **bundle-memory:** with `gitPublication`, `/session new` begins with a clean bundle of its own beside the recipe's
  (`<bundle>-<session id>`), made from the start set in the Git history of the bundle in use, with the `dna/`, protocols and
  configuration of now and a new `bundle_uid`. The old conversation and bundle stay as they are, and `/session switch` goes
  back to both. The recipe pins one `dna/` for all of them: a switch to a bundle whose `dna/` is another one is refused, with
  what to do, and the running session goes on. The new bundle has no Git remote: it never reaches the backup of the old one. A Host with no conversation
  now also refuses to begin one where a bundle of an earlier session was published to.
