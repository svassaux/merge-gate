import { sign } from 'node:crypto';

export function normalizePem(raw: string): string {
  return raw.replace(/\\n/g, '\n');
}

export function appJwt(appId: string, privateKeyPem: string, nowS = Math.floor(Date.now() / 1000)): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ iat: nowS - 60, exp: nowS + 540, iss: appId })).toString('base64url');
  const input = `${header}.${payload}`;
  const signature = sign('RSA-SHA256', Buffer.from(input), normalizePem(privateKeyPem)).toString('base64url');
  return `${input}.${signature}`;
}

export class AppAuth {
  readonly #appId: string;
  readonly #privateKeyPem: string;
  readonly #apiUrl: string;
  readonly #tokens = new Map<number, { token: string; expiresAt: number }>();
  #login: string | null = null;

  constructor(appId: string, privateKeyPem: string, apiUrl = 'https://api.github.com') {
    this.#appId = appId;
    this.#privateKeyPem = normalizePem(privateKeyPem);
    this.#apiUrl = apiUrl.replace(/\/+$/, '');
  }

  async installationToken(owner: string, repo: string): Promise<string> {
    const installation = await this.#request<{ id: number }>('GET', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/installation`);
    if (!Number.isSafeInteger(installation.id) || installation.id <= 0) throw new Error('GitHub App: invalid installation id');
    const cached = this.#tokens.get(installation.id);
    // A review may run 20 minutes before it posts with this token (an installation token lives 60):
    // reuse one only while it has 30 minutes left.
    if (cached && Date.now() < cached.expiresAt - 30 * 60_000) return cached.token;
    const result = await this.#request<{ token: string; expires_at: string }>('POST', `/app/installations/${installation.id}/access_tokens`);
    const expiresAt = Date.parse(result.expires_at);
    if (!result.token || !Number.isFinite(expiresAt)) throw new Error('GitHub App: invalid installation token response');
    this.#tokens.set(installation.id, { token: result.token, expiresAt });
    return result.token;
  }

  async appLogin(): Promise<string> {
    if (this.#login) return this.#login;
    const app = await this.#request<{ slug: string }>('GET', '/app');
    if (!app.slug) throw new Error('GitHub App: response has no slug');
    this.#login = `${app.slug}[bot]`;
    return this.#login;
  }

  async #request<T>(method: string, path: string): Promise<T> {
    const response = await fetch(`${this.#apiUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${appJwt(this.#appId, this.#privateKeyPem)}`,
        accept: 'application/vnd.github+json',
        'user-agent': 'merge-gate-reviewer',
        'x-github-api-version': '2022-11-28',
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`GitHub App: ${method} ${path} returned ${response.status} ${response.statusText}`);
    return await response.json() as T;
  }
}
