- On the Host console and in the full Web UI, `/status` now shows the selected agent's Idle Review
  cache-ttl status when its strategy provides it. The window is a Host scheduling estimate
  `[TTL - margin, TTL)`, not a measurement of the provider's TTL, which remains unknown.
