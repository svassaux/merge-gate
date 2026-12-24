import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { createServer, type Server } from 'node:net';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { GitHub, HttpError, listAll, readFile, type Api } from '../src/github.ts';
import { contentsOf } from './helpers.ts';

/** What a network failure looks like to fetch, at each point of a request. */
const failures: Record<string, () => Server> = {
  'the connection closed at once': () => createServer((socket) => socket.destroy()),
  // Headers and the start of a body, then nothing: `fetch` has resolved, the body read is what fails.
  'the body cut halfway': () =>
    createHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '100' });
      res.write('{"a":');
      setTimeout(() => res.socket?.destroy(), 10);
    }),
};

describe('the GitHub client', () => {
  for (const [label, make] of Object.entries(failures)) {
    it(`reports GitHub out of reach as an outage (status 0), after its retries, not as a refusal: ${label}`, async () => {
      const server = make();
      let requests = 0;
      server.on('connection', () => requests++);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as { port: number };
      try {
        const gh = new GitHub('t', 'o', 'r', `http://127.0.0.1:${port}`, 1);
        await assert.rejects(gh.rest('GET', '/repos/o/r/pulls/1'), (e: unknown) => {
          assert.ok(e instanceof HttpError, String(e));
          assert.deepEqual([e.status, e.transient], [0, true]);
          return true;
        });
        assert.equal(requests, 3, 'each failure is tried three times');
      } finally {
        server.close();
      }
    });
  }
});

describe('a list read from GitHub', () => {
  /** The list when GitHub answers each page as given: so many items, numbered by their place in it, or an outage. */
  const list = (...pages: (number | Error)[]) =>
    listAll<number>({
      rest: async (_method: string, path: string) => {
        const n = Number(new URL(path, 'https://api.github.com').searchParams.get('page'));
        const page = pages[n - 1] ?? new Error(`page ${n} is past the end`);
        if (page instanceof Error) throw page;
        return { status: 200, data: Array.from({ length: page }, (_, i) => 100 * (n - 1) + i + 1) };
      },
    } as unknown as Api, '/list');

  it('says why it is not whole, with what was read of it; an outage from its first page on is no list', async () => {
    const said = async (...pages: (number | Error)[]) => {
      const { items, missing } = await list(...pages);
      assert.deepEqual(items, items.map((_, i) => i + 1), 'every page read, in its order');
      return [items.length, missing];
    };
    assert.deepEqual(await said(100, 2), [102, null], 'no page is asked for after the last');
    assert.deepEqual(await said(100, 100, new Error('GitHub 502')), [200, 'GitHub 502']);
    assert.deepEqual(await said(...Array.from({ length: 31 }, () => 100)), [3_000, 'limite de 30 pages atteinte']);
    await assert.rejects(list(new Error('GitHub 502')), /GitHub 502/);
  });
});

describe('a file read from GitHub', () => {
  const real = JSON.parse(readFileSync(new URL('./fixtures/github-contents.json', import.meta.url), 'utf8')) as Record<'link' | 'file', { content: string }>;
  const read = (data: unknown) => readFile({ repoPath: (path: string) => path, rest: async () => ({ status: 200, data }) } as unknown as Api, 'a', 'main');

  it('is known for what Git holds there, unless it is a symbolic link, given as its target, or not UTF-8', async () => {
    const [file, link] = [await read(real.file), await read(real.link)];
    assert.match(file?.text ?? '', /^CONFIG_/m);
    assert.deepEqual([file?.exact, link?.exact], [true, false]);
    assert.equal(link?.text, file?.text, 'its text does not tell a link from a file');
    const latin = await read(contentsOf(Buffer.from('caf\xe9', 'latin1')));
    assert.deepEqual([latin?.text, latin?.exact], ['caf\ufffd', false]);
    assert.deepEqual(await read(contentsOf('')), { text: '', exact: true });
    assert.equal(await read(contentsOf('a\0b')), null, 'binary');
  });
});
