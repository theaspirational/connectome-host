- **bundle-memory:** When OKFy refuses the text of a Review's timeline page as a secret or as an instruction to a model, the
  Review gets one correction that says exactly this; a topic or core page with such a text gets the same one. If the
  record is refused again, the Host writes the page without the Review's words, naming the stored messages it covers,
  and writes the rest of the plan with it. That page stays open for Idle Review, and the stretch still owes its record:
  the Host takes it from the stored conversation again, as for any credited Review that left none. Before, such a
  refusal ended the pass with nothing written, and the next one met it again. New prompt keys:
  `corrections.why.record-refused`, `corrections.writeWhy.E_PROPOSAL_SECRET`, `corrections.writeWhy.E_PROPOSAL_INJECTION`,
  `record.wordless`, `record.wordlessSummary`.
