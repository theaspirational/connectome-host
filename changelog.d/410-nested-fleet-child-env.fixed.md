- **Fleet:** a fleet child whose recipe has a `fleet` module of its own is now
  refused also when this host can't fill in the recipe's variables, such as a
  `${VAR}` set only in the `env` of the child's fleet entry (#410). Such a child
  used to start, and to run its own fleet. If you have one, stop it before you
  update, and remove `fleet` from its recipe's modules or set it to `false`: it
  won't start again until you do. If one is still running and this host lost
  touch with it, `fleet--restart` can reattach to it once it answers on its
  socket, and `fleet--kill` then stops it.
