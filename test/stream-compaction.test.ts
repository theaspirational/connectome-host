// The compaction of subagents and forks beside a memory of the agent's own: where it begins, and what stays.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ContextManager } from '@animalabs/context-manager';
import type { Membrane, NormalizedRequest } from '@animalabs/membrane';
import { StreamCompaction, compactsAt, streamLimits, type StreamCompactionOptions } from '../src/strategies/stream-compaction.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const AGENT = { soft: 96_000, hard: 160_000, reply: 16_384 };
const LIMITS = streamLimits({ ...AGENT, beside: 30_000 });
const TASK = 'Count the red doors on Fifth Street, and leave out number 12.';
const text = (tokens: number, what: string) => [{ type: 'text' as const, text: `${what} ${'lorem ipsum dolor sit amet '.repeat(Math.ceil(tokens * 2.9 / 27))}` }];

async function open(path: string, options: Partial<StreamCompactionOptions> = {}) {
  const asked: NormalizedRequest[] = [];
  const membrane = { complete: async (request: NormalizedRequest) => {
    asked.push(request);
    return { content: [{ type: 'text', text: 'SUMMARY OF WHAT WAS DONE' }], stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
  } } as unknown as Membrane;
  const strategy = new StreamCompaction({ ...LIMITS, compressionModel: 'm', summaryParticipant: 'helper', task: TASK, ...options });
  const manager = await ContextManager.open({ path, strategy, membrane });
  /** As agent-framework compiles for it: a compile refused while it compacts waits for that. */
  const compile = async () => {
    for (;;) {
      try {
        const { messages } = await manager.compile({ maxTokens: 160_000, reserveForResponse: 16_384 });
        return messages.map(m => m.content.map(b => (b as { text?: string }).text ?? '').join(''));
      } catch (error) {
        const work = strategy.checkReadiness().pendingWork;
        if (!work) throw error;
        await work;
      }
    }
  };
  const settled = async () => { await compile(); await strategy.checkReadiness().pendingWork; return compile(); };
  return { manager, strategy, asked, compile, settled };
}
const place = () => { const dir = mkdtempSync(join(tmpdir(), 'stream-compaction-')); dirs.push(dir); return join(dir, 'store'); };

describe('where it begins', () => {
  test("the agent's two limits are the measure, and the window of the stream's model only lowers them", () => {
    // What stands beside the messages counts into both, as it does for the agent; the reply only into the hard one.
    expect(LIMITS).toEqual({ start: 82_384, ceiling: 125_904, beside: 30_000 });
    expect(streamLimits({ ...AGENT, beside: 30_000, window: 1_000_000 })).toEqual(LIMITS);
    expect(streamLimits({ ...AGENT, beside: 30_000, window: 120_000 })).toEqual({ start: 82_384, ceiling: 85_904, beside: 30_000 });
    expect(streamLimits({ ...AGENT, beside: 30_000, window: 100_000 })).toEqual({ start: 65_904, ceiling: 65_904, beside: 30_000 });
    expect(streamLimits({ soft: 160_000, hard: 272_000, reply: 16_384, beside: 30_000 })).toEqual({ start: 146_384, ceiling: 237_904, beside: 30_000 });
  });

  test('a hard limit that the system text, the tools and the reply nearly fill still leaves a quarter of it for messages', () => {
    expect(streamLimits({ soft: 20_000, hard: 40_000, reply: 16_384, beside: 45_000 })).toEqual({ start: 1, ceiling: 5_904, beside: 45_000 });
    expect(streamLimits({ soft: 20_000, hard: 40_000, reply: 16_384, beside: 45_000, window: 48_000 })).toEqual({ start: 1, ceiling: 1_500, beside: 45_000 });
  });

  test('at the soft limit, and at the ceiling for a fork that is born with less than a quarter of it left', () => {
    expect([0, 50_000, 61_788, 61_789, 82_384, 150_000].map(born => compactsAt(LIMITS, born))).toEqual([82_384, 82_384, 82_384, 125_904, 125_904, 125_904]);
  });
});

test('a spawned subagent past its limit goes on with one summary, its task word for word and the newest messages, and so after a resume', async () => {
  const path = place();
  const one = await open(path);
  one.manager.addMessage('user', [{ type: 'text', text: TASK }]);
  for (let i = 0; i < 7; i++) one.manager.addMessage(i % 2 ? 'user' : 'helper', text(10_000, `row ${i}.`));
  expect((await one.settled())).toHaveLength(8);
  expect(one.asked).toHaveLength(0);

  for (let i = 7; i < 11; i++) one.manager.addMessage(i % 2 ? 'user' : 'helper', text(10_000, `row ${i}.`));
  const after = await one.settled();
  expect(one.asked).toHaveLength(1);
  expect(after[0]).toContain(`It reads, word for word:\n\n${TASK}\n`);
  expect(after[1]).toBe('SUMMARY OF WHAT WAS DONE');
  expect(after.at(-1)).toStartWith('row 10.');
  expect(after.length).toBeLessThan(7);
  one.manager.close();

  const again = await open(path);
  expect(await again.compile()).toEqual(after);
  expect(again.asked).toHaveLength(0);
  again.manager.close();
});

test("a fork born with nearly all of the agent's room keeps that window as it is until it has worked, and then its task stays", async () => {
  const { manager, strategy, asked, compile, settled } = await open(place(), { fork: true });
  for (let i = 0; i < 11; i++) manager.addMessage(i % 2 ? 'user' : 'helper', text(10_000, `the agent's ${i}.`));
  manager.addMessage('user', [{ type: 'text', text: `You are the fork. ${TASK}` }]);
  const born = await compile();
  expect(strategy.streamWindowTokens).toBe(125_904 + 30_000);
  for (let i = 0; i < 3; i++) manager.addMessage(i % 2 ? 'user' : 'helper', text(2_500, `its own ${i}.`));
  expect((await settled()).slice(0, born.length)).toEqual(born);
  expect(asked).toHaveLength(0);

  for (let i = 3; i < 6; i++) manager.addMessage(i % 2 ? 'user' : 'helper', text(10_000, `its own ${i}.`));
  const after = await settled();
  expect(asked).toHaveLength(1);
  expect(after[0]).toContain(TASK);
  expect(after.some(row => row.startsWith("the agent's"))).toBe(false);

  // From then on it begins at the usual size, and a stream that runs on goes through a compile there.
  expect(strategy.streamWindowTokens).toBe(82_384 + 30_000);
  for (let i = 0; i < 11; i++) manager.addMessage(i % 2 ? 'user' : 'helper', text(10_000, `later ${i}.`));
  await settled();
  expect(asked).toHaveLength(2);
  expect(strategy.getCompactionRecords().map(r => r.method)).toEqual(['summarized', 'summarized']);
  manager.close();
});

test('old tool results are left out before anything is summarized, but never the one that gave a fork its task', async () => {
  const { manager, strategy, asked, settled } = await open(place(), { fork: true });
  const round = (id: string, content: string) => {
    manager.addMessage('helper', [{ type: 'tool_use', id, name: 'read', input: {} }]);
    manager.addMessage('user', [{ type: 'tool_result', toolUseId: id, content }]);
  };
  const results = () => manager.compile({ maxTokens: 160_000, reserveForResponse: 16_384 }).then(({ messages }) =>
    messages.flatMap(m => m.content.flatMap(b => b.type === 'tool_result' ? [String(b.content)] : [])));
  const long = text(12_000, 'page')[0]!.text;
  manager.addMessage('user', [{ type: 'text', text: 'hello' }]);
  round('old', long);
  round('fork', `You are the fork. ${'Go on. '.repeat(60)}\n${TASK}\nReturn what you find.`);
  await settled();
  for (let i = 0; i < 9; i++) round(`r${i}`, long);
  await settled();
  expect(strategy.getCompactionRecords().map(r => r.method)).toEqual(['pruned']);
  expect(asked).toHaveLength(0);
  const left = await results();
  expect(left[0]).toStartWith('[tool result omitted');
  expect(left[1]).toContain(TASK);
  expect(left[2]).toStartWith('[tool result omitted');
  expect(left.at(-1)).toBe(long);
  // A later result that only repeats the task is one like any other.
  round('echo', `${TASK} ${long}`);
  for (let i = 0; i < 9; i++) round(`s${i}`, long);
  await settled();
  expect((await results()).filter(result => result.includes(TASK))).toHaveLength(1);
  manager.close();
});

test('a fork whose model takes less than its agent has compacts before its first request, and the compile waits for it', async () => {
  const { manager, asked, compile } = await open(place(), { ...streamLimits({ ...AGENT, beside: 30_000, window: 90_000 }), fork: true });
  for (let i = 0; i < 13; i++) manager.addMessage(i % 2 ? 'user' : 'helper', text(10_000, `the agent's ${i}.`));
  manager.addMessage('user', [{ type: 'text', text: TASK }]);
  const first = await compile();
  expect(asked.length).toBeGreaterThan(0);
  expect(first[0]).toContain(TASK);
  expect(first.at(-1)).toContain(TASK);
  manager.close();
});

test('a copy asked of a stream that has outgrown its room, for a fork of it, is all of its window', async () => {
  const { manager, asked } = await open(place());
  manager.addMessage('user', [{ type: 'text', text: TASK }]);
  for (let i = 0; i < 20; i++) manager.addMessage(i % 2 ? 'user' : 'helper', text(10_000, `row ${i}.`));
  const { messages } = await manager.compile({ maxTokens: Number.MAX_SAFE_INTEGER, reserveForResponse: 0 }, undefined, { dryRun: true });
  expect(messages).toHaveLength(21);
  expect(asked).toHaveLength(0);
  manager.close();
});

test("a reader fork starts where the agent's window starts, with the notes that open it, before a summary too", async () => {
  const path = place();
  const agent = await ContextManager.open({ path });
  for (let i = 0; i < 13; i++) agent.addMessage(i % 2 ? 'user' : 'Agent', text(10_000, `row ${i}.`));
  const anchor = agent.getAllMessages()[3]!.sequence;
  agent.close();
  const note = { index: 0, participant: 'user', content: [{ type: 'text' as const, text: 'what came before' }] };
  const { manager, asked, compile, settled } = await open(path, { fork: true, summaryParticipant: 'Agent', from: { anchor, opening: [note] }, isAlso: name => name.startsWith('reader/') });
  const first = await compile();
  expect(first).toHaveLength(11);
  expect(first[0]).toBe('what came before');
  expect(first[1]).toStartWith('row 3.');
  expect(first.at(-1)).toStartWith('row 12.');
  for (let i = 0; i < 6; i++) manager.addMessage(i % 2 ? 'user' : 'reader/Agent/1/2', text(10_000, `read ${i}.`));
  const after = await settled();
  expect(asked).toHaveLength(1);
  // Its own rows are no turn of somebody else's to cut at.
  expect(after[3]).toStartWith('read 5.');
  expect([after[0], after[1]!.includes(TASK), after[2]]).toEqual(['what came before', true, 'SUMMARY OF WHAT WAS DONE']);
  manager.close();
});
