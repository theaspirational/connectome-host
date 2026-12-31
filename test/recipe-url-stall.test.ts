import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { createServer, type Server, type Socket } from 'node:net';
import { loadRecipe } from '../src/recipe.js';

const recipeWith = (systemPrompt: string): string => JSON.stringify({ name: 'R', agent: { name: 'r', systemPrompt } });
const HEAD = 'HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n';
const whole = (body: string): string => `${HEAD}content-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`;

describe('a recipe URL that stalls', () => {
  const sockets: Socket[] = [];
  let answers: Record<string, string>;
  let server: Server;
  let base: string;
  let timeout: ReturnType<typeof spyOn<typeof AbortSignal, 'timeout'>>;

  beforeEach(async () => {
    answers = {};
    server = createServer((socket) => {
      sockets.push(socket);
      socket.on('error', () => {});
      socket.on('data', (data) => {
        const answer = answers[String(data).split(' ')[1]!];
        if (answer !== undefined) socket.write(answer);
      });
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const real = AbortSignal.timeout.bind(AbortSignal);
    timeout = spyOn(AbortSignal, 'timeout').mockImplementation(() => real(200));
  });

  afterEach(() => {
    timeout.mockRestore();
    for (const socket of sockets.splice(0)) socket.destroy();
    server.close();
  });

  async function refusal(url: string): Promise<string> {
    return Promise.race([
      loadRecipe(url).then(() => 'it loaded', (error: Error) => error.message),
      Bun.sleep(3_000).then(() => 'still waiting'),
    ]);
  }

  test('before it answers fails the load, naming the URL', async () => {
    const url = `${base}/recipe.json`;
    expect(await refusal(url)).toBe(`Failed to fetch recipe from ${url}: no complete answer within 30 s`);
    expect(timeout.mock.calls).toEqual([[30_000]]);
  });

  test('in the middle of the body fails the load too', async () => {
    const url = `${base}/recipe.json`;
    answers['/recipe.json'] = `${HEAD}content-length: 1000\r\n\r\n{"name":`;
    expect(await refusal(url)).toBe(`Failed to fetch recipe from ${url}: no complete answer within 30 s`);
  });

  test('as the system prompt of a recipe that answers fails the load, naming the prompt\'s URL', async () => {
    answers['/recipe.json'] = whole(recipeWith(`${base}/prompt.md`));
    expect(await refusal(`${base}/recipe.json`))
      .toBe(`Failed to fetch system prompt from ${base}/prompt.md: no complete answer within 30 s`);
  });

  test('is not what a URL that answers looks like: both load', async () => {
    answers['/recipe.json'] = whole(`\uFEFF${recipeWith(`${base}/prompt.md`)}`);
    answers['/prompt.md'] = whole('Be kind.');
    expect((await loadRecipe(`${base}/recipe.json`)).agent.systemPrompt).toBe('Be kind.');
  });
});
