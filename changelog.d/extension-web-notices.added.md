- **Extension authors:** `api.registerWebNotice(kind, render)` makes the Web
  UI show each ops alert of `kind` as `render` gives it: its text and data in
  place of the producer's, and whether the ops strip shows it as a row and as
  an error. A renderer that fails withholds the producer's text. Alerts of
  other kinds are shown as before.
