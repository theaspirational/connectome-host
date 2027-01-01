import { readFileSync } from 'node:fs';
import { runHeadless } from '../src/headless.ts';
import type { AppContext } from '../src/index.ts';

const recipe = JSON.parse(readFileSync(process.argv[2]!, 'utf-8')) as { name: string; agent: { name: string } };

const followers = new Set<(trace: unknown) => void>();

await runHeadless({
  recipe,
  framework: {
    getAllAgents: () => [{ name: recipe.agent.name, state: { status: 'idle' } }],
    getAllModules: () => [],
    getHostModeStatus: () => ({ drained: true, activeTurnAgents: [], parkedAdmissions: 0, gatedRequests: 0, backgroundScripts: 0 }),
    getQueueDepth: () => 0,
    onTrace: (listener: (trace: unknown) => void) => { followers.add(listener); return () => { followers.delete(listener); }; },
    // Each text a client sends is traced as it is taken.
    pushEvent: (event: { content: unknown }) => { for (const follow of followers) follow({ type: 'message:added', source: event.content }); },
    async stop() {},
  },
} as unknown as AppContext, process.argv.slice(2));
