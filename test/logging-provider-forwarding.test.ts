import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  Membrane, NativeFormatter, OpenRouterAdapter,
  type NormalizedRequest, type ProviderAdapter, type ProviderRequest, type ProviderResponse,
} from '@animalabs/membrane';
import { LoggingProviderAdapter } from '../src/logging-provider-wrapper.js';

/** Each optional member of membrane's ProviderAdapter, with values an adapter may give it. */
const OPTIONAL_MEMBERS: Record<string, unknown[]> = {
  usageCacheConvention: ['cache-excluded', 'cache-inclusive', 'unknown'],
  requiresNativeResponsesInput: [true, false],
  replaysAnthropicServerBlocks: [true, false],
  sendsSystemChanges: [true, false],
  sendsCacheMarkersOn: [true, ['text'], []],
  reportsContentAlterations: [true, false],
  cacheReceiptBasis: ['wire-request', 'provider-request'],
};

/** The member names of `export interface ProviderAdapter` in the installed membrane's types. */
function declaredMembers(): { optional: string[]; required: string[] } {
  const entry = import.meta.resolve('@animalabs/membrane');
  const source = readFileSync(new URL('../dist/types/provider.d.ts', entry), 'utf8');
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const body = /export interface ProviderAdapter \{\n([\s\S]*?)\n\}/.exec(code)?.[1];
  if (body === undefined) throw new Error("membrane's ProviderAdapter interface not found");
  const members = [...body.matchAll(/^ {4}(?:readonly )?(\w+)(\?)?\s*[:(<]/gm)];
  return {
    optional: members.filter((m) => m[2]).map((m) => m[1]!),
    required: members.filter((m) => !m[2]).map((m) => m[1]!),
  };
}

function innerAdapter(members: Record<string, unknown> = {}): ProviderAdapter {
  return {
    name: 'forwarding-fixture',
    supportsModel: () => true,
    complete: async () => { throw new Error('unused'); },
    stream: async () => { throw new Error('unused'); },
    ...members,
  };
}

const read = (adapter: ProviderAdapter, member: string): unknown =>
  (adapter as unknown as Record<string, unknown>)[member];

describe('LoggingProviderAdapter forwards what the wrapped adapter declares', () => {
  // When this fails, membrane's ProviderAdapter changed: forward a new optional
  // member in src/logging-provider-wrapper.ts and add it to OPTIONAL_MEMBERS.
  test("the wrapper knows every member of the installed membrane's ProviderAdapter", () => {
    const declared = declaredMembers();
    expect(declared.required.sort()).toEqual(['complete', 'name', 'stream', 'supportsModel']);
    expect(declared.optional.sort()).toEqual(Object.keys(OPTIONAL_MEMBERS).sort());
  });

  for (const [member, values] of Object.entries(OPTIONAL_MEMBERS)) {
    test(`${member} reads as the wrapped adapter's own value`, () => {
      for (const value of values) {
        expect(read(new LoggingProviderAdapter(innerAdapter({ [member]: value }), '/dev/null'), member)).toBe(value);
      }
      expect(read(new LoggingProviderAdapter(innerAdapter(), '/dev/null'), member)).toBeUndefined();
    });
  }
});

interface ToolTurn {
  /** How many of the history's messages, from the first, carry a cache marker. */
  marked: number;
  /** The text of a message that arrives while the tool runs. */
  arrives?: string;
}

/** The bodies OpenRouter gets for the two rounds of one tool turn. */
async function toolTurnBodies(wrap: (inner: ProviderAdapter) => ProviderAdapter, { marked, arrives }: ToolTurn): Promise<any[]> {
  const bodies: any[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      bodies.push(await request.json());
      const delta = bodies.length === 1
        ? { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'look', arguments: '{}' } }] }
        : { content: 'done' };
      const frame = {
        id: 'r', model: 'anthropic/claude-opus-5', choices: [
          { index: 0, delta: { role: 'assistant', ...delta }, finish_reason: bodies.length === 1 ? 'tool_calls' : 'stop' },
        ],
        usage: { prompt_tokens: 5, completion_tokens: 1 },
      };
      return new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  try {
    const inner = new OpenRouterAdapter({ apiKey: 'fixture', baseURL: server.url.toString().replace(/\/$/, '') });
    const membrane = new Membrane(wrap(inner), { formatter: new NativeFormatter() });
    const request = {
      config: { model: 'anthropic/claude-opus-5', maxTokens: 64 }, toolMode: 'native',
      tools: [{ name: 'look', description: 'look', inputSchema: { type: 'object', properties: {} } }],
      cacheMarkers: 'cm-owned', floatingCacheMarker: true,
      messages: ['one', 'two', 'three', 'four', 'five'].map((text, i) => ({
        participant: i % 2 === 0 ? 'User' : 'Claude', content: [{ type: 'text', text }],
        ...(i < marked ? { cacheBreakpoint: true } : {}),
      })),
    } as unknown as NormalizedRequest;
    const stream = membrane.streamYielding(request);
    for await (const event of stream) {
      if (event.type === 'error') throw event.error;
      if (event.type !== 'tool-calls') continue;
      stream.provideToolResults(
        event.calls.map((call) => ({ toolUseId: call.id, content: 'seen' })),
        arrives ? { injectedMessages: [{ participant: 'User', content: [{ type: 'text', text: arrives }] }] } : undefined,
      );
    }
    return bodies;
  } finally {
    server.stop(true);
  }
}

