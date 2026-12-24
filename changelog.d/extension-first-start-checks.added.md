- **Extension authors:** `api.registerFirstStartCheck(check)` lets an extension
  refuse the first session of a data directory that has none, or one that an
  interrupted first start left, before anything of it is made. `check` returns
  the reason for the operator, or null, and must change nothing.
