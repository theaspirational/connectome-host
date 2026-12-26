- Bundle memory: a Memory Review whose lookup asks only for what the pass was already answered, with nothing new since, is told so; the second
  time ends the pass (`lookup-repeated`). An idle pass reads long pages up to `v1IdleReview.maxShowChars` again, or the ordinary amount where
  that has no room. A patch of a page over `maxNoteBytes` or shown cut short is measured against the whole page. Where a page has no
  room beside what a pass has read so far, the next round folds that first, and the page is read when the Review asks again.
