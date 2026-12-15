Bundle memory: when the store explicitly refuses a later write of a Memory Review plan and every earlier
confirmed write of that plan was a note, the pass now ends as an ordinary refused write instead of a saved
`incomplete-plan` stop. The confirmed notes are kept, nothing is credited, and the next pass reviews the window
again. A stop is still saved for an unknown write outcome and whenever a confirmed write changed `core/`.
