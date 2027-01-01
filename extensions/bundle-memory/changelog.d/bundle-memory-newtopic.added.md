- **bundle-memory:** `/newtopic` works. It starts an ordinary Memory Review at once (trigger `manual`), and the next window
  opens with its Timeline record and without the last turns of `nativeReview.v1CarryTurnsPercent`; the Host asks for no wake
  after it. Until now the command refused, as only context-manager's own strategy could reset its window.
- **bundle-memory:** `/newtopic <text>`: the Review is told the text (new texts `prompts.newTopic`, `prompts.newTopicRecord` and
  `prompts.newTopicWords`), and the text is the first row of the new window. A Review that fails cuts nothing: the window
  goes on whole, with the text in it. One that runs already is waited for, and where nothing new was said since the last
  one, no Review is made and the kept turns are let go.
- **bundle-memory:** The end of a topic outlives a stop between the writes of its Review and their credit (new optional state
  field `v1NewTopic`: the last row of that topic).
- **bundle-memory-autobiographical:** `/newtopic` runs the Review first, and then context-manager resets the agent's head window
  with its own note, also where the Review failed: its messages wait for a later one.
