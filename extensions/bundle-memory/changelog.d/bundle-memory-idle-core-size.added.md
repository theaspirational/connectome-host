- **bundle-memory:** `nativeReview.v1IdleReview.fold`: the Host's task list of an idle pass now ends with the size of the
  core text the pass's own request carries, in UTF-8 bytes, and the generation it belongs to (prompt key
  `idleFoldTasksCore`, placeholders `{generationTag}` and `{coreBytes}`). It is the size of the assembled text: the
  `## core/...` file headings and the blank lines between files count; frontmatter, the DNA and the `# Core memory`
  heading do not. It is not the size of the files on disk and not a token count, and it sets no limit. When the request
  also quotes a confirmed core that is not active yet, a second line gives that text's size (`idleFoldTasksPendingCore`).
  An empty core is 0 bytes. With nothing to fold or split, the size stands alone, without the list's lead; a listing
  that fails still gives no list and no size. The size comes from text already in memory: nothing more is read, and no
  core text is repeated. Unchanged: ordinary requests, Gap Reviews, passes with fold off, and the stored state.
