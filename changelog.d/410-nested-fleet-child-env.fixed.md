- **Fleet:** a fleet child whose recipe loads only with the `env` of its fleet
  entry, such as one with a `${VAR}` set only there, can no longer run a fleet
  of its own (#410). The parent now checks the recipe with the child's
  environment, so it refuses that launch as it does any other nested fleet. If
  you have such a child, stop it before you update and remove `fleet` from its
  recipe's modules: once stopped, by a `fleet--restart` too, it won't start
  again until you do. A nested child that is still running can now be
  reattached to by `fleet--restart` and then stopped, whatever its recipe needs.
