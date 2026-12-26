- `/session new` (and `/session create`) on an agent whose strategy is `bundle-memory` without `gitPublication` now
  answers that a second chat can't be created, since one memory bundle supports only one session, and changes nothing.
  Before, it made a second session and tried to switch to it. With `gitPublication` see `session-own-memory`.
