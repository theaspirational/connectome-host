# An agent that changes its own code

`modules.ownCode: { on: true }` gives the agent the tool `own-code--change` and a copy of the code that it runs on. It is off by
default. `alone: true` takes the person's yes away, and is off too.

## What happens to a change

1. **Copy.** `copy` puts the released `src/` and `extensions/` of the host, and `src/` of agent-framework and context-manager, into
   `<own-code folder>/source`. An agent with a workspace has that folder as the mount `own-code`. An agent with a shell can edit it too.
2. **Submit.** `submit` seals the copy: a build under `releases/own-<digest>` that the tool never changes again. It is refused
   when nothing differs, when a changed file isn't plain UTF-8 text, when it touches a part that stays as released
   (below), or when the program doesn't fit together (`bun build` over the host and the recipe's extensions, with macros off).
   Nothing of the build has run up to here.
3. **Yes.** The build waits. The person looks at the diff, which is made from the two programs themselves with control
   characters spelled out, and answers in the installer's command (`src/own-code/cli.ts`). With `alone`, nobody is asked, and the
   agent may restart into five builds a day.
4. **Stand-in start.** The build loads the recipe's extensions, starts on an empty folder with a stand-in model, answers one
   message and stops. It gets none of the host's environment.
5. **Switch.** At the next quiet moment the host stops, and the next start switches as an update of the host does: a copy of the
   conversation's data, a trial, and a commit once the build is ready. A build that ends before that falls back to the released
   program, or to the build that the agent had kept before it, with the data as it was.
6. **Keep.** The agent gets a turn on the new build, and calls `keep` once it has tried it.

## The way back

Each start goes through `src/own-code/start.ts` of the **released** program, which decides what runs. The released program starts again,
with the conversation as it is, when

- the build ended by itself before the agent called `keep`, or three times in a row within 30 minutes after that;
- the agent hasn't called `keep` within 15 minutes of a start. A process of the released program stands beside the host and ends it, should it hang;
- the agent (`back`) or the person asks;
- a new release is installed. The change stays: `copy` with `carry` merges it into the new code, and it needs a new yes;
- the build's files aren't those that were sealed;
- `modules.ownCode` is turned off.

The agent is told why, and gets a turn for it where the host went back by itself.

These parts are the same in every build: `src/own-code/`, `src/update/`, `src/backup/`, `src/cli/`, the tool itself, and the files that
the start, its watcher and the person's command load (`KEPT_PARTS` in `src/own-code/store.ts`). The way back never runs from a build
anyway.

## What it doesn't protect from

The yes and the way back are for mistakes, and for an agent that was talked into something. They are no boundary against a program that
runs with the host's account, and an agent with a shell or with connectors of its own can start one: it could write the same files
that the person's command writes. A build runs with the host's keys and everything else that the host has, so read a change before you
say yes.

## For an installer

Start the host with

```
bun <flags> <app>/src/own-code/start.ts <on|off> <own-code folder> <recipe> --headless
```

in place of `<app>/src/index.ts`, under a service that starts it again after every end but status 0. `DATA_DIR` names the data, as
ever. The folder is the agent's alone, outside the data and outside `<app>`. `off` starts the released program and settles what was left;
it is needed only where the folder exists. `CONNECTOME_OWN_CODE_COMMAND` is the command that the person types, which the agent tells them.
For that command, run `<app>/src/own-code/cli.ts <own-code folder> show|approve <build>|refuse <build>|back`.

In an install that updates itself (`docs/DEPLOYMENTS.md`, "Updating an install"), nothing more is needed: the service runs the
install's `start.js`, and the launcher, once it has decided which release starts, hands over to `start.ts` of that release where its
recipe, a plain JSON file, has `modules.ownCode.on`, or where the folder is there already. The folder is `<install root>/own-code`. An
update is then the install's own, whichever program runs: the switch to another release copies the data, and the agent's build gives
way to the new release as it starts. Going back to the release before starts that one as released too.
