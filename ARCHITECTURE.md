# connectome-host — architecture

How the host is built and what each part does, as of 0.9.0. For what it is
*for* and how to run it, start with the [README](README.md); for the
documents this one replaced, and what became of their plans, see
[`docs/history/`](docs/history/README.md).

## In one paragraph

connectome-host is one process that runs one agent described by a recipe.
It reads the recipe, picks a provider transport, builds the agent's memory
strategy, attaches the modules the recipe asks for, connects the MCPL
servers that give the agent its surfaces (Discord, Zulip, a shell, a
heartbeat), and then hands everything to agent-framework's event loop. Around
that loop it adds the things an *operator* needs to keep an agent healthy for
months: a terminal UI, a browser console, a headless socket, cost and quota
accounting, logs, and a supervisor for child processes. Most agent behavior —
the event loop, gating, channels, memory, provider wire formats, storage —
lives in the four `@animalabs/*` libraries; the host is the part that turns a
JSON file into a running, observable, reversible agent.

## Layers

```
  operator ──┬── TUI (src/tui.ts)                  ┐  slash commands: src/commands.ts
             ├── WebUI (modules/web-ui-module.ts)  ├  panel ops:      src/web/panel-data.ts
             └── parent host over a Unix socket    ┘  agent tree:     src/state/*
                              │
   connectome-host ── recipe → providers, strategy, modules, MCPL config,
                      logging, call ledger, quota meter, fleet supervisor
                              │
   @animalabs/agent-framework ── event loop, EventGate, MCPL + channels,
                      prose routing, workspace, history, conversations,
                      subconscious, agent_settings, surgery, ops alerts
       ├── @animalabs/context-manager ── autobiographical memory, folding, pins
       ├── @animalabs/membrane ──────── provider adapters, formatters, caching
       └── @animalabs/chronicle ─────── branchable event store (Rust, N-API)
                              │
   MCPL servers (separate repos/processes): discord-mcpl, zulip_mcp,
   heartbeat-mcpl, terminal-sessions-mcp, …
```

Where a responsibility lives matters when something goes wrong, and a lot of
it has moved upstream over time:

| Concern | Lives in |
|---|---|
| Recipe schema, validation, `${VAR}` substitution, persistence | host (`src/recipe-schema.ts`, `src/recipe.ts`) |
| Choosing and wrapping a provider transport; wire logs; cost/quota | host (`src/index.ts`, `src/logging-*.ts`, `src/call-ledger.ts`, `src/quota-meter.ts`) |
| Operator surfaces (TUI, WebUI, headless IPC, slash commands) | host |
| Fleet of child processes | host (`src/modules/fleet-module.ts`, `src/headless.ts`) |
| Event loop, wake gating, channel locus and prose routing | agent-framework |
| Workspace mounts, history search, conversations, subconscious, `agent_settings`, rollback/suppress/quiesce, ops alerts | agent-framework |
| What the model sees: compression, folding, budgets, pins | context-manager |
| Wire formats, prompt caching, keepalive, retries | membrane |
| Durable, branchable storage | chronicle |

## Runtimes

`src/index.ts` picks one of three front ends after the framework is up:

