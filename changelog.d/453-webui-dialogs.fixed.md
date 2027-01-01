- **The web UI's dialogs work from the keyboard and with a screen reader.**
  The quit, rollback and suppress, and update dialogs, the image view and the
  file viewer now take focus when they open, keep it inside, give it back on
  closing to what had it, if that is still there, and are marked as dialogs
  with a name. Escape cancels each one, and does nothing while a rollback or
  suppression runs. The quit and the rollback and suppress dialogs open on
  Cancel. A file viewer closed while its file loads stays closed. The update
  notice's ✕ has a name for screen readers (#453).