/** The texts a body's cache markers sit on. */
const markedTexts = (body: any): string[] => body.messages
  .flatMap((message: any) => (Array.isArray(message.content) ? message.content : []))
  .filter((part: any) => part.cache_control)
  .map((part: any) => part.text.replace(/^\w+: /, ''));

const TOOL_TURNS: Array<[string, ToolTurn, string[]]> = [
  ['a free slot goes to the message before the calls', { marked: 3 }, ['one', 'two', 'three', 'five']],
  ['full slots stay as they are after a tool result', { marked: 4 }, ['one', 'two', 'three', 'four']],
  ['full slots make room for a message that arrived', { marked: 4, arrives: 'six' }, ['two', 'three', 'four', 'six']],
];
for (const [what, turn, expected] of TOOL_TURNS) {
  test(`membrane sends a wrapped OpenRouter adapter what it sends a bare one: ${what}`, async () => {
    const warn = console.warn;
    const warnings: string[] = [];
    const observe = async (wrap: (inner: ProviderAdapter) => ProviderAdapter) => {
      warnings.length = 0;
      const bodies = await toolTurnBodies(wrap, turn);
      return { bodies, floats: warnings.filter((line) => line.includes('floating cache marker')) };
    };
    console.warn = (...args: unknown[]) => { warnings.push(args.join(' ')); };
    try {
      const bare = await observe((inner) => inner);
      const wrapped = await observe((inner) => new LoggingProviderAdapter(inner, '/dev/null'));
      expect(bare.bodies).toHaveLength(2);
      expect(markedTexts(wrapped.bodies[1])).toEqual(expected);
      expect(wrapped.floats).toEqual([]);
      expect(wrapped).toEqual(bare);
    } finally {
      console.warn = warn;
    }
  });
}

test('membrane takes a wrapped adapter\'s cache receipt from the wire where the adapter says so', async () => {
  const wire = { messages: [{ role: 'user', content: [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } }] }] };
  const inner = innerAdapter({
    cacheReceiptBasis: 'wire-request',
    complete: async (request: ProviderRequest, options?: { onRequest?: (raw: unknown) => void }) => {
      options?.onRequest?.(wire);
      return {
        content: [{ type: 'text', text: 'ok' }], stopReason: 'end_turn', model: request.model,
        usage: { inputTokens: 1, outputTokens: 1 }, rawRequest: wire, raw: {},
      } as ProviderResponse;
    },
  });
  const receipts = async (adapter: ProviderAdapter) => {
    const seen: unknown[] = [];
    await new Membrane(adapter, { formatter: new NativeFormatter() }).complete({
      config: { model: 'm', maxTokens: 8 }, promptCaching: false,
      messages: [{ participant: 'User', content: [{ type: 'text', text: 'hi' }] }],
      onCacheWireReceipt: (receipt: unknown) => { seen.push(receipt); },
    } as unknown as NormalizedRequest);
    return JSON.stringify(seen);
  };
  const bare = await receipts(inner);
  const unmarked = await receipts({ ...inner, cacheReceiptBasis: undefined } as ProviderAdapter);
  expect(bare).not.toBe(unmarked);
  expect(await receipts(new LoggingProviderAdapter(inner, '/dev/null'))).toBe(bare);
});
