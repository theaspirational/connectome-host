- Non-itinerary Native Memory Review can now update one existing `core/`
  concept (in addition to one `notes/` create or update) through the same
  private Read-Before-Write protocol: the target must be fully read via
  `okfy_show` in the same pass and match the confirmed core, the write needs a
  confirmed OKFy direct receipt and matching core snapshot, and the updated
  core reaches ordinary turns only when the staged generation activates at a
  safe reviewed rollover. Core creates, `dna/`, other paths and DNA-bearing
  core bodies stay refused; ordinary memory tools gain no write authority.
