import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { HttpError, type Api, type Response } from '../src/github.ts';
import { LABEL } from '../src/model.ts';
import { wakeGate, wakeOn } from '../src/wake.ts';
import { CODEX_SAYS, HEAD, OLD } from './helpers.ts';

const EVENT = 'pull_request_review_thread';
const WAKE = { owner: 'svassaux', repo: 'demo', number: 7, branch: 'trunk', answered: false };

/** The webhook names the pull request and repository, not just the thread. */
function payload() {
  return {
    action: 'resolved',
    thread: {
      node_id: 'PRRT_node',
      comments: [{ id: 123, node_id: 'PRRC_node', body: 'Deferred to the next PR.', user: { login: 'svassaux' } }],
    },
    pull_request: {
      number: WAKE.number,
      state: 'open',
      labels: [{ name: LABEL }],
      head: { sha: HEAD },
    },
    repository: { name: WAKE.repo, owner: { login: WAKE.owner }, default_branch: WAKE.branch },
    installation: { id: 42 },
  };
}

describe('a resolved thread', () => {
  const cases: { name: string; event?: string; change?: (data: ReturnType<typeof payload>) => unknown; wakes: boolean }[] = [
    { name: 'wakes a labelled open pull request after resolution', wakes: true },
    { name: 'ignores an unresolved action', change: (data) => ({ ...data, action: 'unresolved' }), wakes: false },
    { name: 'ignores another event', event: 'pull_request', wakes: false },
    { name: 'ignores a pull request without the label', change: (data) => ({ ...data, pull_request: { ...data.pull_request, labels: [{ name: 'other' }] } }), wakes: false },
    { name: 'ignores a closed pull request', change: (data) => ({ ...data, pull_request: { ...data.pull_request, state: 'closed' } }), wakes: false },
    { name: 'requires a repository', change: (data) => ({ ...data, repository: undefined }), wakes: false },
    { name: 'requires an owner login', change: (data) => ({ ...data, repository: { ...data.repository, owner: {} } }), wakes: false },
    { name: 'requires a repository name', change: (data) => ({ ...data, repository: { ...data.repository, name: undefined } }), wakes: false },
    { name: 'requires a default branch', change: (data) => ({ ...data, repository: { ...data.repository, default_branch: undefined } }), wakes: false },
  ];
  for (const c of cases) {
    it(c.name, () => {
      const data = payload();
      assert.deepEqual(wakeOn(c.event ?? EVENT, c.change ? c.change(data) : data), c.wakes ? WAKE : null);
    });
  }

  it('rejects malformed payloads without throwing', () => {
    for (const data of [null, undefined, true, 7, 'resolved', [], {}, { action: 'resolved', pull_request: null }]) {
      assert.equal(wakeOn(EVENT, data), null);
    }
    for (const number of [undefined, '7', 0, -1, 1.5, NaN, Infinity]) {
      const data = payload();
      assert.equal(wakeOn(EVENT, { ...data, pull_request: { ...data.pull_request, number } }), null);
    }
    const data = payload();
    assert.equal(wakeOn(EVENT, { ...data, pull_request: { ...data.pull_request, labels: [null, {}, LABEL] } }), null);
    assert.equal(wakeOn(EVENT, { ...data, repository: { ...data.repository, default_branch: ' ' } }), null);
  });
});

/** Codex's comment on the held pull request, as GitHub's webhook delivers it. */
const comment = (body: string) => ({
  action: 'edited',
  comment: { id: 5, body, user: { login: 'chatgpt-codex-connector[bot]', id: 199175422, type: 'Bot' } },
  issue: { number: WAKE.number, state: 'open', labels: [{ name: LABEL }], pull_request: { url: 'https://api.github.com/repos/svassaux/demo/pulls/7' } },
  repository: payload().repository,
});

