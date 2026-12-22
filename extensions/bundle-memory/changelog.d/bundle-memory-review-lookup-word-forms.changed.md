- **bundle-memory:** Step 2 of the Memory Review protocol, the notes lookup, now says that a search may not
  match every form of a word and asks the Review to try other forms. Review still searches with OKFy, whose
  matching is not that of the ordinary turn's `okfy_query`; its search arguments and write rules are unchanged.
  A recipe that sets `prompts.protocolStep2` or `prompts.protocolStep2Core` keeps its own text.
