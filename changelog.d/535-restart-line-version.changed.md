- The `[self-restart]` line after a restart names the version the host came back
  on, and the one it was on when the restart was asked for, if that differs
  (`on 0.34.0 (was 0.33.0)`). The version is `package.json`'s, so a checkout
  rebuilt between releases shows the same one (#535). The version recorded with
  a request is now the one the host started with: before, a session switch after
  the checkout was updated recorded the new one.
