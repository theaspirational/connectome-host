- Bundle memory no longer advertises `memory--okfy_write` to the model on
  ordinary turns or during native Review. Direct calls remain denied. Keep
  `okfy_write` in the recipe's `enabledTools`: the Host's private Review
  writer still discovers and uses it.
