- Bundle Memory prices a request at context-manager's own price. The Host's
  separate character rates for Responses requests are gone: system text, tool
  declarations and message blocks cost what context-manager's store gives
  them, on every provider. A message no longer counts the JSON that frames it,
  and an inline image costs context-manager's flat image price instead of its
  base64 text. Content the store gives no price for (a block type it does not
  know, a provider item carried as empty text) is priced as the text of its
  JSON, never as nothing; a tool result whose content is a bare object costs
  what context-manager gives a text result holding its JSON. With
  `v1AutoStart`, a request that opens with the last ordinary request, whole and unchanged, is measured as the input the
  provider reported for that one plus context-manager's price of the messages
  after it, for admission, for the Review start and for a Review's rounds. The
  model, settings, system text, tools in order and every message are compared;
  where any of it differs or can't be told (a restart, another window, an
  edited row, no reported usage, a provider whose adapter doesn't declare how
  it counts cached tokens), the whole request is priced. Before, the reading
  was used for any later request of the same window. On a Claude route this
  means that after a turn that called a tool, the next start and any Review
  before it are measured wholly at context-manager's price, until a turn is
  answered without a tool call: the messages of a tool loop's later calls are
  not shown to the Host, so their reported input is not used. What is sent, the
  reserves and the limits are unchanged.
