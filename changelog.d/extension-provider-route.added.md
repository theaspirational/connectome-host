- **Extension authors:** a module factory's context carries
  `providerRoute({ provider?, model? })`, which opens a second Membrane for
  the module's own requests beside the agent's: the agent's provider with
  another model (through the agent's own adapter), or another provider the
  host holds a credential for in its environment. A route that can't be
  built is a refusal with a fixed code; nothing falls back to another
  provider or account, and the agent's own Membrane isn't touched.
