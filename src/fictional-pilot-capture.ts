import type { ProviderRequest, ProviderResponse } from '@animalabs/membrane';
import { preparePilotTmpfsFile } from './pilot-review-scratch.js';
import { PILOT_HTML_STYLE } from './screened-pilot-html.js';

const ROW_LIMIT = { Ordinary: 24, 'Native Review': 8 } as const;
const MAX_PROJECTED_BYTES = 512 * 1024;
const MAX_HTML_BYTES = 2 * 1024 * 1024;
const MAX_NODES = 24_000;
type Lane = keyof typeof ROW_LIMIT;
type Call = 'complete' | 'stream';
type Json = null | boolean | string | number | Json[] | { [key: string]: Json };
type Block = { type: 'text'; text: string } | { type: 'tool_use'; id: string; name: string; input: Json }
  | { type: 'tool_result'; tool_use_id: string; is_error?: boolean; content: Content };
type Content = string | Block[];
interface Tool { name: string; description?: string; input_schema: Json }
interface Request {
  system?: Content;
  tools?: Tool[];
  messages: { role: string; content: Content }[];
}
interface Row {
  lane: Lane;
  call: Call;
  request: Request;
  terminal?: { providerStopReason: string; content: Content };
}

function unsupported(): never { throw new Error('Unsupported fictional Pilot capture shape'); }

function record(value: unknown): object {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return unsupported();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return unsupported();
  return value;
}

function own(value: object, key: string | number): unknown {
  const d = Object.getOwnPropertyDescriptor(value, key);
  if (d && (!d.enumerable || !Object.hasOwn(d, 'value'))) return unsupported();
  return d?.value;
}

// The only recursive arbitrary-key JSON is under the actual tool schema/input
// fields. Refuse obvious protected structured values rather than making holes
// in those objects. This is not a filter for secrets embedded in visible prose.
const protectedKey = /^(?:env|environment|headers?|authorization|cookie|credentials?|password|secret|api[_-]?key|(?:access|refresh|auth)[_-]?token|signatures?|thinking|redacted[_-]?thinking|reasoning|raw(?:item|request|response)|provider[_-]?events)$/i;

class Projection {
  private bytes = MAX_PROJECTED_BYTES;
  private nodes = MAX_NODES;

  private node() {
    if (--this.nodes < 0 || (this.bytes -= 8) < 0) unsupported();
  }

  private text(value: unknown): string {
    if (typeof value !== 'string' || value.length > this.bytes || /[\0\uD800-\uDFFF]/u.test(value)) return unsupported();
    this.bytes -= Buffer.byteLength(JSON.stringify(value));
    if (this.bytes < 0) unsupported();
    return value;
  }

  private list<T>(value: unknown, map: (entry: unknown) => T): T[] {
    this.node();
    if (!Array.isArray(value) || value.length > this.nodes) return unsupported();
    const out: T[] = [];
    for (let i = 0; i < value.length; i++) out.push(map(own(value, i)));
    return out;
  }

  private json(value: unknown, depth = 0): Json {
    this.node();
    if (depth > 24) return unsupported();
    if (typeof value === 'string') return this.text(value);
    if (value === null || typeof value === 'boolean') return value;
    if (typeof value === 'number' && Number.isFinite(value)) {
      this.text(JSON.stringify(value)); // account for large numeric representations
      return value;
    }
    if (Array.isArray(value)) return this.list(value, v => this.json(v, depth + 1));
    const src = record(value);
    if (typeof own(src, 'toJSON') === 'function') return unsupported();
    const dst: Record<string, Json> = Object.create(null);
    for (const key in src) {
      if (!Object.hasOwn(src, key)) continue;
      const name = this.text(key);
      if (protectedKey.test(name)) return unsupported();
      dst[name] = this.json(own(src, key), depth + 1);
    }
    return dst;
  }

