- Nothing in the agent's overlay (`mcpl-servers.agent.json`) stops a start any more. An entry that can't be used is left out, the
  recipe's server of that id loads instead, and the agent is told why. With a file that isn't JSON the host starts with the recipe's
  servers, and the agent's next deploy sets the file aside and starts a new one. Before, such a file kept the host down until someone
  repaired it. The file is now written whole or not at all.
