- **bundle-memory:** The idle task list no longer names one page both as too large and as past its `expires` date. A split
  keeps the page's dates, so a pass that did the second task had its plan refused; and where the memory store cannot split,
  the page alone started a step 2 that could change nothing.
