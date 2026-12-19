import { test, expect } from 'bun:test';
import { modelRows, fetchModels } from '../src/provider-models.js';
import { handleCommand } from '../src/commands.js';
import { codexGateAuth } from '../src/codex-subscription-adapter.js';

test('Codex catalog shows only visible IDs and reported efforts', () => {
  expect(modelRows({data:[{model:'gpt-demo',supportedReasoningEfforts:[{reasoningEffort:'high'}, {reasoningEffort:'unexpected'}]},
    {id:'hidden',hidden:true},{id:'invalid\ntext'},null]})).toEqual(['gpt-demo  (high)']);
});

test('Claude and Gate use the selected route. Failed catalog calls print no response bodies', async () => {
  const urls: string[] = [];
  const server = Bun.serve({hostname:'127.0.0.1',port:0,fetch(req) {
    urls.push(new URL(req.url).pathname);
    return Response.json({data:[{id:'claude-example'}]});
  }});
  try {
    const base=server.url.origin;
    const gate=codexGateAuth({CODEX_BASE_URL:base+'/codex',CODEX_GATE_TOKEN:'fixture'});
    await gate!.readModels!();
    expect(modelRows(await fetchModels(base,'fixture',true))).toEqual(['claude-example']);
    expect(urls).toEqual(['/codex/models','/v1/models']);
    const cmd=handleCommand('/models',{readModels:async()=>{throw Error('do-not-display');}} as unknown as Parameters<typeof handleCommand>[1]);
    expect(JSON.stringify(await cmd.asyncWork)).not.toContain('do-not-display');
  } finally {server.stop(true);}
});

test('a catalog is read only over HTTPS or from a loopback host', async () => {
  for (const base of ['http://example.invalid', 'http://10.0.0.1:8080', 'ftp://127.0.0.1']) {
    await expect(fetchModels(base, 'fixture', false)).rejects.toThrow('Model catalog requires HTTPS or loopback.');
  }
});
