/** The agent's memory tools (memory-tools.ts) called as the framework calls them, with no framework around. */
import { MemoryToolsModule, type MemoryReads } from '../../extensions/bundle-memory/memory-tools.js';

export type Answer = Record<string, any>;

export function memoryTools(reads: MemoryReads, idleMs?: number) {
  const module = new MemoryToolsModule(reads, idleMs);
  const raw = async (name: string, input: unknown): Promise<{ text: string; isError: boolean }> => {
    const result = await module.handleToolCall({ id: 'call', name, input } as never);
    return { text: String(result.isError ? result.error : result.data), isError: result.isError === true };
  };
  return {
    raw,
    tools: module.getTools() as unknown as Array<{ name: string; description: string; inputSchema: Answer }>,
    ok: async (name: string, input: object): Promise<Answer> => {
      const { text, isError } = await raw(name, input);
      if (isError) throw new Error(text);
      return JSON.parse(text) as Answer;
    },
    no: async (name: string, input: object): Promise<string> => {
      const { text, isError } = await raw(name, input);
      if (!isError) throw new Error(`answered: ${text}`);
      return text;
    },
    stop: () => module.stop(),
  };
}
