- On the `frontdesk` strategy, a message that arrives during a tool call, from
  a server that doesn't attribute its messages itself, now reaches the agent
  with the strategy's provenance header (channel, topic, author, time, id) at
  once. It was injected without the header, so the agent saw who wrote it and
  where only from its next turn, and that turn's request differed there from
  what the live stream carried (#423).
