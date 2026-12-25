// A channel server for tests: a loopback WebSocket MCPL server in this process. It registers the channels a
// test names, sends their messages, and answers each publish as the test says.
type Json = Record<string, unknown>;

export function channelServer(channels: string[]) {
  let socket: { send(data: string): void } | undefined;
  let next = 1000;
  const waiting = new Map<number, () => void>();
  const published: Array<{ channelId: string; text: string }> = [];
  const state = { delivered: true };
  const server = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response('no', { status: 400 }); },
    websocket: {
      open(ws) { socket = ws; },
      message(ws, data) {
        const m = JSON.parse(String(data)) as { id?: number; method?: string; params?: Json };
        if (!m.method) { waiting.get(m.id!)?.(); waiting.delete(m.id!); return; }
        const reply = (result: unknown) => { if (m.id !== undefined) ws.send(JSON.stringify({ jsonrpc: '2.0', id: m.id, result })); };
        if (m.method === 'initialize') {
          reply({ protocolVersion: '2024-11-05', serverInfo: { name: 'channels', version: '1' }, capabilities: { tools: {}, experimental: { mcpl: {
            version: '0.5', pushEvents: true, channels: { incoming: true, register: true, lifecycle: true, publish: true },
            featureSets: { chat: { description: 'chat', uses: ['pushEvents'] } },
          } } } });
        } else if (m.method === 'featureSets/update') reply({ accepted: true });
        else if (m.method === 'tools/list') reply({ tools: [] });
        else if (m.method === 'channels/publish') {
          published.push({ channelId: String(m.params!.channelId), text: JSON.stringify(m.params!.content) });
          reply({ delivered: state.delivered });
        } else if (m.method === 'channels/open') reply({ channel: { id: m.params!.channelId, type: 'telegram', label: m.params!.channelId } });
        else reply({});
      },
    },
  });
  const send = (method: string, params: Json) => new Promise<void>((resolve) => {
    const id = next++;
    waiting.set(id, resolve);
    socket!.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
  });
  let messages = 0;
  return {
    config: { id: 'chat', url: `ws://127.0.0.1:${server.port}`, enabledFeatureSets: ['chat'] },
    published, state,
    register: () => send('channels/register', { channels: channels.map((id) => ({ id, type: 'telegram', label: id, initiallyOpen: true })) }),
    incoming: (channelId: string, text: string) => send('channels/incoming', { messages: [{
      channelId, messageId: `m${++messages}`, timestamp: '2026-01-01T00:00:00Z', author: { id: 'u', name: 'Pat' },
      tags: ['chat:mention', 'chat:addressed', 'chat:from-human'], content: [{ type: 'text', text }],
    }] }),
    stop: () => server.stop(true),
  };
}
