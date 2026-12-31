import { writeFileSync } from 'node:fs';
import { AgentFramework, AutobiographicalStrategy, type ContextStrategy } from '@animalabs/agent-framework';
import type { ExtensionApi } from '../../src/extensions.ts';

/** Registers the strategy type `shared`, whose factory returns one instance to
 *  every call, and writes to `config.out` what the strategies that the host
 *  hands AgentFramework.create() are: the agent's, and one conversation's and
 *  one reader fork's. */
export function register(api: ExtensionApi, config: Record<string, unknown>): void {
  let shared: ContextStrategy | undefined;
  api.registerStrategy('shared', () => (shared ??= new AutobiographicalStrategy({ summaryParticipant: 'shared' })));

  const create = AgentFramework.create.bind(AgentFramework);
  AgentFramework.create = async (options) => {
    const resident = options.agents[0]!.strategy;
    const describe = (build: () => ContextStrategy | undefined): string => {
      try {
        const strategy = build();
        const voice = (strategy as { config?: { summaryParticipant?: string } } | undefined)?.config?.summaryParticipant;
        return strategy === resident ? "the agent's own" : `its own, voiced as ${voice}`;
      } catch (error) {
        return `refused: ${(error as Error).message}`;
      }
    };
    const reader = options.subconscious;
    writeFileSync(String(config.out), JSON.stringify({
      agent: (resident as { config?: { summaryParticipant?: string } }).config?.summaryParticipant,
      conversation: describe(() => options.conversations?.strategyFactory?.()),
      reader: describe(() => (reader?.reader === 'forks' ? reader.strategyFactory?.() : undefined)),
    }));
    return create(options);
  };
}
