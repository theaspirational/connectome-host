// Narrow synthetic projection, not a raw capture or a release mechanism.
import { Buffer } from 'node:buffer';

type Row = Readonly<{ path: string; value: string; excerpt?: true }>;
type Slot = 1 | 2 | 3;
type RecordObject = Record<string, unknown>;
const object = (v: unknown): RecordObject | undefined =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? v as RecordObject : undefined;

export const PILOT_PREVIEW_LIMITS = Object.freeze({ rows: 160, textBytes: 24_576 });
const LANES = ['A', 'B', 'Review'] as const;
const WITHHELD = 'Omitted (not allowlisted)';
const OPAQUE = 'Omitted (opaque reasoning/signature)';
const UNSUPPORTED = 'Omitted (unsupported shape)';
const BOUNDED = 'Omitted (preview budget reached)';

type RoundRows = {
  request?: readonly Row[];
  toolSchemaAbsent?: boolean;
  response?: readonly Row[];
};
export type PilotRoundPreview = Readonly<RoundRows & { lane: typeof LANES[number] }>;

// Each entry pins exact, pre-screened literal fixture bytes to a path. An
// excerpt rule permits ONLY that literal span, not the surrounding block.
// Never populate rules from the observed traffic.
type TextRule = string | Readonly<{ excerpt: string }>;
export type PilotFixtureAllowlist = Readonly<Record<string, TextRule>>;

class Rows {
  private readonly rows: Row[] = [];
  private textBytes = 0;
  private capped = false;

  constructor(private readonly prefix: string, private readonly allowlist: ReadonlyMap<string, TextRule>) {}

  add(path: string, value: string, excerpt?: true): void {
    if (this.capped) return;
    if (this.rows.length === PILOT_PREVIEW_LIMITS.rows - 1) {
      this.rows.push(Object.freeze({ path: this.prefix, value: BOUNDED }));
      this.capped = true;
    } else this.rows.push(Object.freeze({ path, value, ...(excerpt ? { excerpt } : {}) }));
  }

  text(path: string, value: string): void {
    if (this.capped) return;
    const rule = this.allowlist.get(path);
    if (!rule || value.length > PILOT_PREVIEW_LIMITS.textBytes) return this.add(path, WITHHELD);
    const start = typeof rule === 'string' ? -1 : value.indexOf(rule.excerpt);
    // Retain the fixture literal, not a substring that could keep the
    // original payload alive through an engine's sliced-string backing.
    const visible = typeof rule === 'string' ? (rule === value ? rule : undefined)
      : start < 0 ? undefined : rule.excerpt;
    if (visible === undefined) return this.add(path, WITHHELD);
    const size = Buffer.byteLength(visible, 'utf8');
    if (this.textBytes + size > PILOT_PREVIEW_LIMITS.textBytes) return this.add(path, BOUNDED);
    this.textBytes += size;
    this.add(path, visible, typeof rule === 'string' ? undefined : true);
  }

  list(): readonly Row[] { return Object.freeze(this.rows); }
  get full(): boolean { return this.capped; }
}

// Keep the position of an unsupported member without copying its key (an
// attacker-controlled key can itself contain a secret).
function fields(rows: Rows, path: string, obj: RecordObject, readers: Record<string, (p: string, v: unknown) => void>): void {
  let i = 0;
  for (const key in obj) {
    if (rows.full) break;
    if (!Object.hasOwn(obj, key)) continue;
    if (Object.hasOwn(readers, key)) readers[key]!(path + '/' + key, obj[key]);
    else rows.add(path + '/@field-' + i, UNSUPPORTED);
    i++;
  }
}

function blocks(rows: Rows, path: string, value: unknown): void {
  if (typeof value === 'string') return rows.text(path, value);
  if (!Array.isArray(value)) return rows.add(path, UNSUPPORTED);
  rows.add(path, 'Blocks');
  for (let i = 0; i < value.length && !rows.full; i++) {
    const p = path + '/' + i;
    const block = object(value[i]);
    if (block?.type === 'thinking' || block?.type === 'redacted_thinking') rows.add(p, OPAQUE);
    else if (block?.type !== 'text' || typeof block.text !== 'string') rows.add(p, UNSUPPORTED);
    else fields(rows, p, block, {
      type: q => rows.add(q, 'text'),
      text: (q, text) => rows.text(q, text as string),
      cache_control: (q, control) => config(rows, q, control, { type: ['ephemeral'], ttl: ['5m', '1h'] }),
    });
  }
}

