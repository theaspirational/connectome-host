import { expect, test } from 'bun:test';
import fs from 'node:fs';
import { MARKER, NOTICE, Place, until } from './fixtures/reselect-host.js';

test('the TUI draws the notice that sessions.json was missing, once', async () => {
  const at = new Place();
  try {
    at.write('recipe.json', {
      name: 'Fictional', description: 'TUI fixture', agent: { name: 'agent', provider: 'mock', systemPrompt: 'No inference.' },
      modules: { subagents: false, retrieval: false, wake: false, webui: false },
    });
    expect((await at.host(MARKER)).code).toBe(0);
    fs.rmSync(at.index);
    for (let run = 0; run < 2; run++) {
      let screen = '';
      const decoder = new TextDecoder();
      const child = Bun.spawn({
        cmd: at.command('src/index.ts', 'recipe.json'), cwd: at.root, env: at.env, timeout: 20_000, killSignal: 'SIGKILL',
        terminal: { cols: 160, rows: 50, data(_, bytes) { screen += decoder.decode(bytes, { stream: true }); } },
      });
      try {
        // Only what is drawn after the TUI took the screen: stderr's own line came before.
        const drawn = () => (screen.split('\x1b[?1049h')[1] ?? '').replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, ' ').replace(/\s+/g, ' ');
        await until('the TUI', () => drawn().includes('Type /help'), 12_000);
        if (run === 0) await until('the notice', () => drawn().includes(NOTICE) && drawn().includes('session-index-missing'));
        else await Bun.sleep(750);
        expect(drawn().includes('session-index-missing')).toBe(run === 0);
      } finally { child.kill('SIGTERM'); }
      await child.exited;
    }
  } finally { at.remove(); }
}, 60_000);