describe('an answer of Codex', () => {
  it('wakes the gate once the review ended or was refused', () => {
    const { limit, adminLimit, noEnvironment, noAccount, error } = CODEX_SAYS;
    for (const body of [CODEX_SAYS.completed(HEAD), CODEX_SAYS.failed(HEAD), limit, adminLimit, noEnvironment, noAccount, error]) {
      for (const action of ['created', 'edited']) {
        assert.deepEqual(wakeOn('issue_comment', { ...comment(body), action }), { ...WAKE, answered: true }, body.slice(0, 80));
      }
    }
  });

  it('wakes nothing on what is not the end of a review: the summary says it, seconds after the review itself', () => {
    for (const body of [CODEX_SAYS.running(HEAD), CODEX_SAYS.nothing(HEAD), CODEX_SAYS.securityLimit, 'Codex Review: hello', '']) {
      assert.equal(wakeOn('issue_comment', comment(body)), null, body.slice(0, 80));
    }
  });

  it('wakes the gate on a pull request it already opened without it, never on its author’s draft', () => {
    const data = comment(CODEX_SAYS.completed(HEAD));
    const on = (draft?: boolean) => wakeOn('issue_comment', { ...data, issue: { ...data.issue, labels: [], draft } });
    assert.deepEqual(on(false), { ...WAKE, answered: true });
    assert.equal(on(true), null);
    assert.deepEqual(on(), { ...WAKE, answered: true }, 'unsaid, wakeGate reads it live');
  });

  it('wakes nothing for anyone else’s words, nor for a pull request the gate does not hold', () => {
    const real = comment(CODEX_SAYS.completed(OLD));
    for (const change of [
      { action: 'deleted' },
      { comment: { ...real.comment, user: { login: 'chatgpt-codex-connector', type: 'User' } } },
      { comment: { ...real.comment, user: { login: 'chatgpt-codex-connector[bot]', type: 'User' } } },
      { comment: { ...real.comment, user: { login: 'mallory[bot]', type: 'Bot' } } },
      { comment: null },
      { issue: { ...real.issue, labels: [], draft: true } },
      { issue: { ...real.issue, state: 'closed' } },
      { issue: { ...real.issue, pull_request: undefined } },
    ]) {
      assert.equal(wakeOn('issue_comment', { ...real, ...change }), null, JSON.stringify(change));
    }
  });
});

/** Two pages expose a thread that a first-page-only read would miss, with failures tracked per attempt. */
class FakeGitHub implements Api {
  readonly owner = WAKE.owner;
  readonly repo = WAKE.repo;
  readonly reads: Record<string, unknown>[] = [];
  readonly posts: { method: string; path: string; body: unknown }[] = [];
  readonly secondResolved: boolean;
  readonly status: number | (number | Error)[];
  readonly failure: 'graphql' | 'rest' | undefined;
  readonly pageErrors: (Error | null)[] = [];
  firstNodes: ({ isResolved: boolean } | null)[] = [{ isResolved: true }];
  state = 'OPEN';
  secondState: string | undefined;
  labels = [{ name: LABEL }];
  isDraft = true;
  successfulReads = 0;

  constructor(secondResolved = true, status: number | (number | Error)[] = 204, failure?: 'graphql' | 'rest') {
    this.secondResolved = secondResolved;
    this.status = status;
    this.failure = failure;
  }

  repoPath(path: string): string {
    return `/repos/${this.owner}/${this.repo}${path}`;
  }

