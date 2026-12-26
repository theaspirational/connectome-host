- An extension can keep the memory of each session apart (`ExtensionApi.registerSessionMemory`): `/session new` has it make
  a new memory, `sessions.json` names it in the session's entry (`memory`), and the choice of a session is the choice of its
  memory, in one save. `/session` says which folder is in use, `/session switch` goes back to a session's own, and
  `/session delete` leaves it and says where it is. An entry without the field uses the recipe's memory, as before. While the
  selected session has a memory of its own, `sessions.json` says `version: 2`, so that an older Host refuses it instead of
  opening the conversation over another memory; after `/session switch` to an older session it is 1 again.
