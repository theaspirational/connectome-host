- `modules.webui` is accepted beside Bundle Memory, with everything the Web UI can do. `/puppet` gets no further into the memory
  than the agent does. The agent may not call `observers--grant`, so nothing that it reads can talk it into giving out a key to the
  conversation; the person can still write a grant into `observers.json`. What the page does to the memory's work is in
  `pilots/README.md`, "The Web UI".