  async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const selection = query.replace(/\s+/g, '');
    const pullRequest = query.match(/\bpullRequest\s*\([^)]*\)\s*\{([\s\S]*)/);
    assert.ok(pullRequest);
    assert.match(pullRequest[1]!, /\bstate\b/);
    assert.match(pullRequest[1]!, /\blabels\b/);
    const reviewThreads = query.match(/\breviewThreads\s*\(([^)]*)\)/);
    assert.ok(reviewThreads);
    assert.match(reviewThreads[1]!, /\bfirst\s*:\s*100\b/);
    const after = reviewThreads[1]!.match(/\bafter\s*:\s*\$([_A-Za-z][_0-9A-Za-z]*)\b/);
    assert.ok(after);
    assert.match(selection, /nodes\{isResolved\}/);
    const pageInfo = query.match(/\bpageInfo\s*\{([^}]*)\}/);
    assert.ok(pageInfo);
    assert.match(pageInfo[1]!, /\bhasNextPage\b/);
    assert.match(pageInfo[1]!, /\bendCursor\b/);
    assert.match(selection, /labels\(first:100\)\{nodes\{name\}\}/);
    const second = this.successfulReads === 1;
    assert.ok(this.successfulReads < 2);
    assert.deepEqual(variables, { owner: WAKE.owner, name: WAKE.repo, number: WAKE.number, [after[1]!]: second ? 'cursor-1' : null });
    this.reads.push(variables);
    if (this.failure === 'graphql') throw new Error('GraphQL unavailable');
    const error = this.pageErrors.shift();
    if (error) throw error;
    this.successfulReads++;
    return {
      repository: {
        pullRequest: {
          state: second ? this.secondState ?? this.state : this.state,
          isDraft: this.isDraft,
          labels: { nodes: this.labels },
          reviewThreads: {
            nodes: second ? [{ isResolved: this.secondResolved }] : this.firstNodes,
            pageInfo: { hasNextPage: !second, endCursor: second ? null : 'cursor-1' },
          },
        },
      },
    } as T;
  }

  async rest<T>(method: string, path: string, body?: unknown): Promise<Response<T>> {
    this.posts.push({ method, path, body: structuredClone(body) });
    if (this.failure === 'rest') throw new Error('dispatch refused');
    const status = Array.isArray(this.status) ? this.status[this.posts.length - 1]! : this.status;
    if (status instanceof Error) throw status;
    return { status, data: null as T };
  }
}

