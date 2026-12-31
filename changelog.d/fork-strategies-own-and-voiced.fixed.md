- A conversation's fork and a reader fork (`subconscious.reader: "forks"`) voice
  summaries by the name the agent runs under also when the recipe sets no
  `agent.name` (#806). They voiced them as "Claude", so a reader fork read the
  agent's memories as another speaker's.
- **Extension authors:** a strategy factory that returns one instance to every
  call can no longer give a conversation's fork or a reader fork the agent's
  own strategy, which stopped the agent's compression without an error (#807).
  The fork isn't started and the host logs why, so a message that would open a
  conversation gets no answer until the factory is fixed. Build a new instance
  for each call, as `StrategyFactory` asks; a factory that does needs no change.
