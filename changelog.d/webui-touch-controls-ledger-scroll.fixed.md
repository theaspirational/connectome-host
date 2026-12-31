- Web UI: the column headings of the usage panel's call ledger scroll sideways
  with the rows, and stay in view while its rows scroll down. Before, only the
  rows moved, so the headings past the edge were cut off and the others no
  longer stood above their values.
- Web UI: on a device whose primary input can't hover or is a coarse pointer,
  such as a phone or a tablet, the controls that show on hover are always
  shown: a message's **roll back** and **suppress**, the **all** toggles beside
  a thinking block or a tool call, and **checkout** in the branches panel.
  There a message's buttons take their own space beside its name and time, and
  tool results shown under their calls have a line for them, which shows how
  the results begin. Each actionable result message has one set of buttons for
  all its results. The toggles and **checkout** also show when the keyboard
  reaches them.
- Web UI: the list of slash commands is above the buttons of the messages
  behind it. Before, those could take a tap or a click meant for a command.
- Web UI: **roll back** and **suppress** now preview the start of nonempty
  tool-result text in their confirm dialogs. Before, they listed such a message
  as "tool:" and nothing more, or with the type of an image in it.
