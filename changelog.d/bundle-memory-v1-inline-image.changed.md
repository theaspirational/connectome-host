- **bundle-memory, v1 window: a row holding an inline image is reviewed
  and credited with the window.** Review could not project an `image`
  block, so credit stopped before the first row that held one. With
  `v1AutoStart` a window is sent and credited whole or not at all, so one
  image anywhere in the window left the whole window unreviewed.

  Now, with `nativeReview.v1Window`, an `image` block is eligible in one
  form only: inline bytes (`source.type: "base64"` with non-empty `data`
  and an optional media type) and no other member. The native pass reads
  the image in the request itself, where the resident's own request has it;
  the Host does not quote it, and the Review instruction names the span
  without it.

  Eligible is not credited, and a round that cannot be credited for its
  images is not sent. Two checks, in order:
  - Before the send, private Review rounds only: a request guard compares
    the request the formatter was given with the messages it built. Every
    inline image must stand there as an image part with the same bytes, in
    one of two positions and nowhere else: a direct member of a built
    message's `content`, as the Messages form (`type: "image"`, the bytes
    in `source.data`) or the Responses form (`type: "input_image"`, the
    bytes at the end of a base64 `data:` URL in `image_url`). The same
    bytes in a tool call's arguments, a tool result, metadata or the
    formatter's own input kept beside the built messages do not count.
    Where the formatter put a text note in an image's place (bytes it does
    not send as an image: HEIC, SVG, a file under a wrong label), or an
    image was taken out or replaced by then, the round is refused and no
    request is made. The pass fails as `round-failed`, detail
    `image-not-carried`, cause `no-wrapper-call`. The Host holds no rule of
    its own about which bytes are an image: it reads the formatter's result.
    An ordinary request is never read or refused by this guard, and goes out
    with the note as before.
  - At credit, unchanged: the compile holds the stored block, the assembled
    request carries that same block, and membrane reports the message as
    sent unaltered. This still withholds the credit of a round whose image
    was changed after the guard ran (`fidelity-unknown`) or that an
    adapter reported altered (`altered`).

  Request guards registered through `registerRequestGuard` now receive the
  request the formatter was given as a second argument; a guard that takes
  one argument is unaffected.

  Still not eligible, in any window: an image with a URL source, with
  `sourceUrl`, a raw form or any other member; an image inside a tool
  result; a document, audio or video block; a row with `bodyGroupId` or
  `openaiResponsesItems` metadata. Outside the v1 window (the legacy
  Review, which quotes rows as text, and the bounded native lane) an image
  row is not eligible, as before.
