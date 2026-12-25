import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { AppAuth } from './app-auth.ts';
import { GitHub, HttpError } from './github.ts';
import { wakeGate, wakeOn } from './wake.ts';

function required(name: string): string {
  const value = process.env[name];
  if (!value?.trim()) {
    console.error(`Missing required environment variable: ${name}`);
    process.exit(1);
  }
  return value;
}

const auth = new AppAuth(required('APP_ID'), required('APP_PRIVATE_KEY'));
const secret = required('WEBHOOK_SECRET');
const repos = [...new Set(required('REPOS').split(',').map((r) => r.trim().toLowerCase()))];
if (repos.some((r) => !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(r))) {
  console.error('Invalid REPOS: expected a comma-separated owner/name allowlist');
  process.exit(1);
}
const port = Number(process.env['PORT'] ?? 8080);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('Invalid PORT: expected an integer from 1 to 65535');
  process.exit(1);
}
const pendingWakes = new Set<Promise<void>>();
const MAX_BODY = 5 * 1024 * 1024;

function logLine(key: string, message: string): void {
  console.log(`${new Date().toISOString()} ${key} ${message.replace(/[\r\n]+/g, ' ')}`);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function allowed(owner: string, repo: string): boolean {
  return repos.includes(`${owner}/${repo}`.toLowerCase());
}

function equalSecret(actual: string, expected: string): boolean {
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function handleWebhook(raw: Buffer, event: string): Promise<void> {
  try {
    const wake = wakeOn(event, JSON.parse(raw.toString('utf8')));
    if (!wake || !allowed(wake.owner, wake.repo)) return;
    const key = `${wake.owner}/${wake.repo}#${wake.number}`;
    let token: string;
    try {
      token = await auth.installationToken(wake.owner, wake.repo);
    } catch (error) {
      if (error instanceof HttpError && !error.transient) {
        logLine(key, `wake token failed: ${errorText(error)}`);
        return;
      }
      logLine(key, `wake token error: ${errorText(error)}; retrying in 5 s`);
      await new Promise<void>((resolve) => setTimeout(resolve, 5_000));
      try {
        token = await auth.installationToken(wake.owner, wake.repo);
      } catch (error) {
        logLine(key, `wake token failed: ${errorText(error)}`);
        return;
      }
    }
    const gh = new GitHub(token, wake.owner, wake.repo);
    await wakeGate(gh, wake, (message) => logLine(key, message));
  } catch (error) {
    logLine('webhook', `error: ${errorText(error)}`);
  }
}

const server = createServer((req, res) => {
  void (async () => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200).end('ok');
      return;
    }
    if (req.method === 'POST' && url.pathname === '/webhook') {
      const event = String(req.headers['x-github-event'] ?? '');
      // The body is buffered before its signature can be checked: cap it so an unsigned flood cannot exhaust memory (GitHub caps payloads at 25 MB; a pull request event is far smaller).
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buf.length;
        if (size > MAX_BODY) {
          res.writeHead(413).end('payload too large');
          req.destroy();
          return;
        }
        chunks.push(buf);
      }
      const raw = Buffer.concat(chunks);
      const expected = `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;
      if (!equalSecret(String(req.headers['x-hub-signature-256'] ?? ''), expected)) {
        res.writeHead(401).end('unauthorized');
        return;
      }
      res.writeHead(event === 'ping' ? 200 : 202).end(event === 'ping' ? 'ok' : 'accepted');
      // Track before the deferred handler starts: shutdown waits for an accepted wake, up to its 10 s bound.
      const pending = new Promise<void>((resolve) => {
        setImmediate(() => { resolve(handleWebhook(raw, event)); });
      });
      pendingWakes.add(pending);
      try {
        await pending;
      } finally {
        pendingWakes.delete(pending);
      }
      return;
    }
    res.writeHead(404).end('not found');
  })().catch((error: unknown) => {
    logLine('http', `error: ${errorText(error)}`);
    if (!res.headersSent) res.writeHead(400);
    res.end();
  });
});

server.on('error', (error) => {
  logLine('server', `error: ${errorText(error)}`);
});
server.listen(port, () => logLine('server', `listening on ${port}`));

process.once('SIGTERM', () => {
  server.close(() => {
    void Promise.allSettled([...pendingWakes]).then(() => process.exit(0));
  });
  // Bound shutdown if an incoming connection or a pending wake never finishes.
  setTimeout(() => {
    server.closeAllConnections();
    process.exit(0);
  }, 10_000).unref();
});
