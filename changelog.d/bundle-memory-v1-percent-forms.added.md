- **bundle-memory, v1 window: whole-percent forms of the two fraction options
  (`nativeReview.v1EarlyStartPercent`, `v1CarryTurnsPercent`).** For recipe
  tools whose parser takes only integers. `v1EarlyStartPercent` is an integer
  from 1 to 69 and `v1CarryTurnsPercent` an integer from 1 to 25; each is
  resolved to its fraction option as percent / 100 (50 is 0.5, 10 is 0.1)
  and follows every rule of it. The fraction forms are accepted as before.
  Setting both forms of one option is refused. Only the configuration
  resolver reads the new names: the resolved configuration, the strategy
  and Review are the same for either form.
