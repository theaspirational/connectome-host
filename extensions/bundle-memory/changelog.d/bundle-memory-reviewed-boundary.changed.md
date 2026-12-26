- **bundle-memory:** Under `gitPublication` with `v1TimelineFiles` the reviewed boundary is taken from the commit of the
  Review. A Review whose commit is in `main` is credited from its timeline page, with its record, also after a crash
  between the commit and the credit, in a fork, or with a data directory restored from before it; before, it was made
  again, or its stretch was credited only where the window had moved past it. A Review that `main` lost (an older copy
  of the bundle, a rewritten history) is a gap again and is reviewed anew, with the notice `bundle-memory-reviews-lost`,
  and the core of that `main` is taken. The digest of the reviewed rows in the write journal is gone; journals that
  have it are read as before. Such a plan without a timeline page is no longer credited later. A timeline page
  that somebody took out while later ones are there counts as no lost Review, and neither does a page that is missing only
  while an old commit is checked out.
