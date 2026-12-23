- **Operators using links at `sessions.json`:** the Host now refuses a
  symlink (even dangling) or multiply linked file there. With the Host
  stopped, put the verified index there as a private, writable regular
  file owned like a new file in the data directory. The format is unchanged.
  Saves now replace the index atomically, so interrupting a session switch
  can't leave a partial index. If the replacement is visible but its
  durability is uncertain, stop and inspect the index before restarting.