function config(rows: Rows, path: string, value: unknown, keys: Record<string, readonly string[]>): void {
  const data = object(value);
  if (!data) return rows.add(path, UNSUPPORTED);
  rows.add(path, 'Object');
  fields(rows, path, data, Object.fromEntries(Object.entries(keys).map(([key, allowed]) =>
    [key, (p: string, v: unknown) => rows.add(p, allowed.find(item => item === v) ?? WITHHELD)])));
}

function requestRows(rows: Rows, path: string, body: RecordObject): void {
  fields(rows, path, body, {
    model: (p, v) => rows.add(p, v === 'claude-haiku-5-5' ? 'claude-haiku-5-5' : WITHHELD),
    max_tokens: (p, v) => rows.add(p, typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 1024 ? String(v) : WITHHELD),
    stream: (p, v) => rows.add(p, v === true ? 'true' : WITHHELD),
    thinking: (p, v) => {
      const data = object(v);
      if (!data) return rows.add(p, UNSUPPORTED);
      rows.add(p, 'Request policy (not reasoning content)');
      fields(rows, p, data, {
        type: (q, x) => rows.add(q, x === 'adaptive' ? 'adaptive' : WITHHELD),
        display: (q, x) => rows.add(q, x === 'omitted' ? 'omitted' : WITHHELD),
        block_binding: (q, x) => config(rows, q, x, { prefix_mismatch_behavior: ['drop_block'] }),
      });
    },
    system: (p, v) => blocks(rows, p, v),
    messages: (p, v) => {
      if (!Array.isArray(v)) return rows.add(p, UNSUPPORTED);
      rows.add(p, 'Messages');
      for (let i = 0; i < v.length && !rows.full; i++) {
        const m = p + '/' + i;
        const msg = object(v[i]);
        if (!msg) rows.add(m, UNSUPPORTED);
        else fields(rows, m, msg, {
          role: (q, r) => rows.add(q, r === 'user' ? 'user' : r === 'assistant' ? 'assistant' : WITHHELD),
          content: (q, content) => blocks(rows, q, content),
        });
      }
    },
  });
}

// Not configured by recipes, environment or ordinary IPC.
export class PilotMessagesPreview {
  private readonly rounds: RoundRows[] = [{}, {}, {}];
  private readonly allowlist: ReadonlyMap<string, TextRule>;

  constructor(allowlist: PilotFixtureAllowlist = {}) {
    const rules = new Map<string, TextRule>();
    let bytes = 0;
    for (const path in allowlist) {
      if (rules.size === PILOT_PREVIEW_LIMITS.rows) break;
      if (!Object.hasOwn(allowlist, path)) continue;
      if (path.length > 128 || !/^(A|B|Review)\/(request|response)\/[a-z0-9_/]+$/.test(path)) continue;
      const rule = allowlist[path]!;
      const literal = typeof rule === 'string' ? rule : rule.excerpt;
      if (!literal || literal.length > PILOT_PREVIEW_LIMITS.textBytes) continue;
      bytes += Buffer.byteLength(literal, 'utf8');
      if (bytes > 3 * PILOT_PREVIEW_LIMITS.textBytes) break;
      rules.set(path, typeof rule === 'string' ? literal : { excerpt: literal });
    }
    this.allowlist = rules;
  }

  request(slot: Slot, body: RecordObject): void {
    const round = this.rounds[slot - 1]!;
    if (!round || round.request) return;
    const path = LANES[slot - 1] + '/request';
    const rows = new Rows(path, this.allowlist);
    requestRows(rows, path, body);
    round.request = rows.list();
    round.toolSchemaAbsent = !Object.hasOwn(body, 'tools') && !Object.hasOwn(body, 'tool_choice');
  }

  response(slot: Slot, token: string, content: unknown): void {
    const round = this.rounds[slot - 1]!;
    if (!round?.request || round.response) return;
    const path = LANES[slot - 1] + '/response';
    const rows = new Rows(path, this.allowlist);
    rows.add(path + '/stop_reason', token === 'end_turn' ? 'end_turn' : WITHHELD);
    blocks(rows, path + '/content', content);
    round.response = rows.list();
  }

  discard(): void { this.rounds.length = 0; }

  snapshot(): readonly PilotRoundPreview[] {
    return LANES.map((lane, i) => ({ lane, ...this.rounds[i] }));
  }
}
