import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { anchor, annotate } from '../src/diff.ts';
import type { Api, Response } from '../src/github.ts';
import { ASKED_MARK, LOVABLE_MARK, unreadPaths } from '../src/model.ts';
import { COMPARE_SCHEMA, FINDINGS_FACTS_SCHEMA, VERDICTS_SCHEMA } from '../src/prompts.ts';
import { RelayError, type JsonAnswer, type JsonRequest, type Relay } from '../src/relay.ts';
import { DEEP, reviewWithLovable, SECOND, WIDE, type ReviewOptions } from '../src/review.ts';
import { mentionsApp } from '../src/reviewer.ts';

/** A real patch and its head file (merge-gate #5): the review reads it as it would read GitHub's. */
const real = (
  JSON.parse(readFileSync(new URL('./fixtures/merge-gate-5-patch.json', import.meta.url), 'utf8')) as {
    files: { path: string; patch: string; content: string }[];
  }
).files[0]!;
const ann = annotate(real.patch);
const ADDED = [...ann.added].sort((a, b) => a - b);
const CONTEXT = [...ann.commentable].filter((n) => !ann.added.has(n)).sort((a, b) => a - b);
const HEAD = 'c'.repeat(40);

interface Posted {
  body: string;
  comments: { path: string; line: number; side: string; body: string }[];
}

/** A repository holding one pull request: the real file, a lock file, and whatever the review posts. */
class FakeRepo implements Api {
  readonly owner = 'svassaux';
  readonly repo = 'demo';
  head = HEAD;
  files = [
    { filename: real.path, status: 'modified', patch: real.patch },
    { filename: 'pnpm-lock.yaml', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' },
  ];
  /** The pull request no longer answers (404). */
  gone = false;
  /** What GitHub answers the list of files with, when it refuses it. */
  filesStatus = 200;
  /** Statuses the review POST gets in turn; 200 once they run out. */
  reviewAnswers: number[] = [];
  /** Reviews already on the pull request, as GitHub lists them. */
  existing: { id?: number; user: { login: string }; state: string; commit_id?: string; body?: string }[] = [];
  /** Review comments already on the pull request, as GitHub lists them. */
  existingComments: { pull_request_review_id: number; path: string; line: number }[] = [];
  readonly posted: Posted[] = [];
  /** Comments posted on the pull request, in order. */
  readonly said: string[] = [];
  /** Statuses the comment POST gets in turn; 201 once they run out. */
  commentAnswers: number[] = [];

  repoPath(path: string): string {
    return `/repos/${this.owner}/${this.repo}${path}`;
  }

  async graphql<T>(): Promise<T> {
    throw new Error('the review reads nothing through GraphQL');
  }

  async rest<T>(method: string, path: string, body?: unknown): Promise<Response<T>> {
    const short = path.replace(this.repoPath(''), '');
    const ok = (data: unknown) => ({ status: 200, data: data as T });
    if (method === 'GET' && short === '/pulls/9' && this.gone) return { status: 404, data: null as T };
    if (method === 'GET' && short === '/pulls/9') {
      return ok({ title: 'A change', body: 'What it does.', head: { sha: this.head }, changed_files: this.files.length });
    }
    if (method === 'GET' && short.startsWith('/pulls/9/files')) {
      if (this.filesStatus !== 200) return { status: this.filesStatus, data: { message: 'Sorry, the diff exceeded the maximum number of files' } as T };
      // As GitHub lists them: 3,000 at most, and 200 all the same past them.
      return ok(paged(this.files.slice(0, 3_000), short));
    }
    if (method === 'GET' && short.startsWith('/contents/')) {
      const file = decodeURIComponent(short.slice('/contents/'.length).split('?')[0] ?? '');
      return file === real.path
        ? ok({ type: 'file', encoding: 'base64', content: Buffer.from(real.content).toString('base64') })
        : { status: 404, data: null as T };
    }
    if (method === 'GET' && short.startsWith('/pulls/9/reviews')) return ok(paged(this.existing, short));
    if (method === 'GET' && short.startsWith('/pulls/9/comments')) return ok(paged(this.existingComments, short));
    if (method === 'POST' && short === '/pulls/9/reviews') {
      this.posted.push(body as Posted);
      return { status: this.reviewAnswers.shift() ?? 200, data: null as T };
    }
    if (method === 'POST' && short === '/issues/9/comments') {
      const status = this.commentAnswers.shift() ?? 201;
      if (status === 201) this.said.push((body as { body: string }).body);
      return { status, data: null as T };
    }
    throw new Error(`unexpected ${method} ${short}`);
  }
}

/** One page of a list, as GitHub serves it: `per_page` items a page, 30 when none is asked and 100 at most; the first page when none is asked. */
const paged = <T>(list: T[], path: string): T[] => {
  const page = Number(/[?&]page=(\d+)/.exec(path)?.[1] ?? 1);
  const per = Math.min(100, Number(/[?&]per_page=(\d+)/.exec(path)?.[1] ?? 30));
  return list.slice((page - 1) * per, page * per);
};

interface Proposed {
  line: number;
  severity: 'high' | 'medium' | 'low';
  title: string;
}

/**
 * A relay whose finders propose `findings` (one model only, the deep one unless `finder` says otherwise, so
 * each is proposed once) and whose verifier keeps every candidate whose title does not say "reject". `fail`
 * throws for a call it names; `onCall` lets a test move its clock as the calls take their time.
 */
class FakeRelay implements Relay {
  readonly calls: { model: string; effort: string | null; verify: boolean; user: string; system: string }[] = [];
  findings: Proposed[] = [];
  finder: string = DEEP.id;
  onCall: () => void = () => undefined;
  fail: (req: JsonRequest, n: number) => RelayError | null = () => null;
  /** What a search answers instead of its findings, call by call: valid JSON off the schema. */
  offSchema: ((n: number) => unknown) | null = null;
  /** The model whose verifications answer `{}`, valid JSON off the schema. */
  offSchemaVerifier: string | null = null;
  /** The facts a first reader notes on its part, when the review asks for them. */
  facts: (req: JsonRequest) => unknown[] = () => [];
  /** What a comparison of the parts' notes finds. */
  compared: (Proposed & { path: string; other_path: string; other_line: number })[] = [];
  /** Where the verifier moves a candidate it keeps: where its finder put it, unless a test says otherwise. */
  relocate: (c: { path: string; line: number }) => { path: string; line: number } = (c) => c;

