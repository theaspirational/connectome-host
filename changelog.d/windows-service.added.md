- On Windows, `connectome service install <recipe>` runs a resident in the
  background: Windows starts it when its user signs in, without a window and
  without an administrator, and it starts again when the host fails. `connectome
  service start`, `stop` and `remove` go with it, and `connectome` and
  `connectome doctor` report on it.
- An install updates itself on Windows, with its trial, its way back and its Go
  back. Its `current` is a file there, since Windows refuses links to ordinary
  accounts, and the launcher loads the host into its own process, since Windows
  has no `execve`.
