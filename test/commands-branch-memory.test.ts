// A command that moves the conversation asks the extension that moves the agent's memory along, and tells what became of it
// (BranchMemory, src/extensions.ts). A stub framework: commands-branch-framework.test.ts runs the moves on a real one.
import { describe, expect, test } from 'bun:test';
import { createBranchState, handleCommand, type CommandResult } from '../src/commands.js';

function world(memory?: { refusal?: string; told?: string[] }) {
  const moves: string[] = [];
  const asked: Array<string | undefined> = [];
  let current = 'main';
  const messages = [{ id: 'm1', participant: 'user', content: [] }, { id: 'm2', participant: 'agent', content: [] }];
  const cm = {
    currentBranch: () => ({ id: current, name: current, head: 2 }),
    listBranches: () => ['main', 'other'].map(name => ({ id: name, name, head: 2 })),
    queryMessages: () => ({ messages }),
  };
  const app = {
    framework: {
      getHostModeStatus: () => ({ quiesced: false, activeTurnAgents: [] }), getAgent: () => undefined, getAllModules: () => [],
      getAllAgents: () => [{ name: 'stub-agent', getContextManager: () => cm }],
      getStore: () => ({ currentBranch: () => cm.currentBranch() }),
      switchBranch: async (name: string) => { if (name === 'other' && memory?.told?.[0] === 'fails') throw new Error('not now'); moves.push(name); current = name; },
      rollbackToMessage: async (_agent: string, { messageId, branchName }: { messageId: string; branchName: string }) => {
        moves.push(messageId);
        current = branchName;
        return { targetBranch: branchName, tailMessageId: messageId, messagesRemoved: 1 };
      },
    },
    branchState: createBranchState(), userMessageCount: 0,
    ...(memory ? { branchMemory: () => ({ refusal: async (to?: string) => { asked.push(to); return memory.refusal ?? null; }, told: () => (memory.told ?? []).splice(0) }) } : {}),
  } as never;
  (app as { branchState: ReturnType<typeof createBranchState> }).branchState.checkpoints.set('cp', { branchName: 'main', messageId: 'm1' });
  const run = async (command: string) => await handleCommand(command, app).asyncWork as CommandResult;
  return { moves, asked, run };
}
const text = (result: CommandResult) => result.lines.map(line => line.text).join('\n');

describe('the memory at a branch move', () => {
  for (const command of ['/branchto m1', '/restore cp', '/checkout other']) {
    test(`${command}: refused with the reason, and nothing moves`, async () => {
      const { moves, run } = world({ refusal: 'the memory folder has changes that nobody committed: "notes/a.md".', told: ['of an earlier move'] });
      const result = await run(command);
      expect(result.lines.map(line => line.text)).toEqual([
        `${command.split(' ')[0]} refused: the memory folder has changes that nobody committed: "notes/a.md".`, '  This command moved nothing.']);
      expect([result.branchChanged, moves]).toEqual([undefined, []]);
    });

    test(`${command}: what became of the memory is the end of the answer`, async () => {
      const { moves, run } = world({ told: ['The memory went back with it: one.', 'And two.'] });
      const result = await run(command);
      expect(result.lines.slice(-2).map(line => line.text)).toEqual(['  The memory went back with it: one.', '  And two.']);
      expect([result.branchChanged, moves.length]).toEqual([true, 1]);
    });

    test(`${command}: without such an extension, or with nothing to tell, the answer is as before`, async () => {
      const [without, silent] = [await world().run(command), await world({}).run(command)];
      expect(text(silent).replace(/\d{6,}/g, 'N')).toBe(text(without).replace(/\d{6,}/g, 'N'));
      expect(silent.branchChanged).toBe(true);
    });
  }

  test('it is told the branch only where the move is to one that is there', async () => {
    const { asked, run } = world({});
    for (const command of ['/branchto m1', '/checkout other', '/checkout main']) await run(command);
    expect(asked).toEqual([undefined, 'other', 'main']);
  });

  test('a move that failed tells nothing of the memory', async () => {
    const { run } = world({ told: ['fails'] });
    const result = await run('/checkout other');
    expect(text(result)).not.toContain('fails');
    expect(result.branchChanged).toBeUndefined();
  });
});