| Mode | Selected by | What it is |
|---|---|---|
| TUI | default on a TTY | OpenTUI terminal app (`src/tui.ts`): chat, a fleet tree, per-agent peek. Needs Bun (OpenTUI's core is native). |
| Readline / piped | `--no-tui`, or stdin is not a TTY | A readline loop; piped input is processed line by line, waiting for each inference. For scripts and CI. |
| Headless | `--headless` | No terminal. JSONL over `$DATA_DIR/ipc.sock`, logs to `$DATA_DIR/headless.log`. How production residents run (under systemd or launchd) and how fleet children run. See [`docs/fleet-protocol.md`](docs/fleet-protocol.md). |

The WebUI is not a runtime: it is a module that can be attached to any of the
three, and in practice is how headless residents are operated.

## Startup

1. **Resolve the recipe** — CLI path or URL, else the saved
   `$DATA_DIR/.recipe.json`, else the built-in default (a plain assistant
   with the gate and workspace on). A saved recipe that's there but can't be
   used stops startup, naming the file. `--no-recipe` clears the saved one,
   a link included, unless a directory itself is there, which the operator
   moves or removes.
2. **Check credentials** for the recipe's provider, fail fast if missing.
3. **Build cross-cutting services:** the settings module (read per call by
   the adapter), the `llm-calls.<iso>.jsonl` log path, the call ledger
   (Anthropic), the quota meter (subscription auth), and the provider adapter
   chain (§Providers).
4. **Open the session** — `SessionManager` picks the active session's
   Chronicle store under `$DATA_DIR/sessions/<id>/`, migrating legacy layouts.
5. **Resolve the agent's name** — the recipe wins, then an importer's sidecar,
   then a default.
6. **Build Membrane** with the right formatter (native, Anthropic-XML prefill,
   or OpenAI Responses), retry policy and caching defaults.
7. **`createFramework()`** — take the recipe extensions `main()` loaded
   (a trial's store audit builds its strategies from the same ones), build
   the module list,
   merge MCP servers, build the memory strategy and agent config, then
   `AgentFramework.create()` with the gate, provider hold, code execution,
   conversations and subconscious configuration, and the recipe's
   maintenance interval. Post-create hooks bind the
   history module, wire the compression-quarantine alarm to ops alerts, and
   hand the framework to modules that need it.
8. **Start** the framework, the session auto-namer, per-server MCPL stderr
   logs, and the chosen runtime.

**Switching sessions** (`/session switch`) stops the framework and runs
`createFramework()` again against the new store, with the recipe's extensions
loaded again once the framework before has stopped, reusing the same Membrane,
adapter, settings, ledger, quota meter and agent name. The WebUI's HTTP/WS
server is a process-level singleton and survives the switch.

## Recipes

A recipe is JSON; the full key set is typed and validated by one schema in
`src/recipe-schema.ts`, and the README documents the commonly used parts.

- **Substitution.** Every string value may use `${VAR}` or
  `${VAR:-default}`. A missing required variable is a load error. Bun loads
  `.env` automatically.
- **Persistence.** The recipe is saved to `$DATA_DIR/.recipe.json` in its
  *unresolved* form (`${VAR}` kept, a URL system prompt kept as the URL),
  mode 0600, and re-resolved against the current environment on resume — so
  rotations take effect on restart. Two fields are stored resolved instead:
  fleet children's `recipe` and extensions' `path`, which must be made
  absolute against the original source directory. A `${VAR}` interpolated
  into one of them (a token in a child-recipe URL, say) is written to the
  snapshot as its value, so keep secrets out of those two fields. Other state
  in the data dir can hold secrets too — the identity key, and fleet
  children's resolved `env` (#162).
- **One schema gives the recipe's type and its checks** (`src/recipe-schema.ts`,
  zod). Wrong values, impossible combinations (e.g. an instructions path on a
  mount that can't be written) and partial policies are refused at load,
  naming the key. Built-in compression instructions are checked first; if
  that check fails, no schema faults are reported until it passes. A schema
  refusal names each fault that one parse finds.
  The schema's refusal prints no value that came from the environment: it
  names the `${VAR}` reference, or the kind of value where a recipe that an
  older release saved no longer holds the reference. Messages after the
  schema's check, such as a failed fetch of a system prompt, print the
  values that they name. Some blocks, such as `subconscious`, the object form
  of `modules.history`, `agent.retry`, `agent.clock`, and `modules.workspace`
  and its mounts, refuse an unknown key, naming the keys that they take.
  Elsewhere an unknown key is warned about with its path, and the nearest
  known key when one is near, and the load goes on with the key kept. A
  custom strategy's own options, the wake gate's rules, an extension's
  `config`, `source` and `sourceMeta`, and a server's `sourceMeta` take any
  key with no warning.
- **Paths.** Fleet child recipes resolve relative to the parent recipe file;
  runtime paths (data dirs, workspace mounts) resolve against the CWD.
- **Extensions.** `extensions` maps names to local modules that register
  extra context strategies or framework modules; they run in-process against
  the host's own `@animalabs/*` copies. Each can report its own work, for
  `connectome stop-if-idle` and for an agent's armed restart or update, which
  wait for it (docs/fleet-protocol.md §1.3).

## Providers

`agent.provider` selects the transport. Every path goes through a logging
decorator, so every call lands in `llm-calls.<iso>.jsonl`.

| Provider | Adapter | Auth |
|---|---|---|
| `anthropic` (default) | `LoggingAnthropicAdapter` | `ANTHROPIC_API_KEY`, or `ANTHROPIC_AUTH_TOKEN` (Claude subscription; wins when set — adds the OAuth beta header and the required identity block). `ANTHROPIC_BASE_URL` for a gateway. Cache keepalive, call ledger, gate telemetry headers and the quota meter apply here. |
| `bedrock` | `LoggingBedrockAdapter` | `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` (`AWS_REGION`), `BEDROCK_BASE_URL` for a gateway. Prompt caching gated per model. Used to keep models alive after they leave the first-party API. |
| `openai-codex` | `CodexSubscriptionAdapter` | ChatGPT subscription via the Codex CLI's login (`CODEX_BINARY`, `CODEX_HOME`, `CODEX_BASE_URL`). `/fast` toggle; quota meter. |
| `openai-responses` | membrane `OpenAIResponsesAPIAdapter` | `OPENAI_API_KEY`, `OPENAI_BASE_URL`. |
| `openrouter` | membrane `OpenRouterAdapter` | `OPENROUTER_API_KEY`, `OPENROUTER_BASE_URL` for a gateway. |
| `openai-compatible` | membrane `OpenAICompatibleAdapter` | `agent.baseUrl` (required), `OPENAI_COMPATIBLE_API_KEY` (optional; deliberately no fallback to `OPENAI_API_KEY`). |
| `mock` | membrane `MockAdapter` | none — echoes or returns a scripted reply; for zero-cost smoke runs. |

The model is `MODEL`, else `agent.model`, else `claude-opus-4-6`
(`gpt-5.4` for `openai-codex`). `agent.formatter: "anthropic-xml"` with
`agent.prefillUserMessage` reproduces classic prefill-era prompting for
migrated bots.

**Cost and quota.** `src/call-ledger.ts` keeps a content-free window of recent
calls with a cache verdict per call (hit, first write, expired rewrite,
uncached auxiliary), replaying earlier logs on start; `src/call-pricing.ts`
prices them. On subscription auth `src/quota-meter.ts` polls the provider's
quota windows instead (no inference spend), the UIs show percentages rather
than dollars, and a 429 on a spent window *parks* the agent until the window
resets (agent-framework's provider hold) instead of retrying into it.

**Gateway telemetry.** With `GATE_TELEMETRY=1` and an `ANTHROPIC_BASE_URL`,
calls carry `x-gate-*` headers (compression debt; for turns, why the turn
fired and on which channel) for an inference gateway to record. Both
conditions are required so the headers can never reach a vendor endpoint.

## Memory

`src/framework-strategy.ts` builds the context strategy from
`agent.strategy`:

- **`autobiographical`** (default) — context-manager's
  `AutobiographicalStrategy`. The host turns on **adaptive resolution** and
  **kv-unified folding** unless the recipe says otherwise: the raw tail stays
  verbatim, and the middle is folded — each stretch rendered raw or as an
  L1…L8 memory — just enough to fit the context budget, by a solver that
  weighs budget fit, cache cost and continuity. Memories are written by the agent's own model
  (`compressionModel` defaults to `agent.model`) in the agent's own voice
  by default; see [compression instructions](docs/compression-instructions.md)
  for how to change the wording. `summaryParticipant` defaults to the agent's
  name; the label before each summary is context-manager's default unless a
  recipe sets `summaryContextLabel`. Host defaults:
  `contextBudgetTokens` 300000, or, on a model the host knows a window for (on
  Anthropic's API) with a `maxTokens` that is unset or a positive number, the
  smaller of 300000 and the window less the system prompt and 32000 for the tools,
  `headWindowTokens` 4000, `recentWindowTokens` 40% of the budget (120000 at
  300000), or 40% of the budget less `maxTokens` where the head and 40% of the
  budget wouldn't fit beside `maxTokens` with context-manager's over-budget grace,
  `maxMessageTokens` 10000. Without a `kvUnified` block the host supplies its
  standard one (`standardKvUnifiedConfig`), with cache prices matched to the
  provider, `cacheTtl` and model; a written block must be complete, set
  `treeifyNonContiguousSummaries` and `preserveGapBearingSummaries`
  explicitly, and not both `true`. Residents built on `kv-stable` pin
  `foldingStrategy: "kv-stable"`. About 48 further context-manager keys pass
  through verbatim, among them the live-image limits `maxLiveImages`,
  `imageStripDepthTokens` and `maxLiveImageBytes` (context-manager defaults
  6, 30000 and 20 MiB; a depth of zero turns depth stripping off, and a
  count or byte limit of zero means up to context-manager's ceilings, 500
  images and 24 MiB).
- **`frontdesk`** (`src/strategies/frontdesk-strategy.ts`) — the same, plus
  channel provenance headers, topic-aware chunk boundaries and preservation of
  unanswered questions and @mentions. For agents that staff a channel.
- **`passthrough`** — no compression.
- **Extension strategies** registered through `extensions`.

Three keys are hot at runtime: `contextBudgetTokens`, `tailTokens` and
`transitionPaceTokens`. The agent (`agent_settings`) or the operator (WebUI
Settings) can change them. Chronicle keeps each change, and a kept value wins
over the recipe's. Raising the budget applies at once; lowering it converges
gradually. Operators can also **pin** ranges (keep raw, cap the fold level, or
fix a level) from the WebUI. How this feels from the inside is in
[`docs/AGENT-MEMORY-GUIDE.md`](docs/AGENT-MEMORY-GUIDE.md). Sizing for
long-lived agents is in the section "A resident's memory: sizing, folding and
repair" of [`docs/DEPLOYMENTS.md`](docs/DEPLOYMENTS.md).

## Modules

Built in `createFramework()`. Tools are exposed as `<module>--<tool>`.

| Module | Recipe key | Default | Tools / effect |
|---|---|---|---|
| `TuiModule` | — | always | Turns external input (TUI, readline, WebUI, headless) into user messages. |
| `TimeModule` | — | always | `time--now`; session-start timestamp in the agent's timezone. |
| `SettingsModule` | — | always | Adds reasoning controls to `agent_settings`; with `ownSettings`, the utility `settings--own`, which shows the agent's own settings and changes them, and the start's note about the resident's file. |
| EventGate (framework) | `wake` | **on** | Per-session `config/gate.json`; `sleep`/`wake`, `wake_add_rule`/`wake_remove_rule`, `gate_status`, `event_tags`. See [`docs/ATTENTION-AND-GATING.md`](docs/ATTENTION-AND-GATING.md). |
| `WorkspaceModule` (framework) | `workspace` | **on** | Mounted filesystem backed by Chronicle (`workspace--read/write/edit/ls/glob/grep/…`). Defaults: `input` (read-only `./input`), `products` (read-write `./output`). |
| `SubscriptionGcModule` | `subscriptionGc` | **on** | Auto-closes channels whose ambient traffic since the agent last ran exceeds a limit (20k chars). |
| `ChannelModeModule` | `channelMode` | **on** with the gate | `channel-mode--set_channel_mode`: mentions-only ↔ debounced ambient. |
| `HistoryModule` (framework) | `history` | off | `history--stats/extract/search/overview` over the agent's own uncompressed record. `history: { semantic: { url, … } }` adds `history--semantic_search` over a remote embed index, namespaced `<prefix>/<session id>` (`src/history-semantic.ts`). |
| `InstructionsModule` | `instructions` | off | A shared living instructions file injected into every agent every turn. |
| `SubagentModule` | `subagents` | off | `subagent--spawn/fork/peek/hud/concurrency/return`: in-process ephemeral agents (depth ≤3, adaptive concurrency). |
| `LessonsModule` | `lessons` | off | `lessons--create/update/query/list/boost/demote/deprecate`: a confidence-scored store. Storage only. |
| `RetrievalModule` | `retrieval` | off | Needs lessons. Model-driven selection of up to 5 lessons, injected after the last user message. |
| `FleetModule` | `fleet` | off | `fleet--launch/list/status/send/command/peek/kill/restart/relay/await`: supervises headless children. |
| `ActivityModule` | `activity` | off | `activity--show_in/hide_in`: typing indicators. |
| `McplAdminModule` | `mcplAdmin` | off | `mcpl_list/deploy/restart/unload`: the agent manages its own MCPL servers. |
| `LifecycleModule` | `selfRestart` | off | `lifecycle--restart`: the agent restarts its own host once its turn ends; headless only, exit code 75 for the supervisor, cooldown between restarts (`src/self-restart.ts`). |
| `IdentityModule` | `identity` | off | The agent's own archipelago identity key; exchanges key-proofs for access tokens so credentials never enter the agent's context. |
| `WebUiModule` + `ObserversModule` | `webui` | off | Browser console (below); `observers--get/grant/revoke` let the agent manage who may watch. |
| `TtsRelayModule` | `ttsRelay` | off | Sends each message the agent's prose publishes on the server `editServerId` names (Discord by default) to a TTS relay as one block; trims posted messages when a voice client is interrupted. |

Framework features configured by top-level recipe keys rather than modules:
`conversations` (per-channel conversation forks from a dormant trunk agent),
`subconscious` (a secondary agent with `tune_out`), `codeExecution`,
`maintenanceIntervalMs` (how often the context maintenance pass runs; 0 turns
it off).

## MCPL servers

- **Opt-in per recipe.** `mcpl-servers.json` (CWD) is a registry: a server in
  it loads only when the recipe names its id under `mcpServers`. The file
  supplies the command, args and env; the recipe entry may be id-only or
  override policy (`channelSubscription`, `toolPrefix`, feature sets,
  enabled/disabled tools, reconnect, transport, `access`, `tokenCommand`,
  `toolLifecycle`, `inheritEnv`).
  An id-only entry the file doesn't define is a startup error. A recipe may
  also define servers the file doesn't have. `/mcp add|remove|env` edits the
  file; changes apply on restart.
- **Tool lifecycle.** A `toolLifecycle` grant lets a server observe the
  agent's calls to other tools (MCPL RFC-007), classed per RFC-008 by the
  recipe's `toolClassOverrides`, the host's `HOST_TOOL_CLASSES`
  (`src/tool-lifecycle-config.ts`) and the server's own `_meta`. Off by
  default; needs agent-framework ≥ 0.20 (anima-research/agent-framework#199),
  which this host requires. See the README.
- **Agent overlay.** `mcpl-servers.agent.json` (a fleet child's own is
  `mcpl-servers.agent.child.json` in its data directory) holds servers the
  agent deployed for itself (`mcplAdmin`), and its changes to the operator's
  (`merge: true`); tombstones in it suppress servers the agent unloaded.
  `overlayAtStart` lays it over the operator's set entry by entry and leaves out,
  with a reason, what can't be used, so it never stops a start. An extension's
  tool isolation sees the operator's set alone and takes the agent's through
  its `admitServer`. The overlay can never grant
  `enabledCapabilities`, `toolLifecycle`, `inheritEnv`, `allowHostCommands`
  or `tokenCommand`: the boot leaves them out of every overlay entry.
- **Child env.** Stdio servers get agent-framework's allowlist of host
  variables (`CHILD_ENV_ALLOWLIST`: path, home, locale, temp dirs, TLS CA and
  proxy settings), then the entry's `env` and the host's `AGENT_TIMEZONE`
  (`composeMcplChildEnv`). agent-framework adds its derived
  `DISCORD_SUPPRESSED_REACTIONS_BASELINE` when the child spawns, unless the
  entry sets one with tokens, or the host's own environment does for an
  `inheritEnv` entry.
  Anything else from `.env` must be mapped in the entry's `env`.
  `inheritEnv: true` on an operator entry passes the whole host env. Each
  server's stderr goes to `sessions/<id>/mcpl-stderr/<server>.log` (rotated
  at 10 MB).

## Operator surfaces

All three surfaces share two layers, so they cannot drift apart:
`src/commands.ts` (every slash command, whichever surface typed it) and
`src/web/panel-data.ts` (`runPanelOp`: settings, pins, health, quota, context
makeup/coverage/curve/preview, MCPL status, media — run in-process by the
WebUI and inside a child on a fleet `panel-request`). The agent tree shown by
both UIs is folded from trace events by `src/state/agent-tree-reducer.ts`,
one reducer per process. `src/state/agent-phases.ts` keeps each agent's phase on
the server, in the tree's words, for observers holding `health`, who see it
without the traces it comes from.

- **TUI** — chat with streaming, thinking and tool lines (Ctrl+V for
  verbose); a fleet tree of local subagents, fleet children and their agents
  with context gauges; per-agent peek; status bar with context, cost or
  quota, and the worst active ops alert.
- **WebUI** — a Solid SPA (`web/`, built to `dist/web`) served by the host on
  port 7340, over one WebSocket (`/ws`) plus HTTP endpoints. Panels: chat
  with full interiority and a tab for each fleet child, agent/fleet tree,
  lessons, MCPL, workspace files,
  context makeup and document view, Settings with dry runs, Pins, Health
  (alerts, call ledger, compression debt), usage/quota, branch lineage, and
  live surgery (roll back to a message, suppress messages, quiesce) with an
  operator log. HTTP: `/healthz`, `/quota`, `/media/…`, `/files/…`,
  `/curve`, `/debug/context[/makeup|coverage|curve|preview|maintenance]`,
  `/debug/retrieval[/view]`. `/healthz`, `/quota`, `/media/…` and the
  `/debug/context*` endpoints accept `?scope=<child>` to ask a fleet child
  instead (`/curve` passes it through to its data fetch); `/files/…` and
  `/debug/retrieval*` always answer for the local process. Non-loopback binds require
  basic auth; read-only **observers** authenticate with Ed25519 device keys
  and per-grant scopes. See [`docs/webui-deployment.md`](docs/webui-deployment.md).
- **Headless IPC** — see [`docs/fleet-protocol.md`](docs/fleet-protocol.md).

## Fleet

A parent recipe with `modules.fleet` spawns each child as
`bun src/index.ts <child-recipe> --headless` with its own data dir, connects
to its socket, and keeps one agent-tree reducer per child, resynced by
`describe` → `snapshot` on every (re)connect. Children may not themselves run
fleets. Children survive a parent crash and are re-adopted on restart; an
orderly exit stops them unless the operator detaches. The full protocol,
schema and tool list are in [`docs/fleet-protocol.md`](docs/fleet-protocol.md).

## Reversibility

- **Host commands** — `/restore`, `/checkout` and `/branchto` move the head
  over Chronicle branches, through the framework's `switchBranch` and
  `rollbackToMessage`, which reserve the store for every agent sharing it and
  take every agent's context to the branch they move to; `/checkpoint` saves
  a point for `/restore`, and `/branches` lists the branches and
  checkpoints. On a
  presented window a rollback cuts at the write that showed its message, and
  the command says which rows after it stay (`returnedToArrivals`,
  `keptInWindowAfterTarget`). `/undo` and `/redo` are the framework's
  `undoLastTurn` and `redo`, on the agent's window: no branch moves
  (agent-framework #291); the transcripts mark the undone rows, which the
  record keeps, on the `window:undone` trace. `/newtopic` resets the agent's
  head window at a transition row of its own, stored only while the agent has
  no turn alive: it is refused while a continuation or a retry of the agent's
  turn is on its way. A bare `/newtopic` stores nothing if the branch or the
  strategy changes while it writes its summary: context-manager then refuses
  the summary, and the answer says why. It also stores nothing if a turn of
  the agent starts, rows enter the agent's window (a whole turn, or another
  `/newtopic`'s transition), or the session is switched or the host stops,
  while the summary is written, and then the answer gives the summary back.
  They are
  refused while a turn is in flight. Checkpoints are held in memory for the
  session.
- **Framework surgery** (WebUI) — roll back to a message or suppress messages
  by forking and switching branches; quiesce/resume the host. Every action is
  appended to `sessions/<id>/operator-actions.jsonl`.

Both go through the framework, so each move of the branch is in the
operator log (`checkout`, `rollback`, `suppress`) and is refused
(`agent-busy`) unless every agent sharing the store is idle; nothing is
queued.

## Failure handling and observability

- **Wire logs** — `llm-calls.<iso>.jsonl` per process (request summaries,
  usage, timing, errors; raw requests on refusals, on anomalous responses
  (a client `tool_use` under a stop reason other than `tool_use`), and on
  the first failure of each kind of error (its type, or for an untyped error
  its name, with its HTTP status when it has one) whose copy the budget below
  has room for and the line bound leaves whole, in a run of failures on a
  cache lineage, which begins at its first failure and which a call's
  success on that lineage, or more than an hour with no failed call on it, ends
  (keepalive pokes, cancelled calls, and failed calls whose request is
  missing or can't be serialized count for neither), for the latest 256
  lineages, runs that have ended dropped first, and
  within a budget per log of 64 MiB of such copies, refilled at 64 MiB a
  day, that an anomalous response's copy isn't charged to; a cancelled
  call's never; or always with `LLM_CALLS_FULL_PAYLOADS=1`, which alone
  keeps a cache-keepalive poke's, each within the 16 MiB a line may take).
  That rule is the Anthropic writer's: the run's other failures carry the
  request's `requestSha256`, its size under `rawRequestOmitted`, and, once
  the run's copy of that kind is written, its hash as
  `rawRequestOmitted.copySha256`. A request at or over the 16 MiB line bound
  by itself carries its size the same way at every failure. One just under
  the bound whose record still passes it is cut to fit, carries `truncated`
  instead of `rawRequestOmitted`, and is tried whole again at the run's next
  failure of that kind. The first failing
  request the budget has no room for, since the last one written, prints
  one stderr line.
- **Ops alerts** (agent-framework) — compression quarantine, refusal streaks,
  inference exhaustion, context refusals, GC closes: an `ops:alert` trace
  (shown as banners in both UIs), a record in `logs/failures.log`, and a
  webhook when `CONNECTOME_OPS_WEBHOOK` is set.
- **Prompt-cache keepalive** — idle agents on a 1 h cache get a prefill-only
  refresh before expiry (membrane), logged to stderr.
- **`scripts/connectome-doctor`** — walks the "why isn't the agent
  responding" ladder for an install dir.

## Data on disk

Under `$DATA_DIR` (default `./data`):

| Path | What |
|---|---|
| `.recipe.json` | Unresolved recipe snapshot (0600). |
| `sessions.json`, `sessions/<id>/` | Session index; one Chronicle store per session. |
| `sessions/<id>/config/gate.json` | Wake policies. The recipe seeds the file, and each later start merges the recipe in. If `gate.recipe.json` exists beside the file, it holds the last recipe applied, and the merge compares the recipe with it. |
| `sessions/<id>/operator-actions.jsonl` | Operator surgery log. |
| `sessions/<id>/mcpl-stderr/<server>.log` | MCPL server stderr. |
| `sessions/<id>.import-source.json` | Provenance sidecar written by the importers. |
| `llm-calls.<iso>.jsonl` | Provider call log, one per process. |
| `lessons.json` | Lesson store (shared by every session in the data dir). |
| `model-facts.json`, `thinking-binding.json` | What Anthropic's Models API said of the recipe's models (window, output, effort levels, thinking types, lifecycle), and what the start-up probe found this account does with a signed thinking block; both read at start, kept for the next. |
| `observers.json`, `identity-key.pem` | WebUI observer grants; identity keypair, with its registration's record `identity-key.json`, which names the home the pair belongs to. Every other home's pair (`modules.identity.home` and `homes`) is `identity-key.<home>.pem` and `.json`. |
| `ipc.sock`, `headless.log`, `headless.log.1`, `headless.pid` | Headless mode; `headless.log.1` is the log rolled over past 64 MiB. |
| `mcpl-servers.agent.child.json` | A fleet child's own agent overlay, named to it by `MCPL_AGENT_OVERLAY_FILE`. |
| `tui-error.log` | TUI-mode stderr. |
| `readline-error.log` | Readline-mode stderr, on a terminal. |

Relative to the CWD: `mcpl-servers.json`, `mcpl-servers.agent.json`,
`sleep-privileged.json`, `logs/failures.log`, the default workspace mounts
`./input` and `./output`, fleet children's `./data/<name>`.

### Session index publication

`SessionManager.save` is the one writer of `$DATA_DIR/sessions.json`. Creation
(including first start and `/session new`), selection, manual and automatic
renaming, message counts, deletion, legacy migration and both conversation
importers go through it. The file is JSON, indented by two spaces with a
final newline. Its `version` is 1, and 2 while the selected session's entry
names a memory of its own (below): an older Host, which doesn't know that
field, then refuses the index rather than open that conversation over the
recipe's memory. No sibling is read as an index.

Use **one writer** (one manager) per data directory; stop the Host before
importing. Writer exclusion is operational, not a filesystem lock. A save
of an existing file requires a fresh snapshot from that manager's `load`;
the manager checks its original bytes and invalidates outstanding snapshots
on publication. This is not a merge or protection against a racing writer.
Use a private, stable directory on a local filesystem with atomic
same-directory rename and working file and directory fsync. Parent paths
are resolved normally (no protection against retargeting a directory or
tampering with its entries).
The index itself must be absent or a single-link regular file. The manager
refuses even dangling symlinks, hard links and special files rather than
following or breaking links. Replacing an index requires write access,
ordinary permission bits and the same owner and group as a newly created
sibling. Existing rwx bits are preserved; a new index gets 0600. Inode
identity, ACLs and extended attributes aren't preserved; don't depend on
them or on inherited ACLs to restrict access.

Each save exclusively creates a random sibling at most 0600, writes all
UTF-8 bytes, sets the final mode, syncs and closes the file, renames it over
the index, then syncs and closes the parent. For a process kill the name
still identifies the complete old file (or is absent on first creation)
until rename, then the complete new file. A kill can leave a sensitive
`sessions.json.<random>.tmp`; saves never sweep leftovers. SIGKILL tests
don't simulate power loss. Crash durability depends on successful syncs
and storage honoring them; the save doesn't sync ancestors of a newly made
data directory.

On a fresh start the Host separately syncs the immediate parent of
`DATA_DIR` before staging the first session. It does this even if the
directory already exists: provisioning may have stopped between mkdir and
sync, or another process may have created it. Standalone creation also
syncs that entry before saving the recipe. A parent that allows traversal
but denies opening for read (`EACCES` or `EPERM`) is supported; other open
errors and all sync or close failures stop selection. With traversal alone
the Host **cannot** make the `DATA_DIR` entry durable. For power-loss
durability, provision and sync that entry externally in this case, and
ensure the ancestor chain and any symlink targets are already durable.
Neither normal restart nor `/session new` repeats this provisioning step.

A save failure through rename reports no replacement. On a parent open,
sync or close failure **after rename**, the manager synchronously re-reads
the file. Only an exact byte match permits republication of those same
bytes through the full sequence above. Success lets the operation continue
without replaying it. On mismatch, absence or another failure, the manager
reports a visible publication with uncertain durability. Reads remain
available; before a later change it tries the same check once more and
blocks that change unless recovery succeeds. It never writes an older
snapshot back. This state is in memory only; restart uses the visible
index as before. Resolve persistent storage faults before restarting.

Before stopping the old framework, `/session switch` checks replaceability
with an empty exclusive sibling (`.probe`); the actual save repeats the
checks. If selection fails after stop, the Host exits nonzero rather than
accepting work with no running framework. `/session new` first saves the
new entry **without** changing selection; only the switch selects it.
Where an extension keeps the memory of each session apart
(`ExtensionApi.registerSessionMemory`, as Bundle Memory does with
`gitPublication`), `/session new` has it make the new session's memory
first, whole and on disk. The new entry names it in `memory`, so the one
save that selects a session also selects its memory, and the extensions are
loaded for the memory that the entry names. A cut before that leaves a folder
that nothing names. An entry without `memory` uses the recipe's. A session
whose folder is gone is not opened, by a start or by `/session switch`, and
`/session delete` leaves the folder and says where it is.
A memory outside the store also has to follow the conversation from branch to
branch. An extension that registers `ExtensionApi.registerBranchMemory` moves it
itself, when its strategy is initialized on the new branch; the commands that
move the head ask it before the move and tell what became of it after.
The claude.ai importer likewise leaves an existing selection in place,
including on failure. With no prior selection it still selects each import.

This boundary is one save, not a transaction with framework start or store
changes. A legacy move precedes publication; deletion removes the store
only after publication and parent sync. An interruption can thus leave
an unindexed store.

### A missing session index

A start that finds no `sessions.json`, no legacy `store` and exactly one
store under `sessions/` can select that store again
(`src/session-reselect.ts`). The one-writer rule above is what makes this
safe: stop everything else that uses the directory, and start the bundle
that last ran it. `src/session-probe.ts` reads the original, and opens only
a private copy of it, under the system's temporary directory (`TMPDIR`),
which needs room for the whole store. The copy is removed afterwards; a Host
killed meanwhile leaves it there, as `store-probe-*`, mode 0700.

The store must have a known layout and format, held still, and open with
nothing to recover. The start is refused, naming what it found and changing
nothing, if there is more than one store, another layout, a possible copy of
the index, a store that is held, incomplete, repaired by its first open,
damaged or empty, or a sign of unfinished work:

- input no resident was shown, or whose showing isn't on record; a resident's
  last turn with no reply, or a tool round it never went on from. This goes by
  the order of the resident's own window, where input that came during a turn
  follows that turn's reply, and by the recorded start of its last turn. A
  resident that stayed silent on purpose looks the same, and is refused too.
  So does a message that came after the last reply and woke nobody, such as
  ambient chatter behind a wake gate, which can be how a busy channel rests;
- a last reply that may have gone to a channel, unless the store says what
  became of it (below);
- speech held as a draft, until its resident delivers or dismisses it. A draft
  whose sending has no known outcome may have been posted, so dismissing it
  doesn't settle it; only a delivery does;
- undelivered results, interrupted agents or subagents, a tune-out,
  coalesced pushes, deferred writes, a quiesced host, or an unknown recovery
  file;
- `headless.pid`, `self-restart.json`, or a fleet child that may still run;
- an agent registry that doesn't list the agent the recipe runs, a state the
  check doesn't know, or a release on its trial.

What the last turn was asked doesn't show where its reply went: a turn at the
console can speak to a channel too. So on a store whose framework ever had an
MCPL server, and for any turn that a channel asked, a row has to say what
became of the reply:

| Routing (`agent.proseRouting`) | What settles the last reply |
|---|---|
| `locus`, `hybrid`, `locked` | A `[delivered]` receipt that names only channels, or a `[send-undeliverable]` row for the whole reply, which had no channel to go to. The notice says so of the latter. |
| `disabled` | The `[delivered]` receipt that says its plain speech was kept in the transcript, and nothing else. |
| `explicit` | Nothing. The framework records no delivery in this mode, only failures and held drafts, so a reply that arrived looks like one cut off on its way. |

A silent heartbeat's turn posts none of its plain speech in any mode, and gets
no receipt. Its rows carry `silentHeartbeat` with the resident's own name, only
if nothing but silent heartbeats woke it, so its last words are settled as they
are. It answers nobody, so it settles nothing before it either: the check looks
at the store as it was before the finished silent heartbeats at its end. Input
that was never answered, a tool round that was cut off, a reply with no words
and a reply that a Host was cut off sending are refused as they would be
without those heartbeats. So is an earlier heartbeat that was itself cut off,
or that ended with a tool call and no words after it. A turn that left no row
at all shows only by its start, and the framework keeps the last 20 of those:
after 20 heartbeats it no longer shows. A turn that a message woke too is an
ordinary one.

A reply that failed, wasn't confirmed, or was partly held or suppressed is
refused, and so is one with no such row: the Host may have died while it sent
it. The refusal says that the reply may or may not have arrived. Nothing is
sent again; if it could have gone to a channel, look for it there. Keep a copy
of `sessions.json` for a resident with explicit routing: once it has replied,
only that file selects its session, and silent heartbeats since don't change
that.

Two more refusals are for want of a record, not a sign that something was
lost. A last reply with no words gets no row, and the same turn may have
spoken before it. And a console turn on a Host whose MCPL servers were all
removed gets no row either, while the store still shows that there were some.

An extension's state is known only if the extension is loaded and vouches for
it (`registerStoreCheck` in `src/extensions.ts`). Bundle-memory does
(`extensions/bundle-memory/settled-state.ts`) for a state that is sound, that
matches the DNA that the recipe pins (if it does) and the bundle's `core/` on disk, and that owes
nothing: no Review write in doubt, generation waiting to become active, turn
held back, window move, wake or timeline entry, and no `ownerAdoption` in the
recipe.

Finding none doesn't prove that every outside action was settled. Reminders
and due heartbeats aren't checked or changed: they go on as after any start.

The Host then publishes `sessions.json` by the save above, holding the
store's lock, if nothing changed since the look. A cut before the rename
leaves no index, and the next start does it all again; after it, the next
start is an ordinary one. The entry has the store's own id, a name made from
it, `reselectedAt`, and no `createdAt`. A notice on stderr (or in
`headless.log`), an ops alert, which the TUI draws, and `/session` say that
the index was missing.
They don't say that this session was the latest or the only one.

The store audit refuses a store with no index. The bundle-memory preflight
asks `checkSoleStore()`, the same check on a private copy, whether the Host
would select the store: it passes with `reselects`, or refuses with
`session-not-reselectable`. Both select nothing and write nothing in the data
directory.

## Scripts

| Script | Purpose |
|---|---|
| `import-claudeai-export.ts` | claude.ai data export → one session per conversation ([guide](docs/claudeai-evacuation.md)). |
| `evacuator.ts` | Interactive revival-recipe composer for a claude.ai export. |
| `import-codex-rollout.ts` | Codex rollout transcript → a session. |
| `warmup-session.ts` | Pre-compute memories for an imported session before first boot. |
| `test-historical-thinking.ts` | Probe which encodings of historical thinking the API accepts. |
| `audit-module-optins.ts` | Report which recipes/data dirs are affected by the subagents/lessons/retrieval opt-in change. |
| `connectome-doctor` | Liveness/diagnosis ladder for a deployed agent. |
| `release-changelog.ts` | `npm version` hook: folds `changelog.d/` into `CHANGELOG.md`. |

Claude Code transcripts are ingested by the procedure in
[`docs/claude-code-ingest.md`](docs/claude-code-ingest.md).

## Source map

| Path | Role |
|---|---|
| `src/index.ts` | Entry point, provider selection, `createFramework()`, session switching, runtime dispatch. |
| `src/recipe-schema.ts` | The recipe's schema: its types with their doc comments, and its checks. |
| `src/recipe.ts` | Recipe defaults, substitution, loading, persistence, CLI parsing. |
| `src/own-settings-table.ts`, `src/own-settings.ts` | The settings that a recipe's `ownSettings` lets a resident manage; the start's part with the resident's file, what `settings--own` answers and changes, and doctor's lines. |
| `src/framework-strategy.ts`, `src/framework-agent-config.ts` | Recipe → memory strategy / agent config. |
| `src/extensions.ts`, `src/workspace-mounts.ts`, `src/retrieval-config.ts`, `src/agent-name.ts` | Recipe helpers shared by runtime and validation. |
| `src/mcpl-config.ts` | Server registry, agent overlay, child env. |
| `src/session-manager.ts`, `src/synesthete.ts` | Sessions; auto-naming (after the third user message). |
| `src/session-start.ts`, `src/session-layout.ts` | First session and selected store at start; layout checks shared with audit and preflight. |
| `src/session-reselect.ts`, `src/session-probe.ts` | A start with a sole store and no index: the read-only probe, and the selection. |
| `src/logging-adapter.ts`, `src/logging-bedrock-adapter.ts`, `src/logging-provider-wrapper.ts` | Wire logging per provider. |
| `src/codex-subscription-adapter.ts` | ChatGPT-subscription transport. |
| `src/call-ledger.ts`, `src/call-pricing.ts`, `src/quota-meter.ts` | Cost, cache verdicts, subscription quota. |
| `src/gate-telemetry.ts`, `src/cache-keepalive-log.ts` | Gateway headers; keepalive logging. |
| `src/tui.ts`, `src/commands.ts` | Terminal UI; slash commands. |
| `src/headless.ts` | Headless runtime. |
| `src/state/` | Agent-tree reducer and per-child aggregator. |
| `src/web/` | WebUI wire protocol and the shared panel layer. |
| `src/modules/` | Host modules (table above), plus WebUI pages and retrieval traces. |
| `src/strategies/frontdesk-strategy.ts` | Channel-staffing memory strategy. |
| `web/src/` | The WebUI SPA. |
| `test/` | ~95 Bun test files: recipe validation, fleet/headless, WebUI protocol, providers and ledger, modules, commands, importers. |

## Runtime and dependencies

- **Bun** runs the host (OpenTUI's native core requires it; Bun also loads
  `.env`). **Node/npm** builds the WebUI in a clone (`bun run build:web`);
  the npm package carries it built.
- `@animalabs/agent-framework`, `context-manager`, `membrane` and
  `chronicle` come from npm; chronicle ships prebuilt native binaries, so no
  Rust toolchain is needed unless you build it from source. For working on the
  libraries themselves, see [`docs/DEV-ENVIRONMENT.md`](docs/DEV-ENVIRONMENT.md).
- `@opentui/core` for the terminal UI.
