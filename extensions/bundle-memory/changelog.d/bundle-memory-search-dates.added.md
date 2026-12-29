- **bundle-memory:** The agent's search takes `from` and `to`: it then searches by words among the timeline records whose
  stretch of conversation reaches into those dates, read as `memory--timeline` reads its own (UTC, both days whole). Only
  timeline records have a period, so a search with dates is of them alone, with `type` given or not, and the answer names the
  period it used.