  private content(value: unknown, mode: 'message' | 'text' | 'output'): Content {
    if (typeof value === 'string') return this.text(value);
    const blocks = this.list(value, entry => {
      this.node();
      const b = record(entry);
      switch (own(b, 'type')) {
        case 'thinking':
        case 'redacted_thinking':
          return undefined; // never traverse protected carriers
        case 'text':
          if (own(b, 'rawItem') !== undefined || own(b, 'citations') != null) return unsupported();
          return { type: 'text', text: this.text(own(b, 'text')) } satisfies Block;
        case 'tool_use':
          if (mode === 'text' || own(b, 'unparseableInput') !== undefined) return unsupported();
          return { type: 'tool_use', id: this.text(own(b, 'id')), name: this.text(own(b, 'name')),
            input: this.json(record(own(b, 'input'))) } satisfies Block;
        case 'tool_result': {
          if (mode !== 'message') return unsupported();
          const is_error = own(b, 'is_error');
          if (is_error !== undefined && typeof is_error !== 'boolean') return unsupported();
          return { type: 'tool_result', tool_use_id: this.text(own(b, 'tool_use_id')),
            content: this.content(own(b, 'content'), 'text'),
            ...(is_error !== undefined ? { is_error } : {}) } satisfies Block;
        }
        default:
          return unsupported(); // media, server tools and newer shapes are outside this profile
      }
    });
    return blocks.filter((b): b is Block => b !== undefined);
  }

  request(value: ProviderRequest): Request {
    const req = record(value);
    const extra = own(req, 'extra');
    // Normalized messages and prompt are ignored by the Anthropic adapter.
    // Do not let provider params silently replace projected prompt fields.
    if (extra !== undefined) {
      const params = record(extra);
      for (const key in params) {
        if (Object.hasOwn(params, key) &&
            !['normalizedMessages', 'prompt', 'thinking', 'output_config'].includes(key)) return unsupported();
      }
      const config = own(params, 'output_config');
      if (config !== undefined && own(record(config), 'format') !== undefined) return unsupported();
    }
    const tools = own(req, 'tools');
    const system = own(req, 'system');
    return {
      ...(tools === undefined ? {} : { tools: this.list(tools, entry => {
        this.node();
        const tool = record(entry);
        const description = own(tool, 'description');
        return { name: this.text(own(tool, 'name')),
          ...(description !== undefined ? { description: this.text(description) } : {}),
          input_schema: this.json(record(own(tool, 'input_schema'))) };
      }) }),
      ...(system === undefined ? {} : { system: this.content(system, 'text') }),
      messages: this.list(own(req, 'messages'), entry => {
        this.node();
        const message = record(entry);
        const role = own(message, 'role');
        if (role !== 'user' && role !== 'assistant' && role !== 'system') return unsupported();
        return { role, content: this.content(own(message, 'content'), 'message') };
      }),
    };
  }

  terminal(value: ProviderResponse): NonNullable<Row['terminal']> {
    const res = record(value);
    const stop = own(res, 'providerStopReason');
    if (stop !== 'end_turn' && stop !== 'tool_use' && stop !== 'stop_sequence') return unsupported();
    return { providerStopReason: stop, content: this.content(own(res, 'content'), 'output') };
  }
}

const escape = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('\r', '&#13;');
const visible = (s: string) => `<pre class="visible"><code>${escape(s)}</code></pre>`;
const jsonHtml = (value: unknown) => '<pre>' + escape(JSON.stringify(value, null, 2)) + '</pre>';
const contentHtml = (value: Content): string => typeof value === 'string' ? visible(value)
  : value.map(block => block.type === 'text' ? visible(block.text)
    : block.type === 'tool_result'
      ? `<details open><summary>Tool result</summary>${jsonHtml({ type: block.type, tool_use_id: block.tool_use_id,
          ...(block.is_error !== undefined ? { is_error: block.is_error } : {}) })}${contentHtml(block.content)}</details>`
      : `<details open><summary>Tool invocation</summary>${jsonHtml(block)}</details>`).join('');

