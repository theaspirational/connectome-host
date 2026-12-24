- **All operators:** use one writer per data directory on a local filesystem
  supporting atomic rename and file and directory fsync. Stop the Host
  before importing. With the Host stopped, make sure `sessions.json`, if
  present, is a private writable regular file with ordinary permission bits
  and the same owner and group as a new file in that directory. Replace
  symlinks (even dangling ones) or hard links with a verified private copy.
  The v1 format and existing rwx bits are unchanged; ACLs and extended
  attributes don't carry over. Saves now replace the index atomically.
  After a directory sync error the Host checks and republishes only matching
  bytes. If selection fails after the running agent stops, the Host exits
  nonzero. Fix persistent storage faults before restarting. An interrupted
  `/session new` can leave a new entry without switching to it.
