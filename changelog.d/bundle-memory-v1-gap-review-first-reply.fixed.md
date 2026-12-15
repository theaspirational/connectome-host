`nativeReview.v1GapReview`: a late Review whose first reply named a concept ID with a file extension
(`notes/example.md`) ended as `failed (pass-failed)` with nothing to tell the cause by. The late protocol
now states what a concept ID is and that a first lookup carries `queries` only; a reply the Host refuses
before it read or wrote anything for it (a refused decision, a lookup over the read calls left, a final
decision before any search) is answered once with a fixed text and decided again; and every failure of a
late pass carries a fixed label (`late-invalid-decision-path-refused/shows-extension`, ...), with the
correction it used. The path check is unchanged, and no ID, query or text is part of a label.