describe('wakeGate', () => {
  it('dispatches exactly once when both pages have no unresolved threads', async () => {
    const gh = new FakeGitHub();
    const logs: string[] = [];
    assert.equal(await wakeGate(gh, WAKE, (message) => logs.push(message)), 'dispatched');
    assert.equal(gh.reads.length, 2);
    assert.deepEqual(gh.posts, [{
      method: 'POST',
      path: '/repos/svassaux/demo/actions/workflows/merge-gate.yml/dispatches',
      body: { ref: 'trunk', inputs: { pr: '7' } },
    }]);
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /dispatched/);
  });

  it('dispatches on Codex’s answer whatever the threads say: those it opened are what the gate must see', async () => {
    const gh = new FakeGitHub(false);
    assert.equal(await wakeGate(gh, { ...WAKE, answered: true }, () => undefined), 'dispatched');
    assert.equal(gh.reads.length, 1, 'still open and held, read once');
    assert.equal(gh.posts.length, 1);
  });

  it('dispatches Codex’s late answer on a pull request opened without it, not on an unlabelled draft', async () => {
    for (const [isDraft, outcome] of [[false, 'dispatched'], [true, 'skipped']] as const) {
      const gh = new FakeGitHub(false);
      gh.labels = [];
      gh.isDraft = isDraft;
      assert.equal(await wakeGate(gh, { ...WAKE, answered: true }, () => undefined), outcome);
    }
    const opened = new FakeGitHub();
    opened.labels = [];
    opened.isDraft = false;
    assert.equal(await wakeGate(opened, WAKE, () => undefined), 'skipped', 'a resolved thread alone reopens nothing');
  });

  it('does not dispatch when the second page has an unresolved thread', async () => {
    const gh = new FakeGitHub(false);
    const logs: string[] = [];
    assert.equal(await wakeGate(gh, WAKE, (message) => logs.push(message)), 'threads-open');
    assert.equal(gh.reads.length, 2);
    assert.deepEqual(gh.posts, []);
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /threads-open.*unresolved thread present/);
  });

  it('stops at an unresolved first page even when the second page is all resolved', async () => {
    const gh = new FakeGitHub();
    gh.firstNodes = [{ isResolved: false }];
    const logs: string[] = [];
    assert.equal(await wakeGate(gh, WAKE, (message) => logs.push(message)), 'threads-open');
    assert.equal(gh.reads.length, 1);
    assert.deepEqual(gh.posts, []);
    assert.deepEqual(logs, ['gate wake: threads-open (unresolved thread present)']);
  });

  it('returns failed for a null thread node without dispatching', async () => {
    const gh = new FakeGitHub();
    gh.firstNodes = [{ isResolved: true }, null];
    const logs: string[] = [];
    assert.equal(await wakeGate(gh, WAKE, (message) => logs.push(message)), 'failed');
    assert.equal(gh.reads.length, 1);
    assert.deepEqual(gh.posts, []);
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /failed.*null node/);
  });

  it('skips a pull request closed since the webhook without dispatching', async () => {
    const gh = new FakeGitHub();
    gh.state = 'CLOSED';
    const logs: string[] = [];
    assert.equal(await wakeGate(gh, WAKE, (message) => logs.push(message)), 'skipped');
    assert.equal(gh.reads.length, 1);
    assert.deepEqual(gh.posts, []);
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /skipped.*CLOSED/);
  });

  it('skips a pull request closed on the second page without dispatching', async () => {
    const gh = new FakeGitHub();
    gh.secondState = 'CLOSED';
    const logs: string[] = [];
    assert.equal(await wakeGate(gh, WAKE, (message) => logs.push(message)), 'skipped');
    assert.equal(gh.reads.length, 2);
    assert.deepEqual(gh.posts, []);
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /skipped.*CLOSED/);
  });

  it('skips a pull request handed back since the webhook without dispatching', async () => {
    const gh = new FakeGitHub();
    gh.labels = [{ name: 'other' }];
    const logs: string[] = [];
    assert.equal(await wakeGate(gh, WAKE, (message) => logs.push(message)), 'skipped');
    assert.equal(gh.reads.length, 1);
    assert.deepEqual(gh.posts, []);
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /skipped.*no longer carries merge-gate/);
  });

  for (const second of [false, true]) {
    it(`retries a thrown ${second ? 'second' : 'first'} page once with the same cursor`, async () => {
      const gh = new FakeGitHub();
      if (second) gh.pageErrors.push(null);
      gh.pageErrors.push(new Error('GraphQL unavailable'));
      const logs: string[] = [];
      assert.equal(await wakeGate(gh, WAKE, (message) => logs.push(message), 0), 'dispatched');
      assert.equal(gh.reads.length, 3);
      const at = second ? 1 : 0;
      assert.deepEqual(gh.reads[at], gh.reads[at + 1]);
      assert.equal(gh.posts.length, 1);
      assert.deepEqual(logs, ['gate wake: dispatched']);
    });

    it(`returns failed after two thrown reads of the ${second ? 'second' : 'first'} page`, async () => {
      const gh = new FakeGitHub();
      if (second) gh.pageErrors.push(null);
      gh.pageErrors.push(new Error('GraphQL unavailable'), new Error('GraphQL unavailable'));
      const logs: string[] = [];
      assert.equal(await wakeGate(gh, WAKE, (message) => logs.push(message), 0), 'failed');
      assert.equal(gh.reads.length, second ? 3 : 2);
      const at = second ? 1 : 0;
      assert.deepEqual(gh.reads[at], gh.reads[at + 1]);
      assert.deepEqual(gh.posts, []);
      assert.equal(logs.length, 1);
      assert.match(logs[0]!, /failed.*GraphQL unavailable/);
    });
  }

  it('does not retry a page read that throws a non-transient HttpError', async () => {
    const gh = new FakeGitHub();
    gh.pageErrors.push(new HttpError(403, 'forbidden'));
    const logs: string[] = [];
    assert.equal(await wakeGate(gh, WAKE, (message) => logs.push(message)), 'failed');
    assert.equal(gh.reads.length, 1);
    assert.deepEqual(gh.posts, []);
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /failed.*forbidden/);
  });

  it('dispatches both wakes of the same PR, leaving duplicates to the gate concurrency', async () => {
    const wakes = [new FakeGitHub(), new FakeGitHub()];
    const outcomes = await Promise.all(wakes.map((gh) => wakeGate(gh, WAKE, () => {})));
    assert.deepEqual(outcomes, ['dispatched', 'dispatched']);
    for (const gh of wakes) {
      assert.equal(gh.reads.length, 2);
      assert.equal(gh.posts.length, 1);
    }
    assert.deepEqual(wakes[0]!.posts, wakes[1]!.posts);
  });

  it('retries a 503 once and dispatches when the second POST answers 204', async () => {
    const gh = new FakeGitHub(true, [503, 204]);
    const logs: string[] = [];
    assert.equal(await wakeGate(gh, WAKE, (message) => logs.push(message), 0), 'dispatched');
    assert.equal(gh.reads.length, 2);
    assert.equal(gh.posts.length, 2);
    assert.deepEqual(gh.posts[0], gh.posts[1]);
    assert.deepEqual(logs, ['gate wake: dispatched']);
  });

  it('waits the default 5000 ms before retrying a 503', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.after(() => t.mock.timers.reset());
    const gh = new FakeGitHub(true, [503, 204]);
    const logs: string[] = [];
    const result = wakeGate(gh, WAKE, (message) => logs.push(message));
    await setImmediate();
    assert.equal(gh.posts.length, 1);
    assert.deepEqual(logs, []);
    t.mock.timers.tick(4999);
    await setImmediate();
    await setImmediate();
    assert.equal(gh.posts.length, 1);
    t.mock.timers.tick(1);
    await setImmediate();
    await setImmediate();
    assert.equal(gh.posts.length, 2);
    assert.equal(await result, 'dispatched');
    assert.deepEqual(gh.posts[0], gh.posts[1]);
    assert.deepEqual(logs, ['gate wake: dispatched']);
  });

  it('retries a thrown POST once and dispatches when the second POST answers 204', async () => {
    const gh = new FakeGitHub(true, [new Error('network unavailable'), 204]);
    const logs: string[] = [];
    assert.equal(await wakeGate(gh, WAKE, (message) => logs.push(message), 0), 'dispatched');
    assert.equal(gh.reads.length, 2);
    assert.equal(gh.posts.length, 2);
    assert.deepEqual(gh.posts[0], gh.posts[1]);
    assert.deepEqual(logs, ['gate wake: dispatched']);
  });

  it('returns failed without throwing when dispatch answers 403', async () => {
    const gh = new FakeGitHub(true, 403);
    const logs: string[] = [];
    assert.equal(await wakeGate(gh, WAKE, (message) => logs.push(message), 0), 'failed');
    assert.equal(gh.posts.length, 1);
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /failed.*403/);
  });

  it('returns failed after exactly two POSTs answering 503', async () => {
    const gh = new FakeGitHub(true, [503, 503]);
    const logs: string[] = [];
    assert.equal(await wakeGate(gh, WAKE, (message) => logs.push(message), 0), 'failed');
    assert.equal(gh.reads.length, 2);
    assert.equal(gh.posts.length, 2);
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /failed.*503/);
  });

  for (const failure of ['graphql', 'rest'] as const) {
    it(`logs a thrown ${failure} error without rejecting`, async () => {
      const gh = new FakeGitHub(true, 204, failure);
      const logs: string[] = [];
      assert.equal(await wakeGate(gh, WAKE, (message) => logs.push(message), 0), 'failed');
      assert.equal(gh.posts.length, failure === 'graphql' ? 0 : 2);
      assert.equal(gh.reads.length, 2);
      assert.equal(logs.length, 1);
      assert.match(logs[0]!, failure === 'graphql' ? /failed.*GraphQL unavailable/ : /failed.*dispatch refused/);
    });
  }
});
