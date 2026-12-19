- **Extension authors:** `api.registerWebNotice(kind, render)` makes the Web
  UI show each ops alert of `kind` as `render` gives it: its text and data in
  place of the producer's, and whether the ops strip shows it as a row and as
  an error. A renderer that fails withholds the producer's text. Alerts of
  other kinds are shown as before.
  `registerWebNotice(kind, render, { clear: true })` gives `render` the
  kind's `-clear` alert too, so a clear whose producer attaches data the
  page shouldn't get reaches it as rendered.
