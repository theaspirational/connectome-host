- In the TUI's fleet view, a running subagent's row shows its context against
  its budget (`50.0k/180.0kctx`), as the root's does, and a retried subagent's
  row shows its current attempt's context figure and summary (#468). The row
  looked the budget up by a name the framework doesn't know, so it showed a
  bare count, and it kept the first attempt's summary. Between two attempts,
  and once the subagent has finished, the row keeps the last attempt's figure
  and summary, without the budget.
