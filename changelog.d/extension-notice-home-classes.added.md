- **Extension authors:** `api.registerNoticeHomeClass(kind, homeClass)` makes
  the service home (`modules.notices.home`) tell each ops alert of `kind` as
  the class says: under the class's own name, as an incident tracked until the
  class's clear on `<kind>-clear` or as an announcement posted once, with fixed
  text the class builds from a typed detail kept on the journal record. An
  alert the class doesn't claim, and alerts of every other kind, are told as
  before.
