- **Fleet:** a fleet child can no longer start fleet children of its own when
  its recipe loads only in the child's environment, such as one with a `${VAR}`
  that only its fleet entry's `env` sets (#410). The parent now checks the
  recipe with the child's environment, and a child whose recipe the parent
  couldn't load refuses to start if that recipe declares `modules.fleet`.
  Nested fleets were never supported; if a child of yours ran one this way,
  stop it before you update and remove `fleet` from its recipe's modules, or it
  won't start again.
