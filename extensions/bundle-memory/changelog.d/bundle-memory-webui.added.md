- `modules.webui` is accepted beside Bundle Memory, with everything the Web UI can do, where it has `basicAuth`. `/puppet` gets no
  further into the memory than the agent does. The agent may not call `observers--grant`, the easy way to be talked into giving out
  a key to the conversation; the person can still write a grant into `observers.json`. What the page does to the memory's work,
  and what an agent with a shell can do, is in `pilots/README.md`, "The Web UI".
