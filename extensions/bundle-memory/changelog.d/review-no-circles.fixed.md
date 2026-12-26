- Bundle memory: a Memory Review whose lookup asks only for what the pass was already answered, with nothing new since, is told so; the second
  time ends the pass (`lookup-repeated`). An idle pass reads long pages up to `v1IdleReview.maxShowChars` again, or the ordinary amount where
  that has no room. A patch of a page over `maxNoteBytes` or shown cut short is measured against the whole page.
