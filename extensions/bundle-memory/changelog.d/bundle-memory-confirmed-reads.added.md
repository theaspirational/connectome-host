- Bundle Memory: `bindConfirmedReads` (`confirmed-reads.ts`) serves the notes
  reads of one request (`okfy_show`, `okfy_query`, `okfy_overview`) from one
  confirmed commit and tree. Used only with `gitPublication`; the file names
  the reads that stay as they are. A version with more than 100,000 entries
  over all paths below `notes/`, or folders more than 32 deep, is unavailable,
  so shared trees cannot cause exponential work. Every page,
  list, search and link of the request comes from Git objects checked against
  their IDs, so a moving `main`, the index and the working tree have no effect.
  The path rules, budgets and answers of the list, tree and search are the
  existing ones. A page is `absent` only when the confirmed tree does not have
  it; a missing, unreadable or damaged object, or a malformed tree (also one
  that fits its ID), is `unavailable`, and nothing is read from disk instead. `core/` and `dna/` are not served, so a pending core
  is never shown. `section`, `outline` and `max_tokens` of `okfy_show` are
  refused for now.
- Bundle Memory: the Host's read-only Git calls in the bundle allow no
  transport, so a partial clone never asks a remote for a missing object.
