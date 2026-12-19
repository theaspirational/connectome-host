/**
 * Ops alerts of a kind a recipe extension registered (extensions.ts
 * registerWebNotice): the Web UI shows them as the extension renders them,
 * in place of the text and data their producer attached.
 */

/** An `ops:alert` trace as its producer sent it. */
export interface OpsAlertView {
  kind: string;
  agentName: string;
  message: string;
  data?: Record<string, unknown>;
}

/** How the Web UI's ops strip shows an alert, beside its text. */
export interface OpsAlertDisplay {
  /** 'error': an error row; otherwise a warning row (a kind the strip
   *  already knows as hard-down stays an error row). */
  tone?: 'error';
  /** false: not a row of the ops strip; the alert reaches the trace view alone. */
  strip?: false;
}

/** What clients get of one alert. */
export interface WebNotice extends OpsAlertDisplay {
  /** The row's text. */
  message: string;
  /** What clients get as the alert's data; none when left out. */
  data?: Record<string, unknown>;
}

/** The notice for `alert`, or null to show it as its producer sent it. Must
 *  not change `alert`. */
export type WebNoticeRenderer = (alert: OpsAlertView) => WebNotice | null;

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

/**
 * `event` as clients get it: an `ops:alert` of a registered kind with its
 * producer's message and data replaced by the renderer's notice, and its
 * display (`display`) set; any other event as given. A renderer that throws
 * or returns something else withholds the producer's text, since a kind is
 * registered to keep that text from clients: the row then says only that the
 * alert could not be shown.
 */
export function withWebNotice<E extends { type: string; [k: string]: unknown }>(
  event: E,
  notices: ReadonlyMap<string, WebNoticeRenderer> | undefined,
  log: (line: string) => void = (line) => console.error(line),
): E {
  if (event.type !== 'ops:alert' || !notices || typeof event.kind !== 'string') return event;
  const render = notices.get(event.kind);
  if (!render) return event;
  const { message: _message, data: _data, display: _display, ...rest } = event;
  let notice: WebNotice | null;
  try {
    notice = render({
      kind: event.kind,
      agentName: typeof event.agentName === 'string' ? event.agentName : '',
      message: typeof event.message === 'string' ? event.message : '',
      ...(record(event.data) ? { data: structuredClone(record(event.data)!) } : {}),
    });
    if (notice !== null && (typeof notice !== 'object' || typeof notice.message !== 'string' ||
        (notice.data !== undefined && !record(notice.data)))) {
      throw new Error('it returned something other than a notice or null');
    }
  } catch (err) {
    log(`[webui] the web notice for ops alert kind "${event.kind}" failed: ${err instanceof Error ? err.message : String(err)}`);
    return { ...rest, message: `An alert of kind ${event.kind} could not be shown here; see the host's log.` } as unknown as E;
  }
  if (notice === null) return event;
  const display: OpsAlertDisplay = {
    ...(notice.tone === 'error' ? { tone: 'error' as const } : {}),
    ...(notice.strip === false ? { strip: false as const } : {}),
  };
  return {
    ...rest,
    message: notice.message,
    ...(notice.data !== undefined ? { data: notice.data } : {}),
    ...(Object.keys(display).length > 0 ? { display } : {}),
  } as unknown as E;
}

/** An alert's display as a client reads it from the trace (`withWebNotice`). */
export function opsAlertDisplay(event: { [k: string]: unknown }): OpsAlertDisplay {
  const display = record(event.display);
  return {
    ...(display?.tone === 'error' ? { tone: 'error' as const } : {}),
    ...(display?.strip === false ? { strip: false as const } : {}),
  };
}
