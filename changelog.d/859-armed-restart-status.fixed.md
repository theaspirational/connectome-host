- **Operators:** a restart that a host's agent armed with `lifecycle--restart` now shows in that host's `/update`,
  bare `connectome` and Web UI Health, for as long as it is armed: since when, who asked for it and why, which
  extension's work holds it, and how to get past it (#856, #859). Before, none of the three showed it. `/healthz`
  carries it as `update.armedRestart`. An observer without the `ops` scope gets it without the reason.
