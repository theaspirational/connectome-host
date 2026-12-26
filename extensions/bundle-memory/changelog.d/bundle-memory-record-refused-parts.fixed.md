- **bundle-memory:** When the memory store refuses the words of a timeline record for good, the Host no longer drops all of
  them. It writes the page without what the Review left for the topic pages, then without the record, then without both,
  and keeps what the store takes. A good record is not lost, and not owed, for a value in `"for_notes"` or in a page that
  was left out of the plan; the facts in `"for_notes"` are not lost for a value in the record. New prompt key:
  `record.wordlessNotes`.
