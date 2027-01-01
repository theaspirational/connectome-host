/**
 * Lesson retrieval reads the recent conversation in the order of the agent's
 * window, not the order its rows were stored (#530): a message that arrives
 * while a turn runs is stored before the rest of that turn and shown after it.
 */
import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Module, ProcessEvent } from '@animalabs/agent-framework';
import type { Membrane, NormalizedRequest } from '@animalabs/membrane';
import { RetrievalModule } from '../src/modules/retrieval-module.js';
import type { Lesson } from '../src/modules/lessons-module.js';
import { connectWhenAccepting } from './ipc-connect.js';
import { bootPresentedHost, presentedRow, textOf, until } from './presented-host.js';

setDefaultTimeout(40_000);

const LESSON: Lesson = {
  id: 'l1', content: 'the memory detail is kept in the vault', confidence: 0.9, tags: ['memory'],
  evidence: [], created: 1, updated: 1, deprecated: false,
};

const text = (value: string) => [{ type: 'text' as const, text: value }];

async function boot() {
  const inputs: string[] = [];
  const retrieval = new RetrievalModule({
    membrane: {
      complete: async (request: NormalizedRequest) => {
        inputs.push((request.messages[0]!.content[0] as { text: string }).text);
        return { content: text('["memory"]') };
      },
    } as unknown as Membrane,
  });
  const lessons = {
    name: 'lessons',
    async start() {},
    async stop() {},
    getTools: () => [],
    async handleToolCall() { return { success: false }; },
    async onProcess(event: ProcessEvent) {
      if (event.type !== 'external-message') return {};
      const content = text(String((event as { content?: unknown }).content));
      return { addMessages: [{ participant: 'user', content }], requestInference: true };
    },
    getLessons: () => [LESSON],
  } as unknown as Module;
  const host = await bootPresentedHost({ agents: ['clerk'], modules: [lessons, retrieval], prefix: 'retrieval-order-' });
  retrieval.setFramework(host.framework);
  const cm = host.framework.getAgent('clerk')!.getContextManager();
  return { host, cm, retrieval, inputs };
}

describe('retrieval reads the recent conversation as the agent\'s window holds it', () => {
  test('a message that arrived during a tool round is read after that round, not before it', async () => {
    const { host, cm, retrieval } = await boot();
    try {
      const say = (content: string) => host.framework.pushEvent(
        { type: 'external-message', source: 'test', content, metadata: {} } as unknown as ProcessEvent);
      host.adapter.script('clerk', { wait: 'round' }, { text: 'first answer' });
      say('first question');
      await until(() => host.gates.entered.has('round'), 'the tool round');
      say('second question');
      await until(() => host.rowWith('clerk', 'second question') !== undefined, 'the second question stored');
      host.gates.release('round');
      await until(() => host.rowWith('clerk', 'first answer') !== undefined, 'the first answer');
      await host.settled('clerk');

      await retrieval.gatherContext('clerk');
      const context = retrieval.getRetrievalTraces({ includeInputs: true })[0]!.context!;
      // Stored second, shown after the tool call and its result.
      expect(context.input).toContain('user: second question\n\nclerk: first answer');
      const read = new Set(context.messageIds);
      expect(context.messageIds).toEqual(cm.getPresentedMessages().map((m) => m.id).filter((id) => read.has(id)));
    } finally {
      await host.cleanup();
    }
  });

  test('the last ten, and the message the block names, are the window\'s; rows it does not show stay out', async () => {
    const { host, cm, retrieval, inputs } = await boot();
    try {
      // Stored first, shown last: ten rows are stored after it and shown before it.
      const late = cm.addMessage('user', text('the late message'));
      for (let n = 1; n <= 10; n++) presentedRow(cm, 'user', text(`message ${n}`));
      cm.presentRows([late]);
      cm.presentRows([cm.addMessage('user', text('held by a tune-out'), { tuneOut: {} })]);
      cm.addMessage('user', text('not in the window yet'));

      const injections = await retrieval.gatherContext('clerk');
      const newest = [2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => `user: message ${n}`);
      expect(inputs[0]).toBe(`Recent conversation:\n${[...newest, 'user: the late message'].join('\n\n')}`);
      expect((injections[0]!.content[0] as { text: string }).text)
        .toStartWith('## Retrieved Knowledge, for the message beginning "the late message"\n');
    } finally {
      await host.cleanup();
    }
  });
});

// The host has to hand retrieval its framework, or the order stays the record's.
test('a running host\'s retrieval reads a message that arrived during a reply after that reply', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'retrieval-order-host-'));
  writeFileSync(join(dir, 'lessons.json'), JSON.stringify({ lessons: [LESSON] }));
  writeFileSync(join(dir, 'recipe.json'), JSON.stringify({
    name: 'Retrieval Order Test',
    // The mock echoes, slowly enough for a second message to land in the first reply.
    agent: { name: 'scribe', systemPrompt: 'x', provider: 'mock', mock: { streamChunkDelayMs: 200, streamChunkSize: 2 } },
    modules: { subagents: false, lessons: true, retrieval: true, wake: false, workspace: false },
  }));
  const child = spawn('bun', [resolve(import.meta.dir, '../src/index.ts'), join(dir, 'recipe.json'), '--headless'], {
    cwd: dir, env: { ...process.env, DATA_DIR: dir }, stdio: 'ignore',
  });
  const exited = new Promise((done) => child.once('exit', done));
  try {
    const socketPath = join(dir, 'ipc.sock');
    await until(() => existsSync(socketPath), 'the socket');
    const socket = await connectWhenAccepting(socketPath);
    let heard = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => { heard += chunk; });
    const send = (message: object) => socket.write(`${JSON.stringify(message)}\n`);
    await until(() => heard.includes('"phase":"ready"'), 'ready');
    send({ type: 'subscribe', events: ['*'] });
    send({ type: 'text', content: 'first question', from: 'console' });
    await until(() => heard.includes('"inference:tokens"'), 'the first reply to start');
    send({ type: 'text', content: 'second question', from: 'console' });

    // Retrieval's calls are the ones that don't stream, as the call log has them.
    const retrievalInputs = () => readdirSync(dir).filter((f) => f.startsWith('llm-calls.'))
      .flatMap((f) => readFileSync(join(dir, f), 'utf8').split('\n').slice(0, -1))
      .map((line) => JSON.parse(line) as { kind: string; rawRequest: unknown })
      .filter((record) => record.kind === 'complete')
      .map((record) => JSON.stringify(record.rawRequest));
    await until(() => retrievalInputs().some((input) => input.includes('second question')), 'retrieval for the second question');
    const input = retrievalInputs().find((i) => i.includes('second question'))!;
    expect(input.indexOf('scribe: ')).toBeGreaterThan(-1);
    expect(input.indexOf('scribe: ')).toBeLessThan(input.indexOf('user: second question'));

    send({ type: 'shutdown' });
    await exited;
    socket.destroy();
  } finally {
    child.kill('SIGKILL');
    await exited;
    rmSync(dir, { recursive: true, force: true });
  }
});
