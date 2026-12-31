- A load repair that drops an agent's summaries is no longer lost when the
  start or session switch that made it then fails. No `memory-load-repair`
  alert could be sent for it, and the next load found nothing left to repair.
  The host now prints the repair with the failure, keeps it in
  `held-load-repairs.json` in the data directory, and sends its alert at the
  next start or switch that gets the agent running, saying when the earlier one
  failed (#445).
