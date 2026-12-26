// A first start of the v1 Host over argv[2] that the machine ends (SIGKILL) at argv[3]:
// `registered`: the memory state is registered and nothing of it is written; `written`: right after its first write.
import { JsStore } from '@animalabs/chronicle';
import { v1Host } from './v1-host.js';

const [, , dir, cut] = process.argv;
const write = JsStore.prototype.setStateJson;
JsStore.prototype.setStateJson = function (this: JsStore, id: string, value: unknown) {
  if (!id.endsWith('bundle-memory:okfy-state')) return write.call(this, id, value);
  if (cut === 'written') write.call(this, id, value);
  process.kill(process.pid, 'SIGKILL');
  throw new Error('unreachable');
};
await v1Host({ reuseDir: dir! });
