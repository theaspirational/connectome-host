- Direct Unix operators can list agent-framework's saved provider waits and release exactly one, naming its agent,
  model and the deadline the listing showed (`provider-wait-request`, `scripts/provider-wait-ipc.mjs`). It needs no
  inference, so it works while the agent's model is held. No every-model or every-agent form, and no WebUI, HTTP,
  MCPL, slash-command or model-tool route. `released` reports what agent-framework lifted, not that inference
  recovered.
