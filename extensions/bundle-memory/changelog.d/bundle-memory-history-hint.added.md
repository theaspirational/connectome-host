- **bundle-memory:** Where the agent has `history--search` (`modules.history` is on, and `agent.allowedTools`, if it is
  a list, names the search), the note before the latest timeline record and the note after messages that did not fit
  now say that older messages can be found with it. The sentence is the new prompt key `historySearch`; both notes
  place it with `{history}`, so an override that leaves the placeholder out leaves the sentence out. Without the
  module both notes are as before.
