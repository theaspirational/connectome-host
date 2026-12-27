- `openai-codex` with a ChatGPT subscription no longer needs the Codex CLI. The
  Host signs in with a device code, renews the token and reads the account's
  models and limits itself. It goes on with the sign-in in
  `CODEX_HOME/auth.json`, in the Codex CLI's format. `CODEX_BINARY` is no
  longer read.
  - A sign-in made elsewhere is used on the next call, without a restart.
  - A renewed token that can't be written stays in use and raises
    `credential-unsaved`.
  - `/auth login` keeps the old sign-in until the new code has been typed.
