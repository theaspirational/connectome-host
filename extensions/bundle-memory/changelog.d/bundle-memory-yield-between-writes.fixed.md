Bundle memory: when an ordinary turn takes priority between two writes of a Memory Review plan and every
confirmed write of that plan so far was a note, the pass now yields like it does before its first write
instead of saving an `incomplete-plan` stop. The confirmed notes are kept, the later writes of that plan are
not sent, nothing is credited, and the next pass reviews the window again. A stop is still saved for an
unknown write outcome, for a gate refusal that is not a withdrawal, and whenever a confirmed write changed
`core/`.
