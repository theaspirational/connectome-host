- **bundle-memory:** `/newtopic` works. It starts an ordinary Memory Review at once (trigger `manual`) of everything through
  the last message before the command, and the next window opens with its Timeline record and without the last turns of
  `nativeReview.v1CarryTurnsPercent`; the Host asks for no wake after it. Until now the command refused, as only
  context-manager's own strategy could reset its window.
- **bundle-memory:** `/newtopic <text>`: the text is stored at once as the first row of the new topic and opens the new window;
  the Review is told it too (new texts `prompts.newTopic`, `prompts.newTopicRecord` and `prompts.newTopicWords`). What is
  written while the Review runs or before it starts stays in the new window. A Review that fails cuts nothing: the window goes
  on whole, and the command given again ends the same topic, with the same text. A Review that runs already is waited for,
  and where nothing new was said since the last one, no Review is made and the kept turns are let go.
- **bundle-memory:** The end of a topic outlives a stop between the writes of its Review and their credit (new optional state
  field `v1NewTopic`: the last row of that topic).
- **bundle-memory-autobiographical:** `/newtopic` has context-manager reset the agent's head window as before and then runs the
  Review of the old topic. One that fails leaves the reset as it is: its messages wait for a later Review.