function render(rows: Row[]): string {
  const title = (row: Pick<Row, 'lane' | 'call'>) => `${row.lane} (${row.call})`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-pilot-local'; base-uri 'none'; form-action 'none'">
<title>Private fictional Pilot calls</title><style nonce="pilot-local">${PILOT_HTML_STYLE}</style></head><body>
<h1>Private fictional Pilot calls</h1>
<p><strong>Request layer:</strong> formatted Host adapter entrance (pre-adapter/SDK), not network bytes, provider rendering, or delivery.
Tools → System → Messages is display order; observed array order is preserved.</p>
<p>Visible content is not redacted. Inspect locally before any private handoff. Hidden/opaque reasoning, signatures,
credentials and connection envelopes are outside the projection. No fields are reconstructed.</p>
<p>Ordinary output is from the adapter return, not whole-stream proof. Native Review output passed the private reader's terminal match.
Neither proves a Review decision was applied, a Git write, or frontier credit.</p>
<nav aria-label="Calls"><ul>${rows.map((row, i) => `<li><a href="#call-${i + 1}">${i + 1}. ${title(row)}</a></li>`).join('')}</ul></nav>
${rows.map(({ request, terminal, ...row }, i) => `<section id="call-${i + 1}"><h2>${i + 1}. ${title(row)}</h2>
${request.tools === undefined ? '' : '<h3>Tools</h3>' + request.tools.map(tool => `<h4>${escape(tool.name)}</h4>
${tool.description === undefined ? '' : visible(tool.description)}
<details><summary>Input schema</summary>${jsonHtml(tool.input_schema)}</details>`).join('')}
${request.system === undefined ? '' : '<h3>System</h3>' + contentHtml(request.system)}
<h3>Messages</h3>${request.messages.map(m => `<div class="message"><h4>${m.role}</h4>${contentHtml(m.content)}</div>`).join('')}
<h3>Visible output</h3>${contentHtml(terminal!.content)}
<p>${row.lane === 'Native Review' ? 'Private reader matched terminal' : 'Adapter returned'} · Provider stop: ${terminal!.providerStopReason} · Effects: unknown</p>
</section>`).join('\n')}
</body></html>\n`;
}

/** Observation only. No partial file on a failed/pending call or limit. */
export class FictionalPilotCapture {
  private readonly rows: Row[] = [];
  private readonly count = { Ordinary: 0, 'Native Review': 0 };
  private readonly projection = new Projection();
  private failed = false;

  invalidate() {
    this.failed = true;
    this.rows.length = 0;
  }

  start(lane: Lane, call: Call, request: ProviderRequest): ((response?: ProviderResponse) => void) | undefined {
    if (this.failed) return;
    try {
      if (++this.count[lane] > ROW_LIMIT[lane]) return unsupported();
      const row: Row = { lane, call, request: this.projection.request(request) };
      this.rows.push(row);
      return response => {
        if (this.failed) return;
        try {
          if (!response || row.terminal) return unsupported();
          row.terminal = this.projection.terminal(response);
          const c = row.terminal.content;
          if (lane === 'Native Review' && !(typeof c === 'string' ? c.length :
            c.some(b => b.type === 'text' && b.text.length))) return unsupported();
        } catch { this.invalidate(); }
      };
    } catch { this.invalidate(); }
  }

  html(): string | undefined {
    if (this.failed || !this.count.Ordinary || !this.count['Native Review'] ||
        this.rows.some(row => !row.terminal)) return undefined;
    const html = render(this.rows);
    return Buffer.byteLength(html) <= MAX_HTML_BYTES ? html : undefined;
  }
}

export function attachFictionalPilotCapture(path: string): FictionalPilotCapture | undefined {
  try {
    const save = preparePilotTmpfsFile(path);
    const capture = new FictionalPilotCapture();
    process.once('exit', code => {
      try {
        const html = code === 0 ? capture.html() : undefined;
        if (html === undefined) {
          console.error('Fictional Pilot capture incomplete, unsupported, or over limit; no HTML saved.');
          return;
        }
        save(html);
      } catch { console.error('Fictional Pilot capture could not save a new private tmpfs file.'); }
    });
    return capture;
  } catch {
    console.error('Fictional Pilot capture disabled: requires a new absolute path in an owned 0700 Linux tmpfs directory.');
    return undefined;
  }
}
