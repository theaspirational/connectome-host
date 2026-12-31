import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PassthroughStrategy } from '@animalabs/context-manager';
import type { AgentFramework, Module, ModuleContext } from '@animalabs/agent-framework';
import type { ExtensionApi } from '../../src/extensions.ts';
import { FleetModule, type FleetModuleConfig } from '../../src/modules/fleet-module.ts';
import { noticeHomeDirectory } from '../../src/modules/notice-home.ts';
import { NoticesModule } from '../../src/modules/notices-module.ts';
import { selfRestart } from '../../src/self-restart.ts';
import { NOTICE_HOME } from '../idle-stop-notice-home.ts';

let loads = 0;

export function register(api: ExtensionApi, config: Record<string, unknown>): void | Promise<void> {
  const at = (name: string): string => join(String(config.dir), name);
  const mark = (name: string, text = ''): void => writeFileSync(at(name), text);
  const load = ++loads;
  let atWork = 0;
  if (config.reports === 'counter') api.reportWork(() => atWork);
  if (config.reports === 'rejects') {
    api.reportWork((async () => { throw new Error('an async reporter failed'); }) as unknown as () => number);
  }

  const work = async (name: string): Promise<void> => {
    if (api.stopClaimed) {
      mark(`${name}-turned-away`);
      return;
    }
    atWork++;
    mark(`${name}-started`);
    try {
      while (!existsSync(at(`release-${name}`))) await Bun.sleep(5);
      mark(`${name}-saved`);
    } finally {
      atWork--;
    }
  };

  // Once the host is up, and from another copy of the module, whose class isn't the host's.
  const addFleet = async (framework: AgentFramework): Promise<void> => {
    while (!existsSync(at('ipc.sock'))) await Bun.sleep(5);
    const copy = await import(`${fileURLToPath(new URL('../../src/modules/fleet-module.ts', import.meta.url))}?copy`) as { FleetModule: typeof FleetModule };
    const fleet = new copy.FleetModule(config.fleet as FleetModuleConfig);
    if (fleet instanceof FleetModule) throw new Error('the fixture got the host\'s own class');
    await framework.addModule(fleet);
    fleet.launchAutoStart();
  };

  let strategies = 0;
  let due: string | null = null;
  let shutdownSeen = false;
  class ReportingStrategy extends PassthroughStrategy {
    readonly review = `review-${load}-${++strategies}`;
    readonly timer = setInterval(() => {
      // As a shutdown begins, before its 50 ms flush; stop() below tries again after it.
      if (!shutdownSeen && existsSync(at('headless.log')) && readFileSync(at('headless.log'), 'utf8').includes('] shutdown: ')) {
        shutdownSeen = true;
        due = `late-${load}`;
      }
      if (due !== null) {
        void work(due);
        due = null;
      }
      if (existsSync(at('arm-restart')) && !selfRestart.isArmed()) {
        selfRestart.arm(String(config.dir), { requestedAt: new Date().toISOString(), reason: 'fixture restart' });
      }
      if (existsSync(at('ask-held')) && !existsSync(at('held-by'))) {
        mark('held-by.tmp', JSON.stringify(selfRestart.heldBy()));
        renameSync(at('held-by.tmp'), at('held-by'));
        mark('held-by-children.tmp', JSON.stringify(selfRestart.heldByChildren()));
        renameSync(at('held-by-children.tmp'), at('held-by-children'));
      }
      if (existsSync(at(`start-${this.review}`)) && !existsSync(at(`${this.review}-started`))) void work(this.review);
    }, 5);
  }
  api.registerStrategy('reporting', () => new ReportingStrategy());
  // Calls lifecycle--restart as an agent would, with the input that a test wrote.
  const callRestart = async (ctx: ModuleContext): Promise<void> => {
    for (let n = 1; !api.stopClaimed; await Bun.sleep(5)) {
      if (!existsSync(at(`call-${n}`))) continue;
      const input = JSON.parse(readFileSync(at(`call-${n}`), 'utf8')) as Record<string, unknown>;
      mark('called.tmp', JSON.stringify(await ctx.callTool({ id: `fixture-${n}`, name: 'lifecycle--restart', input })));
      renameSync(at('called.tmp'), at(`called-${n}`));
      n++;
    }
  };
  api.registerModule(({ strategyFactory }) => ({
    name: 'reporting',
    getTools: () => [],
    async start(ctx) {
      strategyFactory();
      mark(`load-${load}`);
      if (config.callsRestart === true) void callRestart(ctx);
    },
    async handleToolCall() { return { success: false, error: 'no tools' }; },
    async onProcess() { return {}; },
    async stop() {
      mark(`stop-${load}`, String(api.stopClaimed));
      due = `late-${load}`;
      await Bun.sleep(50);
    },
  }));
  if (config.registers === 'fleet') api.registerModule(() => new FleetModule(config.fleet as FleetModuleConfig | undefined));
  if (config.registers === 'notices') {
    api.registerModule(() => new NoticesModule({
      agentName: 'agent', home: NOTICE_HOME,
      homeRuntime: { directory: noticeHomeDirectory(String(config.dir), NOTICE_HOME.logicalAgent), instanceId: `load-${load}` },
    }));
  }
  api.registerModule(() => ({
    name: 'last',
    getTools: () => [],
    async start() {},
    setFramework(framework: AgentFramework) {
      if (existsSync(at('fail-setup'))) throw new Error('the fixture fails this setup');
      if (config.registers === 'late-fleet') void addFleet(framework);
    },
    async handleToolCall() { return { success: false, error: 'no tools' }; },
    async onProcess() { return {}; },
    async stop() {},
  }) as Module);
  if (load > 1 && existsSync(at('hold-reload'))) {
    mark('reloading');
    return (async () => { while (existsSync(at('hold-reload'))) await Bun.sleep(5); })();
  }
}
