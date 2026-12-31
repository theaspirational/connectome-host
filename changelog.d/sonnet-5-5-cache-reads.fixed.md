- **Claude Sonnet 5.5's cache reads are priced at Anthropic's current rate:** 0.05x of input, $0.10 per million
  tokens. Anthropic lowered it from 0.1x ($0.20) on October 7, 2026, and the host still took 0.1x.
  - The operator ledger applies the lower rate to calls since the change, those it reads back from the logs at start
    included, and keeps 0.1x for calls before it, under pricing version `anthropic-public-2026-12-31`. The change is
    taken to start with that day in UTC, since Anthropic gives no time.
  - `priceCall` now prices a Sonnet 5.5 call that reads from the cache, where it gave none.
  - **Residents on Sonnet 5.5 may rewrite their prompt cache after the update.** kv-unified's standard block takes its
    cache-read price from the same table, so the solver can pick other layouts. A `kvUnified` block that a recipe
    writes itself is unchanged.
  - The standard block also reads a Bedrock model id with a leading `bedrock:` as it reads the id without it. Such an
    id took 0.1x on every model, so a resident whose model reads at less, as Opus 5.5 does, may rewrite its cache too.
  - Unchanged: Sonnet 5 and older keep 0.1x, and so does an OpenRouter id written with a dot, such as
    `anthropic/claude-sonnet-5.5`, in the standard block.
