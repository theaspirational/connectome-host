import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runHeadless } from '../src/headless.ts';
import type { AppContext } from '../src/index.ts';
import { heldFramework, wake } from './fixtures/provider-wait-real.ts';

const dataDir = process.env.DATA_DIR!;
const { framework } = await heldFramework(dataDir);
framework.onTrace((event) => {
  if (event.type === 'inference:completed') writeFileSync(join(dataDir, `completed-${(event as { agentName?: string }).agentName}`), '');
});
framework.start();
wake(framework);
await runHeadless({
  recipe: { name: 'Provider wait test', agent: { name: 'resident' } },
  agentName: 'resident',
  framework,
} as unknown as AppContext);
