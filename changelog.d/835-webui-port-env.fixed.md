- `modules.webui.port` takes a `${VAR}` reference, such as
  `"${WEBUI_PORT:-7340}"`, so the Web UI's port can come from `.env` (#835).
  The load refused one, since what a reference gives is a string. The value must
  be digits alone, from 0 to 65535, with no leading zero; the load refuses
  anything else, naming the key.