  async json<T>(req: JsonRequest): Promise<JsonAnswer<T>> {
    const verify = req.schema === VERDICTS_SCHEMA;
    this.calls.push({ model: req.model, effort: req.effort, verify, user: req.user, system: req.system });
    this.onCall();
    const error = this.fail(req, this.calls.length);
    if (error) throw error;
    const done = (value: unknown) => ({ value: value as T, usage: { prompt: 100, completion: 10, reasoning: 5 }, model: req.model, ms: 1000 });
    if (!verify) {
      if (this.offSchema) return done(this.offSchema(this.calls.length));
      if (req.schema === COMPARE_SCHEMA) return done({ findings: this.compared.map((f) => ({ category: 'drift', explanation: `Because ${f.title}.`, fix: 'Fix it.', ...f })) });
      const facts = req.schema === FINDINGS_FACTS_SCHEMA ? { facts: this.facts(req) } : {};
      const findings = req.model === this.finder && !req.system.includes('across files') ? this.findings : [];
      return done({
        findings: findings.map((f) => ({ path: real.path, category: 'logic', explanation: `Because ${f.title}.`, fix: 'Fix it.', ...f })),
        ...facts,
      });
    }
    if (req.model === this.offSchemaVerifier) return done({});
    const candidates = JSON.parse(req.user.slice(req.user.indexOf('[', req.user.indexOf('===== CANDIDATE FINDINGS')))) as (Proposed & { id: number; path: string })[];
    // A candidate whose title says "passed over" gets no verdict, as a verifier may forget one; one that
    // says "no keep" a verdict with neither a yes nor a no.
    const judged = candidates.filter((c) => !c.title.includes('passed over'));
    return done({
      verdicts: judged.map((c) => (c.title.includes('no keep') ? { ...c, reason: 'traced' } : { ...c, ...this.relocate(c), keep: !c.title.includes('reject'), reason: 'traced' })),
    });
  }
}

const options: ReviewOptions = { clock: () => 0, sleep: async () => undefined };
/** No test waits on a real timer: the pause between two passes is skipped unless a test moves its own clock in it. */
const review = (gh: FakeRepo, relay: Relay, opts = options) =>
  reviewWithLovable(gh, relay, { number: 9, head: HEAD, why: 'crédits épuisés' }, { sleep: async () => undefined, ...opts });

describe('the Lovable review', () => {
  it('opens a thread on each verified finding, at the line it cites, and nothing for a rejected one', async () => {
    const gh = new FakeRepo();
    const relay = new FakeRelay();
    relay.findings = [
      { line: ADDED[0]!, severity: 'high', title: 'a real defect' },
      { line: ADDED[1]!, severity: 'medium', title: 'please reject me' },
      { line: ADDED[2]!, severity: 'low', title: 'a minor one' },
    ];
    const outcome = await review(gh, relay);
    assert.deepEqual(outcome.kind === 'reviewed' && outcome.threads, 1);
    const posted = gh.posted[0];
    assert.ok(posted);
    assert.ok(posted.body.startsWith(`${LOVABLE_MARK} head=${HEAD} -->`), 'the gate reads its own review back by this marker');
    assert.deepEqual(posted.comments.map((c) => [c.path, c.line, c.side]), [[real.path, ADDED[0], 'RIGHT']]);
    assert.match(posted.comments[0]?.body ?? '', /a real defect/);
    assert.match(posted.body, /a minor one/, 'a minor finding goes into the body');
    assert.doesNotMatch(JSON.stringify(posted), /please reject me/);
    // Every chunk by the two families and the third reader; the lock file is never read.
    assert.deepEqual(new Set(relay.calls.filter((c) => !c.verify).map((c) => c.model)), new Set([DEEP.id, WIDE.id, SECOND.id]));
    assert.match(posted.body, /pnpm-lock\.yaml/);
    // Named to the models, so that none reports a lock file or a build as not updated (seen on merge-gate #5).
    assert.ok(relay.calls.every((c) => /not shown here .*: pnpm-lock\.yaml \(modified\)/.test(c.user)));
  });

  it('moves a line cited just off the diff onto the diff, and one far from it into the body', async () => {
    const gh = new FakeRepo();
    const relay = new FakeRelay();
    const near = Math.max(...ann.commentable) + 1; // just past the last hunk
    const far = Math.max(...ann.commentable) + 50;
    relay.findings = [
      { line: near, severity: 'high', title: 'just off' },
      { line: far, severity: 'high', title: 'far away' },
    ];
    await review(gh, relay);
    const [posted] = gh.posted;
    assert.deepEqual(posted?.comments.map((c) => c.line), [anchor(near, ann)]);
    assert.ok(ann.commentable.has(posted?.comments[0]?.line ?? 0));
    assert.match(posted?.body ?? '', /far away/);
  });

  it('when GitHub refuses a comment’s line (422): the context-line threads go into the body, then every thread', async () => {
    const gh = new FakeRepo();
    gh.reviewAnswers = [422, 422];
    const relay = new FakeRelay();
    relay.findings = [
      { line: ADDED[0]!, severity: 'high', title: 'on an added line' },
      { line: CONTEXT[0]!, severity: 'high', title: 'on a context line' },
    ];
    const outcome = await review(gh, relay);
    assert.deepEqual(gh.posted.map((p) => p.comments.length), [2, 1, 0]);
    assert.match(gh.posted[1]?.body ?? '', /on a context line/);
    assert.match(gh.posted[2]?.body ?? '', /on an added line/);
    assert.deepEqual(outcome.kind === 'reviewed' && outcome.threads, 0);
  });

  it('stops at the first answer that says no credit, and posts nothing', async () => {
    const gh = new FakeRepo();
    const relay = new FakeRelay();
    relay.fail = () => new RelayError('credits', 402, 'relais 402');
    const outcome = await review(gh, relay);
    assert.deepEqual(outcome.kind === 'failed' && outcome.failure, 'credits');
    assert.equal(gh.posted.length, 0);
    // The calls already started when the first 402 came back, and no other.
    assert.ok(relay.calls.length <= 3, String(relay.calls.length));
  });

  it('asks again one effort lower when a call times out, and starts lower once a model timed out twice', async () => {
    const gh = new FakeRepo();
    // A second file, so the deep model also reads the whole diff: three of its calls in a row.
    gh.files.push({ filename: 'src/extra.ts', status: 'added', patch: '@@ -0,0 +1,2 @@\n+export const a = 1;\n+export const b = 2;' });
    const relay = new FakeRelay();
    relay.findings = [{ line: ADDED[0]!, severity: 'high', title: 'a real defect' }];
    relay.fail = (req) => (req.model === DEEP.id && req.effort === 'high' ? new RelayError('timeout', 524, 'relais 524') : null);
    // A third file in a chunk of its own: the deep model reads it after its second timeout.
    gh.files.push(filler('src/third.ts', 3));
    const outcome = await review(gh, relay, { ...options, limits: { concurrency: 1, chunk: 3_000 } });
    assert.equal(outcome.kind, 'reviewed');
    const deep = relay.calls.filter((c) => c.model === DEEP.id).map((c) => `${c.verify ? 'verify' : 'search'}:${c.effort}`);
    // The pass over the whole diff starts at medium. High times out on the first two chunks, medium answers;
    // after the second timeout every search starts at medium. The verification, smaller calls, starts at the
    // top again.
    assert.deepEqual(deep, [
      'search:medium',
      'search:high',
      'search:medium',
      'search:high',
      'search:medium',
      'search:medium',
      'search:medium',
      'verify:high',
      'verify:medium',
    ]);
  });

  it('when the verifier never judged them: an important candidate still gets its thread, said unverified; a medium one is listed', async () => {
    const gh = new FakeRepo();
    const relay = new FakeRelay();
    relay.findings = [
      { line: ADDED[0]!, severity: 'high', title: 'unjudged high' },
      { line: ADDED[1]!, severity: 'medium', title: 'unjudged medium' },
    ];
    relay.fail = (req) => (req.schema === VERDICTS_SCHEMA ? new RelayError('error', 500, 'relais 500') : null);
    const outcome = await review(gh, relay);
    assert.equal(outcome.kind, 'reviewed');
    const [posted] = gh.posted;
    assert.deepEqual(posted?.comments.map((c) => c.line), [ADDED[0]]);
    assert.match(posted?.comments[0]?.body ?? '', /unjudged high\*\* · importante · non vérifiée/);
    assert.match(posted?.body ?? '', /Non vérifiées[\s\S]*unjudged medium/);
  });

  it('a candidate the verifier passed over stands unverified, not rejected: an important one in a thread, a medium one listed', async () => {
    const gh = new FakeRepo();
    const relay = new FakeRelay();
    relay.findings = [
      { line: ADDED[0]!, severity: 'high', title: 'passed over high' },
      { line: ADDED[1]!, severity: 'medium', title: 'passed over medium' },
      { line: ADDED[2]!, severity: 'high', title: 'reject this one' },
      { line: ADDED[1]!, severity: 'medium', title: 'no keep medium' },
    ];
    const outcome = await review(gh, relay);
    assert.equal(outcome.kind, 'reviewed');
    const [posted] = gh.posted;
    assert.deepEqual(posted?.comments.map((c) => c.line), [ADDED[0]]);
    assert.match(posted?.comments[0]?.body ?? '', /passed over high\*\* · importante · non vérifiée/);
    assert.match(posted?.body ?? '', /Non vérifiées[\s\S]*passed over medium/);
    assert.match(posted?.body ?? '', /Non vérifiées[\s\S]*no keep medium/, 'a verdict without a yes or a no rejects nothing');
    assert.match(posted?.body ?? '', /0 retenue\(s\) et 1 écartée\(s\) à la vérification, 3 non vérifiée\(s\)/);
  });

  it('two findings on one line: the most severe opens the thread, the other goes into the body', async () => {
    const gh = new FakeRepo();
    const relay = new FakeRelay();
    relay.findings = [
      { line: ADDED[0]!, severity: 'medium', title: 'second on the line' },
      { line: ADDED[0]!, severity: 'high', title: 'first on the line' },
    ];
    await review(gh, relay);
    const [posted] = gh.posted;
    assert.deepEqual(posted?.comments.map((c) => c.line), [ADDED[0]]);
    assert.match(posted?.comments[0]?.body ?? '', /first on the line/);
    assert.match(posted?.body ?? '', /Hors fil[\s\S]*second on the line/);
  });

  it('stopped halfway by no credit: posts what it found for information, without the mark, and fails', async () => {
    const gh = new FakeRepo();
    const relay = new FakeRelay();
    relay.findings = [{ line: ADDED[0]!, severity: 'high', title: 'found before the stop' }];
    relay.finder = WIDE.id;
    // The first reader answers the one chunk, then every call says no credit: no verification runs.
    relay.fail = (_req, n) => (n > 1 ? new RelayError('credits', 402, 'relais 402') : null);
    const outcome = await review(gh, relay, { ...options, limits: { concurrency: 1 } });
    assert.deepEqual(outcome.kind === 'failed' && [outcome.failure, outcome.threads], ['credits', 1]);
    const [posted] = gh.posted;
    assert.ok(posted && !posted.body.includes(LOVABLE_MARK), 'not counted as the pull request’s review');
    assert.match(posted?.body ?? '', /^### Relecture Lovable interrompue/);
    assert.match(posted?.comments[0]?.body ?? '', /found before the stop[\s\S]*non vérifiée/);
  });

  it('stopped halfway with a file unread: names it, and does not say the review counts', async () => {
    const gh = new FakeRepo();
    // A second chunk, after the real file's in path order; every call that shows it says no credit.
    const lines = Array.from({ length: 800 }, (_, i) => `+export const a${i} = ${i};`);
    gh.files.push({ filename: 'src/zz-extra.ts', status: 'added', patch: `@@ -0,0 +1,800 @@\n${lines.join('\n')}` });
    const relay = new FakeRelay();
    relay.findings = [{ line: ADDED[0]!, severity: 'high', title: 'found before the stop' }];
    relay.finder = WIDE.id;
    // The fast reader fails on the second chunk without stopping anything; the deep one, asked in its place, is out of credit.
    relay.fail = (req) =>
      !req.user.includes('export const a799') ? null : req.model === WIDE.id ? new RelayError('error', 500, 'relais 500') : new RelayError('credits', 402, 'relais 402');
    const outcome = await review(gh, relay, { ...options, limits: { concurrency: 1 } });
    assert.equal(outcome.kind === 'failed' && outcome.failure, 'credits');
    const body = gh.posted[0]?.body ?? '';
    assert.match(body, /#### Non relus \(relais arrêté avant leur lecture\)\n- `src\/zz-extra\.ts`/);
    assert.doesNotMatch(body, /compte quand même/);
  });

  it('fails, rather than review an empty pull request, when GitHub will not list its files', async () => {
    const gh = new FakeRepo();
    gh.filesStatus = 422;
    const relay = new FakeRelay();
    await assert.rejects(review(gh, relay), /fichiers de la PR refusés par GitHub \(422\)/);
    assert.equal(relay.calls.length, 0);
    assert.equal(gh.posted.length, 0);
  });

  it('fails, rather than leave files out unnamed, when GitHub lists fewer files than the pull request changes', async () => {
    const gh = new FakeRepo();
    for (let i = 0; i < 3_000; i++) gh.files.push({ filename: `src/f${i}.ts`, status: 'added', patch: '@@ -0,0 +1 @@\n+x' });
    const relay = new FakeRelay();
    await assert.rejects(review(gh, relay), /liste des fichiers incomplète \(3000 sur 3002\)/);
    assert.equal(relay.calls.length, 0);
    assert.equal(gh.posted.length, 0);
  });

  it('counts a search answered off the schema as failed, not as one that found nothing', async () => {
    const gh = new FakeRepo();
    const relay = new FakeRelay();
    relay.findings = [{ line: ADDED[0]!, severity: 'high', title: 'never seen' }];
    relay.offSchema = (n) => [{}, { findings: null }, null][n % 3];
    const outcome = await review(gh, relay);
    assert.equal(outcome.kind === 'failed' && outcome.failure, 'unavailable');
    assert.equal(gh.posted.length, 0, 'no review says the pull request was read');
  });

  it('asks the other family when a verification comes back off the schema, as after a failed call', async () => {
    const gh = new FakeRepo();
    const relay = new FakeRelay();
    relay.findings = [
      { line: ADDED[0]!, severity: 'high', title: 'a real defect' },
      { line: ADDED[1]!, severity: 'medium', title: 'please reject me' },
    ];
    relay.offSchemaVerifier = DEEP.id;
    const outcome = await review(gh, relay);
    assert.equal(outcome.kind === 'reviewed' && outcome.threads, 1);
    const [posted] = gh.posted;
    assert.doesNotMatch(posted?.comments[0]?.body ?? '', /non vérifiée/, 'judged by the other family');
    assert.doesNotMatch(JSON.stringify(posted), /please reject me/);
    assert.ok(relay.calls.some((c) => c.verify && c.model === WIDE.id));
  });

  it('names the files no model could read', async () => {
    const gh = new FakeRepo();
    // A file too big to share a chunk with the other: two chunks, and every call on this one fails.
    const lines = Array.from({ length: 800 }, (_, i) => `+export const a${i} = ${i};`);
    gh.files.push({ filename: 'src/extra.ts', status: 'added', patch: `@@ -0,0 +1,800 @@\n${lines.join('\n')}` });
    const relay = new FakeRelay();
    relay.findings = [{ line: ADDED[0]!, severity: 'high', title: 'a real defect' }];
    relay.fail = (req) => (req.schema !== VERDICTS_SCHEMA && req.user.includes('export const a799') ? new RelayError('error', 500, 'relais 500') : null);
    const outcome = await review(gh, relay);
    assert.equal(outcome.kind === 'reviewed' && outcome.threads, 1);
    assert.match(gh.posted[0]?.body ?? '', /#### Non relus[^\n]*\n- `src\/extra\.ts`/);
    assert.doesNotMatch(gh.posted[0]?.body ?? '', new RegExp(`Non relus[^#]*${real.path}`));
  });

  it('keeps a review with many findings under the size GitHub accepts, and posts the rest after it', async () => {
    const gh = new FakeRepo();
    const relay = new FakeRelay();
    // Each item is cut to 1,500 characters: some ten fit in the body's list, the others go into comments after it.
    relay.findings = Array.from({ length: 60 }, (_, i) => ({ line: ADDED[0]!, severity: 'low' as const, title: `minor ${i} ${'x'.repeat(2_000)}` }));
    let reported: string[] = [];
    const outcome = await review(gh, relay, { ...options, report: ({ kept }) => (reported = kept.map((f) => f.title)) });
    assert.equal(outcome.kind, 'reviewed');
    const body = gh.posted[0]?.body ?? '';
    assert.ok(body.length < 65_536, String(body.length));
    assert.match(body, /et \d+ de plus, postées en commentaire à la suite de cette revue, si GitHub les accepte/);
    assert.match(body, new RegExp(` ${reported.length} retenue\\(s\\)`));
    assert.equal(new Set(reported.map((t) => t.split(' ')[1])).size, 60);
    // Nothing the review kept is lost: each finding is in the body or in one of the comments that follow it, once.
    assert.ok(gh.said.length >= 1 && gh.said.every((c) => c.length < 65_536 && c.startsWith('### Relecture Lovable, suite')), gh.said.map((c) => c.length).join());
    const everything = [body, ...gh.said].join('\n');
    for (let i = 0; i < 60; i++) assert.equal(everything.split(`**minor ${i} x`).length - 1, 1, `minor ${i}`);
  });

  it('spreads a long rest over several comments, each under the size GitHub accepts, its list heading repeated', async () => {
    const gh = new FakeRepo();
    const relay = new FakeRelay();
    relay.findings = Array.from({ length: 160 }, (_, i) => ({ line: ADDED[0]!, severity: 'low' as const, title: `minor ${i} ${'x'.repeat(2_000)}` }));
    const outcome = await review(gh, relay);
    assert.equal(outcome.kind === 'reviewed' && /, (\d+)\/\1 commentaire\(s\) de suite/.test(outcome.line), true, outcome.kind === 'reviewed' ? outcome.line : outcome.kind);
    assert.ok(gh.said.length >= 3, `${gh.said.length} comment(s)`);
    for (const c of gh.said) {
      assert.ok(c.length <= 60_000, String(c.length));
      assert.match(c, /\n#### Hors fil /);
    }
    const everything = [gh.posted[0]?.body ?? '', ...gh.said].join('\n');
    for (let i = 0; i < 160; i++) assert.equal(everything.split(`**minor ${i} x`).length - 1, 1, `minor ${i}`);
  });

  it('defuses a mention in the comments that follow a review, so that none asks the reviewer app or notifies anyone', async () => {
    const gh = new FakeRepo();
    const relay = new FakeRelay();
    relay.findings = Array.from({ length: 30 }, (_, i) => ({ line: ADDED[0]!, severity: 'low' as const, title: `minor ${i} asks @lovable-reviewer and (@svassaux), needs \`@types/node\`, writes to ops@example.com ${'x'.repeat(2_000)}` }));
    await review(gh, relay);
    assert.ok(gh.said.length > 0);
    for (const c of gh.said) {
      assert.equal(mentionsApp(c, 'lovable-reviewer'), false);
      assert.doesNotMatch(c, /@svassaux/);
      assert.match(c, /asks @\u200blovable-reviewer and \(@\u200bsvassaux\)/);
      // Where GitHub reads no mention, the text is left as the finding wrote it.
      assert.match(c, /needs `@types\/node`, writes to ops@example\.com /);
    }
  });

  it('posts after the review what the body GitHub accepted left out, when it took a second attempt (422)', async () => {
    const gh = new FakeRepo();
    gh.reviewAnswers = [422];
    const relay = new FakeRelay();
    // The threads refused with the first attempt move into the second one's body, ahead of the minor findings.
    relay.findings = [
      ...ADDED.slice(0, 6).map((line, i) => ({ line, severity: 'high' as const, title: `major ${i} ${'y'.repeat(2_000)}` })),
      ...Array.from({ length: 30 }, (_, i) => ({ line: ADDED[0]!, severity: 'low' as const, title: `minor ${i} ${'x'.repeat(2_000)}` })),
    ];
    await review(gh, relay);
    assert.deepEqual(gh.posted.map((p) => p.comments.length), [6, 0]);
    assert.ok(gh.said.length > 0);
    const everything = [gh.posted[1]?.body ?? '', ...gh.said].join('\n');
    for (let i = 0; i < 6; i++) assert.equal(everything.split(`**major ${i} y`).length - 1, 1, `major ${i}`);
    for (let i = 0; i < 30; i++) assert.equal(everything.split(`**minor ${i} x`).length - 1, 1, `minor ${i}`);
  });

  it('posts after the review the unverified findings its body cannot hold, under their own heading', async () => {
    const gh = new FakeRepo();
    const relay = new FakeRelay();
    relay.findings = Array.from({ length: 30 }, (_, i) => ({ line: ADDED[0]!, severity: 'medium' as const, title: `passed over ${i} ${'x'.repeat(2_000)}` }));
    await review(gh, relay);
    assert.ok(gh.said.length > 0);
    assert.ok(gh.said.every((c) => /\n#### Non vérifiées /.test(c)));
    const everything = [gh.posted[0]?.body ?? '', ...gh.said].join('\n');
    for (let i = 0; i < 30; i++) assert.equal(everything.split(`**passed over ${i} x`).length - 1, 1, `passed over ${i}`);
  });

  it('keeps the review when a comment after it is refused, and says how many went out', async () => {
    const gh = new FakeRepo();
    gh.commentAnswers = [201, 403];
    const relay = new FakeRelay();
    relay.findings = Array.from({ length: 160 }, (_, i) => ({ line: ADDED[0]!, severity: 'low' as const, title: `minor ${i} ${'x'.repeat(2_000)}` }));
    const lines: string[] = [];
    const outcome = await review(gh, relay, { ...options, log: (l) => lines.push(l) });
    assert.equal(outcome.kind, 'reviewed');
    assert.equal(gh.posted.length, 1);
    assert.equal(gh.said.length, 1);
    assert.match(outcome.kind === 'reviewed' ? outcome.line : '', /, 1\/\d+ commentaire\(s\) de suite/);
    assert.ok(lines.some((l) => /commentaire de suite 2\/\d+ refusé/.test(l)), lines.join('\n'));
  });

  it('posts nothing when the head moved during the review, or the pull request no longer answers', async () => {
    for (const move of [(gh: FakeRepo) => (gh.head = 'd'.repeat(40)), (gh: FakeRepo) => (gh.gone = true)]) {
      const gh = new FakeRepo();
      const relay = new FakeRelay();
      relay.findings = [{ line: ADDED[0]!, severity: 'high', title: 'a real defect' }];
      relay.fail = () => {
        move(gh);
        return null;
      };
      let reported = 0;
      assert.deepEqual(await review(gh, relay, { ...options, report: ({ kept }) => (reported = kept.length) }), { kind: 'moved' });
      assert.ok(relay.calls.length > 0);
      assert.equal(gh.posted.length, 0);
      // Nothing is posted on a head the pull request left, but what the review found is still handed over.
      assert.equal(reported, 1);
    }
  });

  it('posts nothing when the head moves while the reviews are read: the head is read last, just before posting', async () => {
    class MovingRepo extends FakeRepo {
      override async rest<T>(method: string, path: string, body?: unknown): Promise<Response<T>> {
        const answer = await super.rest<T>(method, path, body);
        if (method === 'GET' && path.replace(this.repoPath(''), '').startsWith('/pulls/9/reviews')) this.head = 'd'.repeat(40);
        return answer;
      }
    }
    const gh = new MovingRepo();
    const relay = new FakeRelay();
    relay.findings = [{ line: ADDED[0]!, severity: 'high', title: 'a real defect' }];
    assert.deepEqual(await review(gh, relay, options), { kind: 'moved' });
    assert.equal(gh.posted.length, 0);
  });

  it('posts nothing when Copilot reviewed this head while the relay worked', async () => {
    const gh = new FakeRepo();
    const relay = new FakeRelay();
    relay.findings = [{ line: ADDED[0]!, severity: 'high', title: 'a real defect' }];
    relay.fail = () => {
      gh.existing.push({ user: { login: 'copilot-pull-request-reviewer[bot]' }, state: 'COMMENTED', commit_id: HEAD });
      return null;
    };
    assert.deepEqual(await review(gh, relay), { kind: 'copilot', commit: HEAD });
    assert.ok(relay.calls.length > 0);
    assert.equal(gh.posted.length, 0);
  });

  it('posts a review a person asked for even when Copilot reviewed, and says who asked', async () => {
    const gh = new FakeRepo();
    gh.existing.push({ user: { login: 'copilot-pull-request-reviewer[bot]' }, state: 'COMMENTED' });
    const relay = new FakeRelay();
    relay.findings = [{ line: ADDED[0]!, severity: 'high', title: 'a real defect' }];
    const outcome = await reviewWithLovable(gh, relay, { number: 9, head: HEAD, why: 'asked', askedBy: 'svassaux' }, options);
    assert.equal(outcome.kind, 'reviewed');
    assert.equal(gh.posted.length, 1);
    const body = gh.posted[0]!.body;
    // Its own mark, never the gate's: an asked review is not the pull request's one review.
    assert.ok(body.startsWith(`${ASKED_MARK} head=${HEAD} -->`), body);
    assert.ok(!body.startsWith(LOVABLE_MARK), body);
    assert.match(body, /Relecture demandée sur cette PR par svassaux/);
    assert.doesNotMatch(body, /Copilot n’a pas relu/);
  });

  it('reads nothing and asks nothing when the head moved: the next run reviews the new one', async () => {
    const gh = new FakeRepo();
    gh.head = 'd'.repeat(40);
    const relay = new FakeRelay();
    assert.deepEqual(await review(gh, relay), { kind: 'moved' });
    assert.equal(relay.calls.length, 0);
    assert.equal(gh.posted.length, 0);
  });

  it('fails as unavailable when no search could start before the ceiling', async () => {
    const gh = new FakeRepo();
    const relay = new FakeRelay();
    let t = 0;
    // No reserve: the nine minutes are the search's, and only the ten each reading of the clock moves close them.
    const outcome = await review(gh, relay, { ...options, clock: () => (t += 10 * 60_000), limits: { ceiling: 9 * 60_000, reserve: 0 } });
    assert.deepEqual(outcome.kind === 'failed' && outcome.failure, 'unavailable');
    assert.equal(relay.calls.length, 0);
  });

  it('posts a review that says so when only machine-written files changed', async () => {
    const gh = new FakeRepo();
    gh.files = gh.files.filter((f) => f.filename === 'pnpm-lock.yaml');
    const relay = new FakeRelay();
    const outcome = await review(gh, relay);
    assert.equal(outcome.kind, 'reviewed');
    assert.equal(relay.calls.length, 0);
    assert.match(gh.posted[0]?.body ?? '', /Rien à relire/);
  });
});

/** A file that fills a chunk of its own under a 1,500-character limit: twenty-five added lines, each carrying its number. */
const filler = (filename: string, n: number) => ({
  filename,
  status: 'added',
  patch: `@@ -0,0 +1,25 @@\n${Array.from({ length: 25 }, (_, k) => `+export const marker${n}_${k} = ${k};`).join('\n')}`,
});
/** Whether a call showed the model file number `n`. */
const showed = (call: { user: string }, n: number) => call.user.includes(`marker${n}_0 `);
const SMALL = { chunk: 1_500 };

describe('the Lovable review compares its parts', () => {
  /** Three files, one chunk each; the first readers note one fact per part. */
  const three = (relay: FakeRelay, keys: [string, string, string]) => {
    const gh = new FakeRepo();
    gh.files = [filler('src/a.ts', 1), filler('src/b.ts', 2), filler('src/c.ts', 3)];
    relay.facts = (req) => {
      const n = [1, 2, 3].find((k) => req.user.includes(`marker${k}_0 `));
      const path = ['src/a.ts', 'src/b.ts', 'src/c.ts'][(n ?? 1) - 1];
      return [
        { key: keys[(n ?? 1) - 1], path, line: 3, fact: `noted by part ${n}` },
        // A fact on a file the part does not hold is not the part's: left out.
        { key: 'stray', path: 'src/elsewhere.ts', line: 1, fact: 'not this part' },
      ];
    };
    return gh;
  };
  const comparisons = (relay: FakeRelay) => relay.calls.filter((c) => c.system.includes('between its parts'));

  it('compares the notes of every part, and judges a disagreement with the code of its two sides', async () => {
    const relay = new FakeRelay();
    const gh = three(relay, ['TIMEOUT_MS', 'other', 'TIMEOUT_MS']);
    relay.compared = [{ path: 'src/a.ts', line: 3, other_path: 'src/c.ts', other_line: 3, severity: 'high', title: 'two timeouts disagree' }];
    await review(gh, relay, { ...options, limits: { concurrency: 1, ...SMALL } });
    const compared = comparisons(relay);
    assert.equal(compared.length, 1);
    // The two notes on one subject sit side by side, whatever part they come from.
    assert.match(compared[0]?.user ?? '', /\[part 1\] TIMEOUT_MS · src\/a\.ts:3 — noted by part 1\n\[part 3\] TIMEOUT_MS · src\/c\.ts:3 — noted by part 3/);
    assert.doesNotMatch(compared[0]?.user ?? '', /stray/);
    const judged = relay.calls.filter((c) => c.verify && c.user.includes('two timeouts disagree'));
    assert.equal(judged.length, 1);
    assert.ok(showed(judged[0]!, 1) && showed(judged[0]!, 3), 'the verifier sees the code of both sides');
    assert.ok(!showed(judged[0]!, 2), 'and nothing else');
    const posted = gh.posted[0];
    assert.deepEqual(posted?.comments.map((c) => [c.path, c.line]), [['src/a.ts', 3]]);
    assert.match(posted?.comments[0]?.body ?? '', /\*\*Autre côté\*\* : `src\/c\.ts:3`/);
    assert.match(posted?.body ?? '', /une comparaison entre lots de ce que chacun définit, suppose ou promet \(3 note\(s\) de 3 lot\(s\), 1 appel\(s\) réussi\(s\) sur 1\)/);
  });

  it('judges two disagreements on the same two places in one call, and on three places in two', async () => {
    const between = (relay: FakeRelay) => relay.calls.filter((c) => c.verify && c.user.includes('the two places each candidate puts side by side'));
    const same = new FakeRelay();
    const one = three(same, ['K', 'K', 'K']);
    same.compared = [
      { path: 'src/a.ts', line: 3, other_path: 'src/c.ts', other_line: 3, severity: 'high', title: 'first disagreement' },
      { path: 'src/a.ts', line: 5, other_path: 'src/c.ts', other_line: 5, severity: 'high', title: 'second disagreement' },
    ];
    await review(one, same, { ...options, limits: { concurrency: 1, ...SMALL } });
    assert.equal(between(same).length, 1);
    const [both] = between(same);
    assert.ok(both?.user.includes('first disagreement') && both.user.includes('second disagreement'), 'the one call judges both');
    // Three files' code would not fit in two chunks (1,043 characters a file here, 3,000 for two chunks).
    const apart = new FakeRelay();
    const two = three(apart, ['K', 'K', 'K']);
    apart.compared = [
      { path: 'src/a.ts', line: 3, other_path: 'src/c.ts', other_line: 3, severity: 'high', title: 'first disagreement' },
      { path: 'src/b.ts', line: 3, other_path: 'src/c.ts', other_line: 3, severity: 'high', title: 'second disagreement' },
    ];
    await review(two, apart, { ...options, limits: { concurrency: 1, ...SMALL } });
    assert.equal(between(apart).length, 2);
    // Each with the code of its own two sides.
    for (const [title, sides] of [['first disagreement', [1, 3]], ['second disagreement', [2, 3]]] as const) {
      const calls = between(apart).filter((c) => c.user.includes(title));
      assert.equal(calls.length, 1, title);
      assert.deepEqual([1, 2, 3].filter((n) => showed(calls[0]!, n)), [...sides], title);
    }
  });

  it('anchors a disagreement on its side in the diff when the other is outside it', async () => {
    const relay = new FakeRelay();
    const gh = three(relay, ['K', 'K', 'K']);
    relay.compared = [{ path: 'src/elsewhere.ts', line: 1, other_path: 'src/a.ts', other_line: 3, severity: 'high', title: 'one side unread' }];
    await review(gh, relay, { ...options, limits: { concurrency: 1, ...SMALL } });
    const posted = gh.posted[0];
    assert.deepEqual(posted?.comments.map((c) => [c.path, c.line]), [['src/a.ts', 3]]);
    assert.doesNotMatch(posted?.comments[0]?.body ?? '', /Autre côté/, 'no code of the other side went to the verifier');
  });

  it('asks the calls over the whole diff from medium, and their timeouts leave the chunks their top effort', async () => {
    const relay = new FakeRelay();
    const gh = three(relay, ['K', 'K', 'K']);
    const whole = (req: { system: string; schema: object }) => req.system.includes('across files') || req.schema === COMPARE_SCHEMA;
    relay.fail = (req) => (whole(req) ? new RelayError('timeout', 524, 'relais 524') : null);
    await review(gh, relay, { ...options, limits: { concurrency: 1, ...SMALL } });
    const deep = relay.calls.filter((c) => c.model === DEEP.id && !c.verify);
    const efforts = (pick: (c: (typeof deep)[number]) => boolean) => deep.filter(pick).map((c) => c.effort);
    // The cross-file pass and the comparison: medium, then low, each.
    assert.deepEqual(efforts((c) => c.system.includes('across files') || c.system.includes('between its parts')), ['medium', 'low', 'medium', 'low']);
    // Two timeouts at medium on those calls: the chunks are still read at high.
    assert.deepEqual(efforts((c) => !c.system.includes('across files') && !c.system.includes('between its parts')), ['high', 'high', 'high']);
    // And the body does not say the whole diff was looked at.
    assert.match(gh.posted[0]?.body ?? '', /une passe transversale sur le diff entier \(restée sans réponse\), une comparaison entre lots [^\n]*0 appel\(s\) réussi\(s\) sur 1/);
  });

  it('compares the parts of one file split for its size', async () => {
    const gh = new FakeRepo();
    // One file whose diff alone passes a chunk: it is read in two parts.
    gh.files = [{ filename: 'src/big.ts', status: 'added', patch: `@@ -0,0 +1,60 @@\n${Array.from({ length: 60 }, (_, k) => `+export const big_${k} = ${k};`).join('\n')}` }];
    const relay = new FakeRelay();
    relay.facts = (req) => (req.user.includes('big_0 ') ? [{ key: 'K', path: 'src/big.ts', line: 1, fact: 'defined here' }] : [{ key: 'K', path: 'src/big.ts', line: 59, fact: 'used here' }]);
    await review(gh, relay, { ...options, limits: { concurrency: 1, ...SMALL } });
    const first = relay.calls.filter((c) => !c.verify && c.system.includes('before it is merged'));
    assert.ok(first.filter((c) => c.user.includes('big_0 ')).length > 0 && first.filter((c) => c.user.includes('big_59 ')).length > 0);
    assert.ok(!first.some((c) => c.user.includes('big_0 ') && c.user.includes('big_59 ')), 'two parts');
    const compared = comparisons(relay);
    assert.equal(compared.length, 1);
    assert.match(compared[0]?.user ?? '', /\[part 1\] K · src\/big\.ts:1 — defined here\n\[part 2\] K · src\/big\.ts:59 — used here/);
  });

  it('keeps the notes on one subject in one call when they need several', async () => {
    const relay = new FakeRelay();
    const gh = three(relay, ['B_KEY', 'A_KEY', 'B_KEY']);
    // Room for two notes a call. Sorted by part, the two B_KEY notes would sit apart; sorted by subject but cut
    // only when a call is full, the A_KEY note would take the first B_KEY one along and leave the second alone.
    await review(gh, relay, { ...options, limits: { concurrency: 1, cross: 100, ...SMALL } });
    const compared = comparisons(relay);
    assert.equal(compared.length, 2);
    assert.match(compared[0]?.user ?? '', /\[part 2\] A_KEY · src\/b\.ts:3/);
    assert.doesNotMatch(compared[0]?.user ?? '', /B_KEY/);
    assert.match(compared[1]?.user ?? '', /\[part 1\] B_KEY · src\/a\.ts:3[^\n]*\n\[part 3\] B_KEY · src\/c\.ts:3/);
  });

  it('compares nothing when the notes come from one part only', async () => {
    const relay = new FakeRelay();
    const gh = three(relay, ['A_KEY', 'B_KEY', 'C_KEY']);
    relay.facts = (req) => (req.user.includes('marker1_0 ') ? [{ key: 'A_KEY', path: 'src/a.ts', line: 3, fact: 'alone' }] : []);
    await review(gh, relay, { ...options, limits: { concurrency: 1, ...SMALL } });
    assert.equal(comparisons(relay).length, 0);
  });
});

describe('the Lovable review reads every file', () => {
  it('gives every chunk a first reader before any gets a second, and sizes the deep pass to its calls', async () => {
    // garmlink #237 (2026-12-14): 41 chunks, each read by two families in turn; the six minutes ran out on the
    // sixteenth and the files of the other twenty-five were never read, under a review that counted.
    const gh = new FakeRepo();
    gh.files = Array.from({ length: 11 }, (_, n) => filler(`src/f${n}.ts`, n));
    const relay = new FakeRelay();
    let t = 0;
    relay.onCall = () => (t += 45_000);
    const outcome = await review(gh, relay, { clock: () => t, limits: { concurrency: 1, call: 45_000, ...SMALL } });
    assert.equal(outcome.kind, 'reviewed');
    // The eleven first readers take 8 min 15 s: the time of the second opinions does not bound them.
    const first = relay.calls.slice(0, 11);
    assert.ok(first.every((c) => c.model === WIDE.id));
    for (let n = 0; n < 11; n++) assert.equal(first.filter((c) => showed(c, n)).length, 1, `file ${n} read once by the first readers`);
    // Then one round of 45 s for each call of the deep family (each chunk, and the whole diff once), up to
    // 17 min 15 s, past the ten minutes the depth is sure of: it reads every chunk; the third reader, last in
    // line, gets no time left.
    const deep = relay.calls.slice(11);
    assert.equal(deep.length, 12);
    assert.ok(deep.every((c) => c.model === DEEP.id));
    for (let n = 0; n < 11; n++) assert.ok(deep.some((c) => showed(c, n) && !c.system.includes('across files')), `file ${n} read by the deep family`);
    const body = gh.posted[0]?.body ?? '';
    assert.match(body, /11 fichier\(s\) relu\(s\) sur 11, en 11 lot\(s\)/);
    assert.match(body, /11 lot\(s\) lu\(s\) sur 11, en 1 passe\(s\)/);
    assert.doesNotMatch(body, /Non relus/);
  });

  it('says how much of the diff the cross-file pass saw when its size limit cut it', async () => {
    const whole = new FakeRepo();
    whole.files = Array.from({ length: 4 }, (_, n) => filler(`src/f${n}.ts`, n));
    await review(whole, new FakeRelay(), { ...options, limits: { concurrency: 1, ...SMALL } });
    assert.match(whole.posted[0]?.body ?? '', /une passe transversale sur le diff entier/);
    const cut = new FakeRepo();
    cut.files = Array.from({ length: 4 }, (_, n) => filler(`src/f${n}.ts`, n));
    await review(cut, new FakeRelay(), { ...options, limits: { concurrency: 1, cross: 1_000, ...SMALL } });
    // 250 characters of each file's diff, the four of the same size.
    const size = annotate(filler('src/f0.ts', 0).patch).text.length;
    assert.ok(size > 250);
    const percent = Math.floor((100 * 250) / size);
    assert.match(cut.posted[0]?.body ?? '', new RegExp(`sur le début de chaque fichier seulement \\(${percent} % du diff, 250 caractères au plus par fichier`));
  });

  it('reads past the time of the second opinions, up to the ceiling, and names what the ceiling left unread', async () => {
    // garmlink #279 (2026-12-21): 94 chunks; nine fixed minutes read 18 of 170 files.
    const gh = new FakeRepo();
    gh.files = Array.from({ length: 4 }, (_, n) => filler(`src/f${n}.ts`, n));
    const relay = new FakeRelay();
    let t = 0;
    relay.onCall = () => (t += 60_000);
    const waits: number[] = [];
    const outcome = await review(gh, relay, {
      clock: () => t,
      sleep: async (ms) => void waits.push(ms),
      limits: { concurrency: 1, find: 60_000, call: 0, ceiling: 150_000, reserve: 0, ...SMALL },
    });
    assert.equal(outcome.kind, 'reviewed');
    // The second and third first readers started past the one minute of the second opinions; the fourth would
    // have started past the ceiling. No second opinion, no second pass: the ceiling is passed.
    assert.equal(relay.calls.length, 3);
    assert.ok(relay.calls.every((c) => c.model === WIDE.id));
    assert.deepEqual(waits, []);
    assert.deepEqual(outcome.kind === 'reviewed' && [outcome.read, outcome.unread], [3, 1]);
    const body = gh.posted[0]?.body ?? '';
    assert.deepEqual(unreadPaths(body), ['src/f3.ts']);
    assert.match(body, /temps de la recherche est épuisé/);
    assert.match(body, /- 3 fichier\(s\) relu\(s\) sur 4, en 4 lot\(s\)/);
  });

  it('gives the chunks the relay failed on another pass after a pause, while a pass reads something new', async () => {
    const gh = new FakeRepo();
    gh.files = Array.from({ length: 4 }, (_, n) => filler(`src/f${n}.ts`, n));
    const relay = new FakeRelay();
    let pass = 1;
    // The relay fails every call on the third file, until the pause.
    relay.fail = (req) => (pass === 1 && showed(req, 2) ? new RelayError('error', 502, 'relais 502') : null);
    const waits: number[] = [];
    const outcome = await review(gh, relay, {
      ...options,
      sleep: async (ms) => {
        waits.push(ms);
        pass++;
      },
      limits: { concurrency: 1, ...SMALL },
    });
    assert.equal(outcome.kind, 'reviewed');
    assert.deepEqual(waits, [60_000]);
    const body = gh.posted[0]?.body ?? '';
    assert.doesNotMatch(body, /Non relus/);
    assert.match(body, /4 lot\(s\) lu\(s\) sur 4, en 2 passe\(s\)/);
    assert.deepEqual(outcome.kind === 'reviewed' && [outcome.read, outcome.unread], [4, 0]);
  });

  it('stops a pass once the relay failed on chunks in a row, tries the chunks no pass tried first, and stops when a pass reads nothing', async () => {
    const gh = new FakeRepo();
    gh.files = Array.from({ length: 10 }, (_, n) => filler(`src/f${n}.ts`, n));
    const relay = new FakeRelay();
    relay.fail = () => new RelayError('error', 502, 'relais 502');
    const waits: number[] = [];
    const outcome = await review(gh, relay, { ...options, sleep: async (ms) => void waits.push(ms), limits: { concurrency: 1, sick: 3, ...SMALL } });
    assert.deepEqual(outcome.kind === 'failed' && [outcome.failure, outcome.threads], ['unavailable', 0]);
    // Two rungs of the fast family and three of the deep one per chunk. The first pass stops after three chunks,
    // the second tries three chunks the first never reached, then stops for good: it read nothing. No second
    // opinion is asked of a relay that read nothing.
    const tried = (n: number) => relay.calls.some((c) => showed(c, n));
    assert.deepEqual(Array.from({ length: 10 }, (_, n) => tried(n)), [true, true, true, true, true, true, false, false, false, false]);
    assert.equal(relay.calls.length, 6 * 5);
    assert.deepEqual(waits, [60_000]);
  });

  it('counts only the chunks unread in a row: a chunk read between two failures starts the count again', async () => {
    const gh = new FakeRepo();
    gh.files = Array.from({ length: 6 }, (_, n) => filler(`src/f${n}.ts`, n));
    const relay = new FakeRelay();
    // Two chunks fail, the third is read, the fourth fails: never three in a row.
    relay.fail = (req) => ([0, 1, 3].some((n) => showed(req, n)) ? new RelayError('error', 502, 'relais 502') : null);
    let firstPause = -1;
    await review(gh, relay, {
      ...options,
      sleep: async () => {
        if (firstPause < 0) firstPause = relay.calls.length;
      },
      limits: { concurrency: 1, sick: 3, ...SMALL },
    });
    assert.ok(firstPause > 0, 'a second pass for the chunks that failed');
    assert.ok(relay.calls.slice(0, firstPause).some((c) => showed(c, 4)), 'the fifth chunk tried before any pause');
  });

  it('gives the verification its own time after a long search', async () => {
    const gh = new FakeRepo();
    gh.files = [gh.files[0]!, ...Array.from({ length: 2 }, (_, n) => filler(`src/f${n}.ts`, n))];
    const relay = new FakeRelay();
    relay.finder = WIDE.id;
    relay.findings = [{ line: ADDED[0]!, severity: 'high', title: 'a real defect' }];
    let t = 0;
    relay.onCall = () => (t += 6 * 60_000);
    const outcome = await review(gh, relay, { clock: () => t, limits: { concurrency: 1, ...SMALL } });
    assert.equal(outcome.kind, 'reviewed');
    // The search ends at 24 minutes, past the twelve the verification is sure of: it still runs.
    assert.ok(relay.calls.some((c) => c.verify), 'the candidates were verified');
    assert.match(gh.posted[0]?.body ?? '', / 0 non vérifiée\(s\)/);
  });

  it('leaves each batch of the verification the time to ask the other family after the deep model', async () => {
    const gh = new FakeRepo();
    const relay = new FakeRelay();
    relay.findings = [
      { line: ADDED[0]!, severity: 'high', title: 'first defect' },
      { line: ADDED[1]!, severity: 'high', title: 'second defect' },
    ];
    // The deep model answers each verification off the schema after a minute, the other family after another.
    relay.offSchemaVerifier = DEEP.id;
    let t = 0;
    relay.onCall = () => {
      if (relay.calls.at(-1)?.verify) t += 60_000;
    };
    // One candidate a batch, and no time sure of but the rounds of 90 s: two batches, two calls each.
    const outcome = await review(gh, relay, { clock: () => t, limits: { concurrency: 1, batch: 1, verify: 0, call: 90_000 } });
    assert.equal(outcome.kind, 'reviewed');
    assert.deepEqual(relay.calls.filter((c) => c.verify).map((c) => c.model), [DEEP.id, WIDE.id, DEEP.id, WIDE.id]);
    assert.match(gh.posted[0]?.body ?? '', / 0 non vérifiée\(s\)/);
  });

  it('keeps a finding where its finder put it when the verifier moves it to a file whose code it was not given', async () => {
    const gh = new FakeRepo();
    gh.files = [gh.files[0]!, filler('src/f0.ts', 0)];
    const relay = new FakeRelay();
    relay.findings = [{ line: ADDED[0]!, severity: 'high', title: 'a real defect' }];
    // A continuation on the real file alone: the verifier sees the other file's name, never its code.
    relay.relocate = () => ({ path: 'src/f0.ts', line: 3 });
    const outcome = await reviewWithLovable(gh, relay, { number: 9, head: HEAD, why: 'continuation', only: [real.path] }, options);
    assert.equal(outcome.kind, 'reviewed');
    assert.ok(relay.calls.filter((c) => c.verify).every((c) => !showed(c, 0)), 'no code of src/f0.ts reached the verifier');
    assert.deepEqual(gh.posted[0]?.comments.map((c) => [c.path, c.line]), [[real.path, ADDED[0]]]);
  });

  it('asks the deep family in the fast one\'s place when it fails, and never asks it twice on a chunk', async () => {
    const gh = new FakeRepo();
    gh.files = Array.from({ length: 3 }, (_, n) => filler(`src/f${n}.ts`, n));
    const relay = new FakeRelay();
    relay.fail = (req) => (req.model === WIDE.id ? new RelayError('error', 500, 'relais 500') : null);
    const outcome = await review(gh, relay, { ...options, limits: { concurrency: 1, ...SMALL } });
    assert.equal(outcome.kind, 'reviewed');
    assert.doesNotMatch(gh.posted[0]?.body ?? '', /Non relus/);
    const deep = relay.calls.filter((c) => c.model === DEEP.id);
    // One deep call a chunk (the stand-in), plus the whole diff once; the depth pass skipped what it had read.
    assert.equal(deep.filter((c) => !c.system.includes('across files')).length, 3);
    assert.equal(deep.filter((c) => c.system.includes('across files')).length, 1);
    assert.equal(relay.calls.filter((c) => c.model === SECOND.id).length, 3);
    // The count says what was done: three first readers, then the whole diff and three third readers; the three
    // deep reads skipped are not counted.
    assert.match(gh.posted[0]?.body ?? '', /3 lot\(s\) lu\(s\) sur 3, en 1 passe\(s\)/);
    assert.match(gh.posted[0]?.body ?? '', /4 recherche\(s\) de plus faite\(s\) sur 7/);
  });

  it('names the files nobody could read, and unreadPaths reads exactly those back from the review', async () => {
    // Git allows a line break in a path: written as it is, it would end the list on its first half.
    const names = ['app/(app)/dashboard/[id]/page.tsx', 'src/with space.ts', 'src/ünï.ts', 'src/a$b.ts', 'src/two\nlines.ts', 'src/sep\u2028arated.ts', 'src/zz-last.ts'];
    for (const askedBy of [undefined, 'svassaux']) {
      const gh = new FakeRepo();
      gh.files = [filler('src/read.ts', 0), ...names.map((name, i) => filler(name, i + 1))];
      const relay = new FakeRelay();
      // Every model fails on the last files; the first reads fine.
      relay.fail = (req) => (/marker[1-7]_0 /.test(req.user) ? new RelayError('error', 500, 'relais 500') : null);
      const outcome = await reviewWithLovable(gh, relay, { number: 9, head: HEAD, why: 'crédits épuisés', ...(askedBy ? { askedBy } : {}) }, { ...options, limits: { concurrency: 1, ...SMALL } });
      assert.equal(outcome.kind, 'reviewed');
      const body = gh.posted[0]?.body ?? '';
      assert.deepEqual([...unreadPaths(body)].sort(), [...names].sort());
    }
  });

  it('reads back the files a cut list kept, and none of its closing line', async () => {
    const gh = new FakeRepo();
    // Long paths, so that the list passes the 15,000 characters a review body keeps for it.
    const long = (n: number) => `src/${'d'.repeat(60)}/file-${String(n).padStart(3, '0')}.ts`;
    // The file the relay reads sorts first: the relay failing on every other chunk stops each pass after a few.
    gh.files = [filler('src/a-read.ts', 0), ...Array.from({ length: 400 }, (_, n) => filler(long(n), n + 1))];
    const relay = new FakeRelay();
    relay.fail = (req) => (/marker\d+_0 /.test(req.user) && !showed(req, 0) ? new RelayError('error', 500, 'relais 500') : null);
    const outcome = await review(gh, relay, { ...options, limits: { concurrency: 3, ...SMALL } });
    assert.equal(outcome.kind, 'reviewed');
    const body = gh.posted[0]?.body ?? '';
    assert.match(body, /et \d+ de plus, coupée\(s\)/);
    const unread = unreadPaths(body);
    assert.ok(unread.length > 100 && unread.length < 400, `${unread.length} paths read back`);
    assert.ok(unread.every((p) => /^src\/d{60}\/file-\d{3}\.ts$/.test(p)), 'no closing line among them');
  });

  it('reads only the files it is told were unread, and not the whole diff again', async () => {
    const gh = new FakeRepo();
    gh.files = Array.from({ length: 3 }, (_, n) => filler(`src/f${n}.ts`, n));
    const relay = new FakeRelay();
    const outcome = await reviewWithLovable(gh, relay, { number: 9, head: HEAD, why: 'asked again', askedBy: 'svassaux', only: ['src/f1.ts'] }, { ...options, limits: { concurrency: 1, ...SMALL } });
    assert.equal(outcome.kind, 'reviewed');
    assert.ok(relay.calls.length > 0);
    // Only file 1's lines reach a model, and no whole-diff call is made: the first review did it.
    assert.ok(relay.calls.every((c) => showed(c, 1) && !showed(c, 0) && !showed(c, 2)));
    assert.ok(relay.calls.every((c) => !c.system.includes('across files')));
    const body = gh.posted[0]?.body ?? '';
    assert.ok(body.startsWith(`${ASKED_MARK} head=${HEAD} -->`), body);
    assert.match(body, /Suite d’une relecture précédente\*\* : seuls les 1 fichier\(s\)/);
    assert.match(body, /1 fichier\(s\) relu\(s\) sur 1, en 1 lot\(s\)/);
  });

  it('says so, and reads nothing, when none of the files it was told about is in the diff any more', async () => {
    const gh = new FakeRepo();
    const relay = new FakeRelay();
    const outcome = await reviewWithLovable(gh, relay, { number: 9, head: HEAD, why: 'asked again', askedBy: 'svassaux', only: ['src/gone.ts'] }, options);
    assert.equal(outcome.kind, 'reviewed');
    assert.equal(relay.calls.length, 0);
    assert.match(gh.posted[0]?.body ?? '', /aucun des fichiers non relus ne figure plus dans le diff/);
  });

  it('starts every model at the top of its ladder again on the next pass, after a burst of timeouts left it no rung', async () => {
    // Two timeouts on a rung lower a model's start; a burst takes every rung of both families, and a pass that
    // reads nothing would leave the next ones nothing to ask.
    const gh = new FakeRepo();
    gh.files = Array.from({ length: 4 }, (_, n) => filler(`src/f${n}.ts`, n));
    const relay = new FakeRelay();
    let pass = 1;
    // From the second pass, the fast family fails on the first chunk: the deep one reads it in its place.
    relay.fail = (req) =>
      pass === 1 ? new RelayError('timeout', 524, 'relais 524') : req.model === WIDE.id && showed(req, 0) ? new RelayError('error', 500, 'relais 500') : null;
    let firstOfPass2 = -1;
    const outcome = await review(gh, relay, {
      ...options,
      sleep: async () => {
        pass++;
        firstOfPass2 = relay.calls.length;
      },
      limits: { concurrency: 1, ...SMALL },
    });
    assert.deepEqual(outcome.kind === 'reviewed' && [outcome.read, outcome.unread], [4, 0]);
    // The second pass asks the fast family at its first rung, as the review's first call did, and the deep one too.
    assert.deepEqual([relay.calls[firstOfPass2]?.model, relay.calls[firstOfPass2]?.effort], [WIDE.id, WIDE.ladder[0]]);
    const standIn = relay.calls.slice(firstOfPass2).find((c) => c.model === DEEP.id);
    assert.deepEqual([standIn && showed(standIn, 0), standIn?.effort], [true, DEEP.ladder[0]]);
  });

  it('asks the deep model to verify even when the search\'s timeouts took its rungs away', async () => {
    const gh = new FakeRepo();
    gh.files = [gh.files[0]!, ...Array.from({ length: 2 }, (_, n) => filler(`src/f${n}.ts`, n))];
    const relay = new FakeRelay();
    relay.finder = WIDE.id;
    relay.findings = [{ line: ADDED[0]!, severity: 'high', title: 'a real defect' }];
    // The deep family times out on every search: its second reading of each chunk and the whole diff.
    relay.fail = (req) => (req.model === DEEP.id && req.schema !== VERDICTS_SCHEMA ? new RelayError('timeout', 524, 'relais 524') : null);
    const outcome = await review(gh, relay, { ...options, limits: { concurrency: 1, ...SMALL } });
    assert.equal(outcome.kind, 'reviewed');
    assert.ok(relay.calls.some((c) => c.verify && c.model === DEEP.id), 'the deep model verified');
  });

  it('keeps the verification its time before the ceiling, however long the search would run', async () => {
    // The gate's own job: fifteen minutes, the last five the verification's.
    const gh = new FakeRepo();
    gh.files = [gh.files[0]!, ...Array.from({ length: 20 }, (_, n) => filler(`src/f${n}.ts`, n))];
    const relay = new FakeRelay();
    relay.finder = WIDE.id;
    relay.findings = [{ line: ADDED[0]!, severity: 'high', title: 'a real defect' }];
    let t = 0;
    const startedAt: number[] = [];
    relay.onCall = () => {
      startedAt.push(t);
      t += 60_000;
    };
    const outcome = await review(gh, relay, { clock: () => t, limits: { concurrency: 1, ceiling: 15 * 60_000, reserve: 5 * 60_000, ...SMALL } });
    assert.equal(outcome.kind, 'reviewed');
    const searches = relay.calls.flatMap((c, i) => (c.verify ? [] : [startedAt[i] ?? 0]));
    assert.ok(searches.every((at) => at < 10 * 60_000), 'no search past ten minutes');
    assert.ok(relay.calls.some((c) => c.verify), 'the candidates were verified');
    assert.ok(outcome.kind === 'reviewed' && outcome.unread > 0, 'the search left files unread');
  });

  it('opens no second thread on a line a review of this head already holds one on', async () => {
    const gh = new FakeRepo();
    // Past the first page of each list: 120 other reviews and comments come before ours.
    const others = Array.from({ length: 120 }, (_, n) => ({ id: 1_000 + n, user: { login: 'someone' }, state: 'COMMENTED', commit_id: HEAD, body: 'A remark.' }));
    gh.existing = [...others, { id: 41, user: { login: 'lovable-reviewer[bot]' }, state: 'COMMENTED', commit_id: HEAD, body: `${LOVABLE_MARK} head=${HEAD} -->\n### Relecture Lovable` }];
    gh.existingComments = [
      ...others.map((r) => ({ pull_request_review_id: r.id, path: real.path, line: ADDED[1]! })),
      { pull_request_review_id: 41, path: real.path, line: ADDED[0]! },
      // Another review's thread on the other line changes nothing.
      { pull_request_review_id: 7, path: real.path, line: ADDED[1]! },
    ];
    const relay = new FakeRelay();
    relay.findings = [
      { line: ADDED[0]!, severity: 'high', title: 'found again' },
      { line: ADDED[1]!, severity: 'high', title: 'found once' },
    ];
    const outcome = await reviewWithLovable(gh, relay, { number: 9, head: HEAD, why: 'continuation', only: [real.path] }, options);
    assert.equal(outcome.kind, 'reviewed');
    const posted = gh.posted[0];
    assert.deepEqual(posted?.comments.map((c) => c.line), [ADDED[1]]);
    assert.match(posted?.body ?? '', /found again/);
  });

  it('reads every file after the cut too, and says the unasked continuation in its own words', async () => {
    const gh = new FakeRepo();
    gh.files = Array.from({ length: 4 }, (_, n) => filler(`src/f${n}.ts`, n));
    const relay = new FakeRelay();
    const why = 'continuation of the app\'s review: 2 file(s) left unread on this head';
    // The list named f0 and f2, then was cut: f1 was read, f3 may not have been.
    const outcome = await reviewWithLovable(gh, relay, { number: 9, head: HEAD, why, only: ['src/f0.ts', 'src/f2.ts'], after: 'src/f2.ts' }, { ...options, limits: { concurrency: 1, ...SMALL } });
    assert.equal(outcome.kind, 'reviewed');
    assert.ok(relay.calls.every((c) => !showed(c, 1)), 'nothing before the cut but the listed files');
    for (const n of [0, 2, 3]) assert.ok(relay.calls.some((c) => showed(c, n)), `file ${n} read`);
    const body = gh.posted[0]?.body ?? '';
    assert.ok(body.startsWith(`${LOVABLE_MARK} head=${HEAD} -->`), body);
    assert.doesNotMatch(body, /continuation of/);
    assert.match(body, /tous ceux qui la suivaient/);
  });

  it('reads after the cut a path the collation calls equal to the last one listed', async () => {
    // Git tells an é composed from an e and its accent apart; the English collation does not.
    const decomposed = 'src/cafe\u0301.ts';
    const composed = 'src/caf\u00e9.ts';
    const gh = new FakeRepo();
    gh.files = [filler(composed, 1), filler(decomposed, 2)];
    const relay = new FakeRelay();
    // The list sorted the decomposed path first, then was cut after it.
    const outcome = await reviewWithLovable(gh, relay, { number: 9, head: HEAD, why: 'continuation', only: [decomposed], after: decomposed }, { ...options, limits: { concurrency: 1, ...SMALL } });
    assert.equal(outcome.kind, 'reviewed');
    assert.ok(relay.calls.some((c) => showed(c, 1)), 'the composed path is read');
  });
});
