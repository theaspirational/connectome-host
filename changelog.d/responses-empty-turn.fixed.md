- On Codex and OpenAI Responses, a streamed turn that ends with only whitespace,
  reasoning or no output after user input now reports `empty_response` to the
  framework instead of storing a blank answer, with the provider's usage kept on
  its error record in the call log. When nothing was streamed and the provider's
  own payload is empty, the host wakes the agent once with a short notice
  (`host-empty-response-wake`) to continue the pending request; a second blank
  ends the turn. Visible partial output is never replayed, and a tool result can
  still end the exchange silently.
