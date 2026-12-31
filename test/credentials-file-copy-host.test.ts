import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const START_LIMIT_MS = 30_000;

test('a token pasted into a running host over a credentials file broken since its start is written, and failures.log names the copy', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'credentials-copy-'));
  const file = join(dir, 'creds.json');
  const recipe = join(dir, 'recipe.json');
  const broken = '{ "accessToken": "old", "note": "keep", }';
  writeFileSync(file, '{ "accessToken": "old", "note": "keep" }');
  writeFileSync(recipe, JSON.stringify({ name: 'Copy', agent: { name: 'agent', systemPrompt: 'x' }, modules: { webui: false } }));
  const provider = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => Response.json({}) });
  const host = Bun.spawn([process.execPath, resolve('src/index.ts'), recipe], {
    cwd: dir,
    env: {
      ...process.env, DATA_DIR: join(dir, 'data'), CONNECTOME_OPS_WEBHOOK: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '',
      ANTHROPIC_BASE_URL: provider.url.origin, ANTHROPIC_OAUTH_CREDENTIALS_FILE: file,
    },
    stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
  });
  const timer = setTimeout(() => host.kill('SIGKILL'), START_LIMIT_MS);
  try {
    const errors = new Response(host.stderr).text();
    let output = '';
    let pasted = false;
    const text = new TextDecoder();
    // Batch mode reads its input to the end after this notice, so the
    // host has read the credentials file by then.
    for await (const chunk of host.stdout) {
      output += text.decode(chunk, { stream: true });
      if (pasted || !output.includes('[batch] ')) continue;
      pasted = true;
      writeFileSync(file, broken);
      host.stdin.write('/auth token new\n');
      host.stdin.end();
    }
    expect({ code: await host.exited, output, errors: await errors }).toMatchObject({ code: 0, output: expect.stringContaining('token replaced') });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ accessToken: 'new' });
    expect(readFileSync(`${file}.unparsed`, 'utf8')).toBe(broken);
    const alerts = readFileSync(join(dir, 'logs', 'failures.log'), 'utf8').split('\n').filter((line) => line.includes('credential-file-copied'));
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain(`${file}.unparsed`);
  } finally {
    clearTimeout(timer);
    host.kill('SIGKILL');
    await host.exited;
    provider.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}, START_LIMIT_MS + 5_000);
