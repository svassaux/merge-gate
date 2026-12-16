import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { anchor, annotate } from '../src/diff.ts';
import type { Api, Response } from '../src/github.ts';
import { ASKED_MARK, LOVABLE_MARK, unreadPaths } from '../src/model.ts';
import { VERDICTS_SCHEMA } from '../src/prompts.ts';
import { RelayError, type JsonAnswer, type JsonRequest, type Relay } from '../src/relay.ts';
import { DEEP, reviewWithLovable, SECOND, WIDE, type ReviewOptions } from '../src/review.ts';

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
  existing: { user: { login: string }; state: string; commit_id?: string }[] = [];
  readonly posted: Posted[] = [];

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
      // As GitHub lists them: 100 a page, 3,000 at most, and 200 all the same past them.
      const page = Number(/[?&]page=(\d+)/.exec(short)?.[1] ?? 1);
      return ok(this.files.slice(0, 3_000).slice((page - 1) * 100, page * 100));
    }
    if (method === 'GET' && short.startsWith('/contents/')) {
      const file = decodeURIComponent(short.slice('/contents/'.length).split('?')[0] ?? '');
      return file === real.path
        ? ok({ type: 'file', encoding: 'base64', content: Buffer.from(real.content).toString('base64') })
        : { status: 404, data: null as T };
    }
    if (method === 'GET' && short.startsWith('/pulls/9/reviews')) return ok(this.existing);
    if (method === 'POST' && short === '/pulls/9/reviews') {
      this.posted.push(body as Posted);
      return { status: this.reviewAnswers.shift() ?? 200, data: null as T };
    }
    throw new Error(`unexpected ${method} ${short}`);
  }
}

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

  async json<T>(req: JsonRequest): Promise<JsonAnswer<T>> {
    const verify = req.schema === VERDICTS_SCHEMA;
    this.calls.push({ model: req.model, effort: req.effort, verify, user: req.user, system: req.system });
    this.onCall();
    const error = this.fail(req, this.calls.length);
    if (error) throw error;
    const done = (value: unknown) => ({ value: value as T, usage: { prompt: 100, completion: 10, reasoning: 5 }, model: req.model, ms: 1000 });
    if (!verify) {
      if (this.offSchema) return done(this.offSchema(this.calls.length));
      const findings = req.model === this.finder && !req.system.includes('across files') ? this.findings : [];
      return done({
        findings: findings.map((f) => ({ path: real.path, category: 'logic', explanation: `Because ${f.title}.`, fix: 'Fix it.', ...f })),
      });
    }
    if (req.model === this.offSchemaVerifier) return done({});
    const candidates = JSON.parse(req.user.slice(req.user.indexOf('[', req.user.indexOf('===== CANDIDATE FINDINGS')))) as (Proposed & { id: number })[];
    // A candidate whose title says "passed over" gets no verdict, as a verifier may forget one; one that
    // says "no keep" a verdict with neither a yes nor a no.
    const judged = candidates.filter((c) => !c.title.includes('passed over'));
    return done({
      verdicts: judged.map((c) => (c.title.includes('no keep') ? { ...c, reason: 'traced' } : { ...c, keep: !c.title.includes('reject'), reason: 'traced' })),
    });
  }
}

