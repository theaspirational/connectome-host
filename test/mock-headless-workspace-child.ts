import { join } from 'node:path';
import { WorkspaceModule } from '@animalabs/agent-framework';
import { JsStore } from '@animalabs/chronicle';
import { runHeadless } from '../src/headless.js';
import type { AppContext } from '../src/index.js';
import { readResultShapes } from './workspace-read-shapes.js';

/** The framework's own workspace over FILES_DIR, mounted as `m`, or a read that always answers READ_SHAPE. */
function workspace(): object {
  const files = process.env.FILES_DIR;
  if (files) {
    const real = new WorkspaceModule({ mounts: [{ name: 'm', path: files, mode: 'read-only', watch: 'never' }] });
    real.initStore(JsStore.openOrCreate({ path: join(process.env.DATA_DIR!, 'store') }));
    return real;
  }
  const result = readResultShapes[process.env.READ_SHAPE as keyof typeof readResultShapes];
  if (!result) throw new Error(`READ_SHAPE must name one of: ${Object.keys(readResultShapes).join(', ')}`);
  return { name: 'workspace', handleToolCall: async () => result };
}
const module = workspace();

await runHeadless({
  recipe: { name: 'workspace-viewer-test', agent: { name: 'fixture' } },
  agentName: 'fixture',
  framework: {
    getAllAgents: () => [{ name: 'fixture', state: { status: 'idle' } }],
    getHostModeStatus: () => ({ drained: true, activeTurnAgents: [], parkedAdmissions: 0, gatedRequests: 0, backgroundScripts: 0 }),
    getQueueDepth: () => 0,
    getAllModules: () => [module],
    onTrace: () => {},
    stop: async () => {},
  },
} as unknown as AppContext);
