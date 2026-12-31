- The TUI draws the new branch as soon as a checkout, restore, rollback or
  suppression made in the Web UI lands, or once the agent's running turn ends
  or a command still running in the TUI has answered. (#164) It kept showing
  the old branch until its next turn ended or an undo or redo. A message being
  typed stays in the input; a message just sent, a quit question waiting for
  its answer and the alerts still active are shown again; and checkpoints are
  kept.
