// Deliberately not a redactor or raw call logger. In this disposable profile,
// only preapproved literals within typed visible text fields can leave a call.
import {
  closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import type { ProviderRequest, ProviderResponse } from '@animalabs/membrane';
import { GATE_VIOLATIONS } from './private-messages-gate.js';

const WITHHELD = '[withheld]';
const UNSEEN = '[not observed]';
const LIMIT = 24;
const ROW_LIMIT = { Ordinary: 24, 'Native Review': 8 } as const;
const MAX_SCAN = 64 * 1024;
const MAX_VISIBLE_PER_CALL = 12 * 1024;
const MAX_MANIFEST_BYTES = 32 * 1024;
const MAX_LITERAL_LENGTH = 4096;
const BLOCKS = ['text', 'image', 'document', 'tool_use', 'tool_result', 'thinking',
  'redacted_thinking', 'server_tool_use', 'web_search_tool_result'] as const;
const STOPS = ['end_turn', 'tool_use', 'max_tokens', 'stop_sequence', 'refusal', 'pause_turn'] as const;
const TOOLS = ['zulip--send_message', 'zulip--get_channel_history', 'zulip--list_streams',
  'memory--okfy_query', 'memory--okfy_show', 'memory--okfy_write'] as const;
const PRIVATE_FAILURE_REASONS = [
  ...GATE_VIOLATIONS, 'missing-completion', 'completion-mismatch', 'adapter-error',
] as const;
export type PrivateFailureReason = typeof PRIVATE_FAILURE_REASONS[number];

const SURFACES = ['system', 'user', 'assistant', 'reviewUser', 'ordinaryOutput', 'reviewOutput',
  'toolName', 'toolDescription', 'schemaName', 'schemaText'] as const;
type Surface = typeof SURFACES[number];
type Manifest = Partial<Record<Surface, readonly string[]>>;
type Shape = string | number | boolean | { [key: string]: Shape } | Shape[];

function literal(value: unknown, allowed: readonly string[]): string {
  return value === undefined ? UNSEEN : allowed.find(word => word === value) ?? WITHHELD;
}

/** Read own data fields, not accessors or inherited properties. */
function field(value: unknown, key: string | number): unknown {
  return value !== null && typeof value === 'object'
    ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined;
}

function ordered(value: unknown, project: (v: unknown) => Shape, tail = false): Shape {
  if (!Array.isArray(value)) return value === undefined ? UNSEEN : WITHHELD;
  const count = value.length;
  const shown: Shape[] = [];
  // For a long transcript keep its opening and recent messages, including
  // the private suffix when present. Keep original order and mark the gap.
  const head = tail ? LIMIT / 2 : LIMIT;
  for (let i = 0; i < Math.min(count, count > LIMIT ? head : LIMIT); i++) shown.push(project(field(value, i)));
  if (count > LIMIT) {
    shown.push('[remaining entries omitted]');
    if (tail) for (let i = count - head; i < count; i++) shown.push(project(field(value, i)));
  }
  return shown;
}

class Projection {
  private visible = MAX_VISIBLE_PER_CALL;
  private schemaNodes = 128;

  constructor(private readonly manifest: Manifest) {}

  text(value: unknown, ...surfaces: Surface[]): string {
    if (typeof value !== 'string') return value === undefined ? UNSEEN : WITHHELD;
    if (value === '') return '';
    if (value.length > MAX_SCAN) return '[text scan limit]';
    if (this.visible <= 0) return '[visible text limit]';
    // Never copy an unapproved substring, even from between two approved spans.
    // Prefer an exact block; otherwise emit matches in observed order with gaps.
    const allowed = surfaces.flatMap(surface => this.manifest[surface] ?? []);
    if (allowed.includes(value) && value.length <= this.visible) {
      this.visible -= value.length;
      return value;
    }
    // Locate at most one occurrence per preapproved literal, per text field.
    // Avoid materializing an unbounded number of matches on repeated input.
    const matches = allowed.map(word => ({ word, offset: value.indexOf(word) }))
      .filter(({ offset }) => offset >= 0)
      .sort((a, b) => a.offset - b.offset || b.word.length - a.word.length);
    let at = 0;
    let result = '';
    for (const { word, offset } of matches) {
      if (offset < at) continue;
      if (word.length > this.visible) break;
      if (offset > at) result += (result ? '\n' : '') + WITHHELD + '\n';
      result += word;
      this.visible -= word.length;
      at = offset + word.length;
    }
    return at < value.length ? result + (result ? '\n' : '') + WITHHELD : result;
  }

  toolName(value: unknown): string {
    return TOOLS.find(name => name === value) ?? literal(value, this.manifest.toolName ?? []);
  }

  content(value: unknown, ...surfaces: Surface[]): Shape {
    if (typeof value === 'string') return { text: this.text(value, ...surfaces) };
    return ordered(value, (entry): Shape => {
      const type = literal(field(entry, 'type'), BLOCKS);
      return type === 'text' ? { type, text: this.text(field(entry, 'text'), ...surfaces) }
        : { type, content: WITHHELD };
    });
  }

  schema(value: unknown, depth = 0): Shape {
    if (value === undefined) return UNSEEN;
    if (!this.schemaNodes || depth === 5) return '[schema limit]';
    this.schemaNodes--;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return WITHHELD;
    const result: Shape[] = [];
    let scanned = 0;
    const name = (v: unknown) => literal(v, this.manifest.schemaName ?? []);
    for (const key in value) {
      if (++scanned > LIMIT) { result.push('[remaining fields omitted]'); break; }
      const part = field(value, key);
      if (part === undefined) continue;
      switch (key) {
        case 'type': {
          const type = (v: unknown) => literal(v, ['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
          result.push({ type: Array.isArray(part) ? ordered(part, type) : type(part) });
          break;
        }
        case 'description':
        case 'title':
          result.push({ [key]: this.text(part, 'schemaText') });
          break;
        case 'properties': {
          const props: Shape[] = [];
          if (part && typeof part === 'object' && !Array.isArray(part)) {
            for (const key in part) {
              if (props.length === LIMIT || !this.schemaNodes) { props.push('[remaining properties omitted]'); break; }
              const property = name(key);
              props.push({ name: property, schema: property === WITHHELD ? WITHHELD : this.schema(field(part, key), depth + 1) });
            }
            result.push({ properties: props });
          } else result.push({ properties: WITHHELD });
          break;
        }
        case 'items':
          result.push({ items: this.schema(part, depth + 1) });
          break;
        case 'required':
          result.push({ required: ordered(part, name) });
          break;
        case 'enum':
          result.push({ enum: ordered(part, v => this.text(v, 'schemaText')) });
          break;
        case 'additionalProperties':
          result.push({ additionalProperties: typeof part === 'boolean' ? part : WITHHELD });
          break;
        default:
          result.push('[schema field withheld]');
      }
    }
    return result;
  }
}

function requestShape(projection: Projection, request: ProviderRequest, review: boolean): Shape {
  return {
    tools: ordered(field(request, 'tools'), (entry): Shape => {
      const name = projection.toolName(field(entry, 'name'));
      return name === WITHHELD || name === UNSEEN ? { name, definition: WITHHELD } : {
        name, description: projection.text(field(entry, 'description'), 'toolDescription'),
        input_schema: projection.schema(field(entry, 'input_schema')),
      };
    }),
    system: projection.content(field(request, 'system'), 'system'),
    messages: ordered(field(request, 'messages'), entry => {
      const role = literal(field(entry, 'role'), ['user', 'assistant', 'system']);
      const content = field(entry, 'content');
      return { role, content: role === 'user'
        ? projection.content(content, ...(review ? ['user', 'reviewUser'] as const : ['user'] as const))
        : role === 'assistant' || role === 'system' ? projection.content(content, role) : WITHHELD };
    }, true),
  };
}

function usageShape(response: ProviderResponse): Shape {
  const usage = field(response, 'usage');
  const number = (key: string) => {
    const n = field(usage, key);
    return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : '[unknown]';
  };
  const counts = {
    inputTokens: number('inputTokens'), outputTokens: number('outputTokens'),
    cacheReadTokens: number('cacheReadTokens'), cacheCreationTokens: number('cacheCreationTokens'),
  };
  return Object.values(counts).some(count => typeof count === 'number') ? counts : '[unknown]';
}

interface Row {
  lane: 'Ordinary' | 'Native Review';
  call: 'stream' | 'complete';
  request: Shape;
  terminal: Shape;
}

const escape = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const pre = (value: Shape) => '<pre>' + escape(JSON.stringify(value, null, 2)) + '</pre>';
const textHtml = (value: Shape): string => Array.isArray(value) ? value.map(textHtml).join('')
  : typeof value === 'object' && typeof value.text === 'string'
    ? '<pre class="visible">' + escape(value.text) + '</pre>'
    : '<p class="muted">' + escape(typeof value === 'object' ? String(value.type) + ' payload omitted' : String(value)) + '</p>';

export const PILOT_HTML_STYLE = `html{color-scheme:dark}body{font:16px/1.5 system-ui,sans-serif;background:#111613;color:#e6eee9;margin:0 auto;padding:clamp(1rem,4vw,3rem);max-width:84rem}a{color:#a4d7ff}nav ul{display:flex;flex-wrap:wrap;gap:.5rem 1.5rem;padding:0;list-style:none}section{border:1px solid #40554a;padding:clamp(.75rem,2vw,1.5rem);border-radius:.6rem;margin:1.25rem 0;min-width:0}details,.message{margin:.7rem 0}summary{cursor:pointer}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#181f1c;padding:.75rem;border-radius:.35rem;margin:.4rem 0}pre.visible{color:#b0f3bd;border-left:.25rem solid #68b77a}.muted{color:#b5c5bc}h2,h3,h4{margin-bottom:.35rem}`;

export class ScreenedPilotHtml {
  private readonly rows: Row[] = [];
  private readonly count = { Ordinary: 0, 'Native Review': 0 };
  private readonly full = new Set<Row['lane']>();

  constructor(private readonly manifest: Manifest) {}

  private start(lane: Row['lane'], call: Row['call'], request: ProviderRequest) {
    if (this.count[lane] >= ROW_LIMIT[lane]) {
      this.full.add(lane);
      return;
    }
    this.count[lane]++;
    let screened: Shape = '[request projection unavailable]';
    try { screened = requestShape(new Projection(this.manifest), request, lane === 'Native Review'); } catch { }
    const row: Row = { lane, call, request: screened, terminal: UNSEEN };
    this.rows.push(row);
    // Retain neither the request nor a response, stream, buffer, or raw body.
    return row;
  }

  ordinary(call: Row['call'], request: ProviderRequest): ((response?: ProviderResponse) => void) | undefined {
    const row = this.start('Ordinary', call, request);
    if (!row) return;
    return response => {
      row.terminal = response ? {
        status: 'adapter returned',
        providerStop: literal(field(response, 'providerStopReason'), STOPS),
        output: new Projection(this.manifest).content(field(response, 'content'), 'ordinaryOutput'),
        adapterUsage: usageShape(response),
      } : { status: 'adapter failed; details withheld' };
    };
  }

  nativeReview(request: ProviderRequest):
    ((response?: ProviderResponse, failureReason?: PrivateFailureReason) => void) | undefined {
    const row = this.start('Native Review', 'stream', request);
    if (!row) return;
    return (response, failureReason = 'adapter-error') => {
      row.terminal = response ? {
        status: 'private reader matched terminal',
        providerStop: literal(field(response, 'providerStopReason'), STOPS),
        output: new Projection(this.manifest).content(field(response, 'content'), 'reviewOutput'),
      } : {
        status: 'private adapter failed; details withheld',
        reason: PRIVATE_FAILURE_REASONS.find(code => code === failureReason) ?? 'adapter-error',
      };
    };
  }

  html(): string {
    const title = ({ lane, call }: Pick<Row, 'lane' | 'call'>) => lane + ' (' + call + ')';
    const requests = (request: Shape) => {
      if (typeof request !== 'object' || Array.isArray(request)) return textHtml(request);
      const tool = (v: Shape): string => {
        if (typeof v !== 'object' || Array.isArray(v)) return textHtml(v);
        return `<h4>${escape(String(v.name))}</h4>${textHtml({ text: v.description ?? WITHHELD })}<details><summary>Screened JSON · schema</summary>${pre(v.input_schema ?? WITHHELD)}</details>`;
      };
      const message = (v: Shape): string => {
        if (typeof v !== 'object' || Array.isArray(v)) return textHtml(v);
        return `<div class="message"><h4>${escape(String(v.role))}</h4>${textHtml(v.content ?? WITHHELD)}</div>`;
      };
      return `<h3>Tools</h3>${Array.isArray(request.tools) ? request.tools.map(tool).join('') : textHtml(request.tools!)}
<h3>System</h3>${textHtml(request.system!)}
<h3>Messages</h3>${Array.isArray(request.messages) ? request.messages.map(message).join('') : textHtml(request.messages!)}
<details><summary>Screened JSON · request projection</summary>${pre(request)}</details>`;
    };
    return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-pilot-local'; base-uri 'none'; form-action 'none'">
<title>Screened Pilot calls</title><style nonce="pilot-local">${PILOT_HTML_STYLE}</style></head><body>
<h1>Screened Pilot calls</h1>
<p><strong>Request layer:</strong> formatted request at the Host adapter entrance, before adapter/SDK transforms.
Not wire bytes, transport/delivery evidence, provider-side rendering, or proof of what reached the model.
Tools → System → Messages is display order; observed array order is preserved around marked omissions.</p>
<p>Visible text is verbatim only where preapproved fictional literals match (first occurrence of each per field, or the exact field). Gaps and limits are marked.
Headers, credentials, IDs, tool arguments/results, auxiliary fields, attachments, reasoning and signatures are not projected.
No unknown nested data is copied. Missing fields are not reconstructed.</p>
<p>Native Review rows are actual private native adapter attempts. Private output is screened only after the existing terminal match;
no private text on failed or unmatched reads. Ordinary output is from the adapter return, not whole-stream or delivery proof.
No Review decision, write, or frontier credit is inferred. Private usage is not reconciled here.</p>
<nav aria-label="Calls"><ul>${this.rows.map((row, i) => `<li><a href="#call-${i + 1}">${i + 1}. ${title(row)}</a></li>`).join('')}</ul></nav>
${this.rows.length ? this.rows.map(({ request, terminal, ...row }, i) => {
    const observation = typeof terminal === 'object' && !Array.isArray(terminal) ? terminal : { status: terminal };
    return `<section id="call-${i + 1}"><h2>${i + 1}. ${title(row)}</h2>${requests(request)}
<h3>Visible output</h3>${textHtml(observation.output ?? UNSEEN)}
<p>${escape(String(observation.status))} · Provider stop: ${escape(String(observation.providerStop ?? '[unknown]'))}
${observation.reason ? ' · ' + escape(String(observation.reason)) : ''}</p>
<p>Usage: ${typeof observation.adapterUsage === 'object' ? 'adapter-reported for this return (not billing)' : 'unknown'} · Effects: unknown</p>
<details><summary>Screened JSON · terminal observation</summary>${pre(terminal)}</details></section>`;
  }).join('\n') : '<p>No captured calls.</p>'}
${[...this.full].map(lane => `<p>${lane} capture limit reached; later rows were omitted.</p>`).join('')}
</body></html>\n`;
  }
}

function privateDir(path: string): boolean {
  const stat = lstatSync(path);
  return stat.isDirectory() && stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0;
}

export function emptyPrivatePilotDataDir(path: string): boolean {
  try {
    if (!privateDir(path)) return false;
    const dir = opendirSync(path);
    try { return dir.readSync() === null; } finally { dir.closeSync(); }
  } catch { return false; }
}

function loadManifest(path: string): Manifest {
  if (!isAbsolute(path)) throw new Error();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 ||
        stat.size === 0 || stat.size > MAX_MANIFEST_BYTES) throw new Error();
    const data = Buffer.alloc(MAX_MANIFEST_BYTES + 1);
    let size = 0;
    while (size < data.length) {
      const n = readSync(fd, data, size, data.length - size, null);
      if (n === 0) break;
      size += n;
    }
    if (size > MAX_MANIFEST_BYTES) throw new Error();
    const doc: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, size)));
    if (!doc || typeof doc !== 'object' || Array.isArray(doc) ||
        field(doc, 'profile') !== 'disposable-fictional-zulip-pilot-v1') throw new Error();
    const manifest: Manifest = {};
    for (const [key, value] of Object.entries(doc)) {
      if (key === 'profile') continue;
      const surface = SURFACES.find(surface => surface === key);
      if (!surface || !Array.isArray(value) || value.length > LIMIT ||
          !value.every(s => typeof s === 'string' && s.trim() && s.length <= MAX_LITERAL_LENGTH &&
            !/[\x00-\x08\x0b-\x1f\x7f]/.test(s))) throw new Error();
      manifest[surface] = value;
    }
    if (!Object.values(manifest).some(values => values.length > 0)) throw new Error();
    return manifest;
  } finally {
    closeSync(fd);
  }
}

/** One local snapshot on orderly exit. No file I/O on inference. */
export function attachScreenedPilotHtml(path: string, manifestPath: string | undefined): ScreenedPilotHtml | undefined {
  try {
    if (!isAbsolute(path) || !privateDir(dirname(path)) || !manifestPath) throw new Error();
    const preview = new ScreenedPilotHtml(loadManifest(manifestPath));
    process.once('exit', () => {
      try {
        if (!privateDir(dirname(path))) throw new Error();
        writeFileSync(path, preview.html(), { flag: 'wx', mode: 0o600 });
      } catch { console.error('Screened Pilot HTML could not be saved to a new private file.'); }
    });
    return preview;
  } catch {
    console.error('Screened Pilot HTML disabled: requires a private owned output directory and a valid fictional manifest.');
    return undefined;
  }
}
