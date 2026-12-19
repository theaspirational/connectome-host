- **bundle-memory:** a Review search hit now carries `bytes` (the page's size),
  `verifiedAt` and `expires` when the OKFy query reports them (OKFy's
  `okfy_query` page facts), so a Review can tell a long or stale page before
  opening it. An OKFy that does not report them gives the same hits as before.
