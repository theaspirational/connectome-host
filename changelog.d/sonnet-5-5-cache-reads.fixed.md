- **Claude Sonnet 5.5's cache reads are priced as Anthropic bills them:** 0.05x of input, $0.10 per million
  tokens, where the host took 0.1x ($0.20).
  - The operator ledger no longer counts them at twice their price. It prices the calls it reads back at start with
    the table it runs, so earlier Sonnet 5.5 calls it loads are corrected too, under pricing version
    `anthropic-public-2026-12-31`.
  - `priceCall` now prices a Sonnet 5.5 call that reads from the cache, where it gave none.
  - **Residents on Sonnet 5.5 may have one prompt-cache rewrite after the update.** kv-unified's standard block takes
    its cache-read price from the same table, so the solver may pick another layout once. A `kvUnified` block that a
    recipe writes itself is unchanged.
  - Unchanged: Sonnet 5 and older keep 0.1x, and so does an OpenRouter id written with a dot, such as
    `anthropic/claude-sonnet-5.5`, in the standard block.
