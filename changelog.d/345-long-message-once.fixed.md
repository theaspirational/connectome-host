- A long message shows once in the host's Web UI chat as it comes in, not only
  after a reload (#345). Over 64 KiB, the page took the host's shortened copy
  for another message and kept its own row beside it. And where the strategy
  stores a long message in parts, as the default one does from about 24,000
  characters, each part came in as a row of its own.
- An image in a message that is stored in parts shows in the Web UI chat after
  a reload too, where only its type was named.
