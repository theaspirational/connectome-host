- `subscriptionGc`'s auto-close notice and `channel-mode--set_channel_mode`'s
  text no longer tell the agent that closing a channel stops its ordinary
  messages, or that opening it brings them. That depends on the channel's MCPL
  server: discord-mcpl's delivery follows open and close, and slack-mcpl's
  follows its own subscriptions. The two settings' docs now say that they limit
  what reaches the agent only on a server of the first kind. What the modules
  do is unchanged (#285).
  - **Prompt cache:** the `set_channel_mode` tool description changes, so each
    resident whose requests carry that tool and use prompt caching rewrites its
    prompt cache in full once, on its first such request after the update.
