// Subprocess-only probe of the adapter src/index.ts builds, read at its
// AgentFramework.create call, before the framework starts.
import { AgentFramework } from '@animalabs/agent-framework';

AgentFramework.create = async (config) => {
  const adapter = Reflect.get(config.membrane, 'adapter') as { cacheKeepalive?: unknown };
  // membrane's AnthropicAdapter makes its keepalive unless `enabled` is false.
  console.log(`KEEPALIVE_CAPTURE=${JSON.stringify({ adapter: adapter.constructor.name, on: adapter.cacheKeepalive !== undefined })}`);
  process.exit(0);
};
