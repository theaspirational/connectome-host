- Bundle memory: a Memory Review whose lookup asks only for what the pass was already answered, with nothing new since, is told so; the second
  time ends the pass (`lookup-repeated`). An idle pass reads as much of a page as any other. A patch of a page over `maxNoteBytes` or shown cut short is measured against the whole page. Where a page has no
  room beside what a pass has read so far, the next round folds that first, and the page is read when the Review asks again.
