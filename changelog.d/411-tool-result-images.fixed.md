- **WebUI:** in the host's own chat, an opened tool call shows the images that
  the transcript carries in its result, below the result's text. Before, the
  chat could hide them with the result's row. A fleet child's chat still shows
  only the text there. A result stored as text alone, as agent-framework 0.38
  stores `read_image`'s, still shows its placeholder.
- **WebUI:** after a session switch, the host's own chat no longer shows an
  image of the earlier session in place of one with the same message id.