const options: ReviewOptions = { clock: () => 0 };
const review = (gh: FakeRepo, relay: Relay, opts = options) => reviewWithLovable(gh, relay, { number: 9, head: HEAD, why: 'crédits épuisés' }, opts);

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
    const outcome = await review(gh, relay, { ...options, limits: { concurrency: 1 } });
    assert.equal(outcome.kind, 'reviewed');
    const deep = relay.calls.filter((c) => c.model === DEEP.id).map((c) => c.effort);
    // The chunk, then the whole diff: high times out twice, medium answers; the verification starts at medium.
    assert.deepEqual(deep, ['high', 'medium', 'high', 'medium', 'medium']);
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

  it('keeps a review with many findings under the size GitHub accepts', async () => {
    const gh = new FakeRepo();
    const relay = new FakeRelay();
    relay.findings = Array.from({ length: 60 }, (_, i) => ({ line: ADDED[0]!, severity: 'low' as const, title: `minor ${i} ${'x'.repeat(2_000)}` }));
    const outcome = await review(gh, relay);
    assert.equal(outcome.kind, 'reviewed');
    const body = gh.posted[0]?.body ?? '';
    assert.ok(body.length < 65_536, String(body.length));
    assert.match(body, /de plus, coupée\(s\) : GitHub limite la taille d’une revue/);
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
      assert.deepEqual(await review(gh, relay), { kind: 'moved' });
      assert.ok(relay.calls.length > 0);
      assert.equal(gh.posted.length, 0);
    }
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

  it('fails as unavailable when no search could start in time', async () => {
    const gh = new FakeRepo();
    const relay = new FakeRelay();
    let t = 0;
    const outcome = await review(gh, relay, { clock: () => (t += 10 * 60_000) });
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

describe('the Lovable review reads every file', () => {
  it('gives every chunk a first reader before any gets a second: a search the clock cuts short leaves no file unread', async () => {
    // garmlink #237 (2026-12-14): 41 chunks, each read by two families in turn; the six minutes ran out on the
    // sixteenth and the files of the other twenty-five were never read, under a review that counted.
    const gh = new FakeRepo();
    gh.files = Array.from({ length: 11 }, (_, n) => filler(`src/f${n}.ts`, n));
    const relay = new FakeRelay();
    let t = 0;
    relay.onCall = () => (t += 45_000);
    const outcome = await review(gh, relay, { clock: () => t, limits: { concurrency: 1, ...SMALL } });
    assert.equal(outcome.kind, 'reviewed');
    // The eleven first readers take 8 min 15 s: past the six minutes of the second opinions (none was started;
    // the old order spent the six minutes reading the first chunks twice and left the others without a reader),
    // within the nine of the first readers.
    assert.equal(relay.calls.length, 11);
    assert.ok(relay.calls.every((c) => c.model === WIDE.id));
    for (let n = 0; n < 11; n++) assert.equal(relay.calls.filter((c) => showed(c, n)).length, 1, `file ${n} read once`);
    const body = gh.posted[0]?.body ?? '';
    assert.match(body, /11 fichier\(s\) relu\(s\) en 11 lot\(s\)/);
    assert.doesNotMatch(body, /Non relus/);
  });

  it('lets the first readers run past the search deadline, which only the second opinions obey', async () => {
    const gh = new FakeRepo();
    gh.files = Array.from({ length: 4 }, (_, n) => filler(`src/f${n}.ts`, n));
    const relay = new FakeRelay();
    let t = 0;
    relay.onCall = () => (t += 60_000);
    const outcome = await review(gh, relay, { clock: () => t, limits: { concurrency: 1, find: 60_000, cover: 9 * 60_000, ...SMALL } });
    assert.equal(outcome.kind, 'reviewed');
    // Four minutes of first readers, past the one minute the second opinions had: no second opinion was started.
    assert.equal(relay.calls.length, 4);
    assert.ok(relay.calls.every((c) => c.model === WIDE.id));
    assert.doesNotMatch(gh.posted[0]?.body ?? '', /Non relus/);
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
    // The count says what was done: three first readers, the whole diff, three third readers; the three deep reads skipped are not counted.
    assert.match(gh.posted[0]?.body ?? '', /7 recherche\(s\) faite\(s\) sur 10/);
  });

  it('names the files nobody could read, and unreadPaths reads exactly those back from the review', async () => {
    const names = ['app/(app)/dashboard/[id]/page.tsx', 'src/with space.ts', 'src/ünï.ts', 'src/a$b.ts'];
    for (const askedBy of [undefined, 'svassaux']) {
      const gh = new FakeRepo();
      gh.files = [filler('src/read.ts', 0), ...names.map((name, i) => filler(name, i + 1))];
      const relay = new FakeRelay();
      // Every model fails on the four last files; the first reads fine.
      relay.fail = (req) => (/marker[1-4]_0 /.test(req.user) ? new RelayError('error', 500, 'relais 500') : null);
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
    gh.files = [filler('src/read.ts', 0), ...Array.from({ length: 400 }, (_, n) => filler(long(n), n + 1))];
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
    assert.match(body, /1 fichier\(s\) relu\(s\) en 1 lot\(s\)/);
  });

  it('says so, and reads nothing, when none of the files it was told about is in the diff any more', async () => {
    const gh = new FakeRepo();
    const relay = new FakeRelay();
    const outcome = await reviewWithLovable(gh, relay, { number: 9, head: HEAD, why: 'asked again', askedBy: 'svassaux', only: ['src/gone.ts'] }, options);
    assert.equal(outcome.kind, 'reviewed');
    assert.equal(relay.calls.length, 0);
    assert.match(gh.posted[0]?.body ?? '', /aucun des fichiers non relus ne figure plus dans le diff/);
  });
});
