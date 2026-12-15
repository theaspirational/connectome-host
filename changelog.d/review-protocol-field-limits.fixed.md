- **bundle-memory, Read-Before-Write Review: the protocol states the
  decision parser's field limits.** A live native pass spent its only
  correction on `invalid-decision-field-invalid`, because no limit the
  parser enforces was stated in the prompt. The Read-Before-Write protocol
  (native and legacy) now has one "Field limits" line, just before the loop
  budget. It is built from the parser's own constants:
  - `summary` at most 1000 characters;
  - `candidates` at most 32 non-empty entries of at most 300 characters each;
  - each query `text` non-empty and at most 500 characters;
  - an update's optional `rationale` at most 500 characters;
  - an update's `content` at most 262144 bytes (UTF-8).

  The limits themselves, the decision schema and the refusal codes are
  unchanged. The ordinary request prefix is unchanged too: the line is in
  the private Review prompt only.
