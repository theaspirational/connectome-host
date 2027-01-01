- An install may hold a recipe for each release, as `<install root>/recipes/<version>.json`. A release that has one starts with it in
  place of the recipe that the service names, so an installer that changes the recipe with the release has both change, fall back and go
  back together. `connectome doctor` reads the same one.
- `bun <install root>/start.js --switch <version>` asks the next start to switch to an installed, newer release, for an installer whose
  host doesn't stay up to be asked itself.
- An agent that may change its own code (`modules.ownCode`) does so in an install that updates itself too.
