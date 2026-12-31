- Web UI: the usage panel no longer takes the chat's whole width in a laptop
  window. The chat keeps at least 24rem (384 px at the default font size)
  beside it, and the panel shrinks. With the default sidebar, below a window
  of about 1152 px, where the panel would get less than that too, it covers
  the chat until closed, and the sidebar stays usable. The stream and branches
  panels do the same below about 1024 px, where they left the chat under
  256 px, and none at 768 px. Opening a child's chat, a dry run or an update
  from the sidebar closes a panel that covers the chat.
