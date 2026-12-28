- **bundle-memory:** The agent's timeline read is `memory--timeline`, beside its other memory tools, and no longer
  `bundle-memory--timeline`; its text filter is `contains` and no longer `query`, since it looks for exactly that text.
  A call by the old name or with the old argument is still answered, and a late Review still leaves such calls of an
  older conversation out of its source. It and `okfy_query` with type "timeline" each say when to use the other. A period
  whose entries all lack the text says so, and no longer that no entry describes the period.
