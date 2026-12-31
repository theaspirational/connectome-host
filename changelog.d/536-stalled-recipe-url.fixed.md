- **WebUI:** a fleet child whose recipe URL doesn't answer no longer keeps
  every new page blank. A page waits at most 2 seconds for the children's
  recipes, which now load side by side, and then opens without the missing
  ones. A recipe that arrives later shows on the next page load or
  reconnect. A URL that failed is tried again after 30 seconds at the
  earliest, not for each page.
- A recipe URL, or a system prompt URL, that stalls now fails the load after
  30 seconds with an error that names the URL.
