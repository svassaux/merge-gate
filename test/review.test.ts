import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { anchor, annotate } from '../src/diff.ts';
import type { Api, Response } from '../src/github.ts';
import { ASKED_MARK, leftLine, leftOf, LOVABLE_MARK, unreadPaths } from '../src/model.ts';
import type { RawThread } from '../src/history.ts';
import { COMPARE_SCHEMA, FINDINGS_FACTS_SCHEMA, GROUPS_SCHEMA, VERDICTS_LATER_SCHEMA, VERDICTS_SCHEMA } from '../src/prompts.ts';
import { RelayError, type JsonAnswer, type JsonRequest, type Relay } from '../src/relay.ts';
import { DEEP, reviewWithLovable, SECOND, WIDE, type ReviewOptions } from '../src/review.ts';
import { mentionsApp } from '../src/reviewer.ts';
import { contentsOf } from './helpers.ts';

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
/** The version of the pull request reviewed before, in the tests of a later one. */
const PREVIOUS = 'a'.repeat(40);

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
  existing: { id?: number; user: { login: string; type?: string }; state: string; commit_id?: string; submitted_at?: string; body?: string; author_association?: string }[] = [];
  isPrivate = true;
  /** The real file at `PREVIOUS`; null: not there. */
  before: string | null = null;
  /** Other files, at the head and at `PREVIOUS`. */
  others: Record<string, { head: string; before: string | null }> = {};
  /** What happened to the pull request, as GitHub lists it; null: it does not. */
  events: { event: string; created_at: string }[] | null = [];
  /** The review threads of the pull request; null: GitHub does not give them. */
  threads: RawThread[] | null = null;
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
    if (!this.threads) throw new Error('GraphQL 502');
    return { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: this.threads } } } } as T;
  }

  async rest<T>(method: string, path: string, body?: unknown): Promise<Response<T>> {
    const short = path.replace(this.repoPath(''), '');
    const ok = (data: unknown) => ({ status: 200, data: data as T });
    if (method === 'GET' && short === '/pulls/9' && this.gone) return { status: 404, data: null as T };
    if (method === 'GET' && short === '/pulls/9') {
      return ok({ title: 'A change', body: '<!-- merge-gate:header -->\n> [!WARNING]\n> Non relu par Copilot\n<!-- /merge-gate:header -->\n\nWhat it does.', head: { sha: this.head }, base: { repo: { private: this.isPrivate } }, changed_files: this.files.length });
    }
    if (method === 'GET' && short.startsWith('/pulls/9/files')) {
      if (this.filesStatus !== 200) return { status: this.filesStatus, data: { message: 'Sorry, the diff exceeded the maximum number of files' } as T };
      // As GitHub lists them: 3,000 at most, and 200 all the same past them.
      return ok(paged(this.files.slice(0, 3_000), short));
    }
    if (method === 'GET' && short.startsWith('/contents/')) {
      const [name, query] = short.slice('/contents/'.length).split('?');
      const path = decodeURIComponent(name ?? '');
      const file = path === real.path ? { head: real.content, before: this.before } : this.others[path];
      if (query !== `ref=${HEAD}` && query !== `ref=${PREVIOUS}`) throw new Error(`unexpected ${short}`);
      const text = (query === `ref=${HEAD}` ? file?.head : file?.before) ?? null;
      return text !== null
        ? ok(contentsOf(text))
        : { status: 404, data: null as T };
    }
    if (method === 'GET' && short.startsWith('/pulls/9/reviews')) return ok(paged(this.existing, short));
    if (method === 'GET' && short.startsWith('/issues/9/events')) return this.events ? ok(paged(this.events, short)) : { status: 403, data: null as T };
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
  /** The real file, unless a test says otherwise. */
  path?: string;
  line: number;
  severity: 'high' | 'medium' | 'low';
  title: string;
  explanation?: string;
}

/**
 * A relay whose finders propose `findings` (one model only, the second reader unless `finder` says otherwise, so
 * each is proposed once) and whose verifier keeps every candidate whose title does not say "reject". `fail`
 * throws for a call it names; `onCall` lets a test move its clock as the calls take their time.
 */
class FakeRelay implements Relay {
  readonly calls: { model: string; effort: string | null; verify: boolean; user: string; system: string; schema: unknown }[] = [];
  findings: Proposed[] = [];
  finder: string = SECOND.id;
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
  /** The discussion the verifier says raises a candidate, by the candidate's title. */
  raisedIn: Record<string, unknown> = {};
  /** The titles of the candidates the verifier says a discussion's answer settles. */
  settles: string[] = [];
  /** The titles the grouping call puts together; anything but the title of a finding, it gives for a number. */
  sameDefect: unknown[][] = [];
  /** The candidates the verifier rejects as another's duplicate, by title: that one's title, or what it writes instead of its number. */
  duplicateOf: Record<string, string | number> = {};
  /** How the verifier writes the number of a candidate. */
  numbered: (id: number) => unknown = (id) => id;

  async json<T>(req: JsonRequest): Promise<JsonAnswer<T>> {
    const verify = req.schema === VERDICTS_SCHEMA || req.schema === VERDICTS_LATER_SCHEMA;
    this.calls.push({ model: req.model, effort: req.effort, verify, user: req.user, system: req.system, schema: req.schema });
    this.onCall();
    const error = this.fail(req, this.calls.length);
    if (error) throw error;
    const done = (value: unknown) => ({ value: value as T, usage: { prompt: 100, completion: 10, reasoning: 5 }, model: req.model, ms: 1000 });
    if (req.schema === GROUPS_SCHEMA) {
      const listed = JSON.parse(req.user.slice(req.user.indexOf('[', req.user.indexOf('===== FINDINGS')))) as { id: number; title: string }[];
      return done({ groups: this.sameDefect.map((titles) => ({ ids: titles.flatMap((title) => (listed.some((f) => f.title === title) ? listed.filter((f) => f.title === title).map((f) => f.id) : [title])), cause: 'one cause' })) });
    }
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
    // A candidate whose title or explanation says "passed over" gets no verdict, as a verifier may forget one; one
    // whose title says "no keep" a verdict with neither a yes nor a no.
    const judged = candidates.filter((c) => ![c.title, c.explanation ?? ''].some((text) => text.includes('passed over')));
    const later = (c: Proposed) => (req.schema === VERDICTS_LATER_SCHEMA ? { discussion: this.raisedIn[c.title] ?? 0, ...(c.title.includes('not said settled') ? {} : { settled: this.settles.includes(c.title) }) } : {});
    const verdict = (c: Proposed & { id: number; path: string }) => {
      if (c.title.includes('no keep')) return { ...c, reason: 'traced' };
      const of = this.duplicateOf[c.title];
      const original = typeof of === 'string' ? (candidates.find((o) => o.title === of)?.id ?? of) : of;
      return { ...c, ...this.relocate(c), keep: !c.title.includes('reject') && original === undefined, reason: original === undefined ? 'traced' : `duplicate of #${original}.`, ...later(c) };
    };
    return done({ verdicts: judged.map((c) => ({ ...verdict(c), id: this.numbered(c.id) })) });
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
    // Every chunk by the two families, never by the dearest model; the lock file is never read.
    assert.deepEqual(new Set(relay.calls.filter((c) => !c.verify).map((c) => c.model)), new Set([WIDE.id, SECOND.id]));
    assert.match(posted.body, /pnpm-lock\.yaml/);
    // Named to the models, so that none reports a lock file or a build as not updated (seen on merge-gate #5).
    assert.ok(relay.calls.every((c) => /not shown here .*: pnpm-lock\.yaml \(modified\)/.test(c.user)));
    assert.ok(relay.calls.some((c) => c.user.includes('What it does.')));
    assert.ok(relay.calls.every((c) => !c.user.includes('Non relu par Copilot')), 'the gate’s own header is no claim of the author’s');

    // A verdict counts whether its number comes in quotes or not, and judges nothing when it numbers no candidate.
    const verdicts = async (numbered: (id: number) => unknown) => {
      const again = new FakeRepo();
      await review(again, Object.assign(new FakeRelay(), { findings: relay.findings.slice(0, 2), numbered }));
      return / (\d+) retenue\(s\) et (\d+) écartée/.exec(again.posted[0]?.body ?? '')?.slice(1).join(' ');
    };
    assert.equal(await verdicts(String), '1 1');
    for (const none of [(id: number) => [id], (id: number) => `${id}.0000000000000001`]) assert.equal(await verdicts(none), '0 0');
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
    assert.deepEqual(gh.posted.map((p) => leftOf(p.body)?.unsettled), [[], [real.path], [real.path]], 'the next version takes its file as new');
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
    // A second file, so the second reader also reads the whole diff: three of its calls in a row.
    gh.files.push({ filename: 'src/extra.ts', status: 'added', patch: '@@ -0,0 +1,2 @@\n+export const a = 1;\n+export const b = 2;' });
    const relay = new FakeRelay();
    relay.findings = [{ line: ADDED[0]!, severity: 'high', title: 'a real defect' }];
    relay.fail = (req) => (req.model !== WIDE.id && req.effort === 'high' ? new RelayError('timeout', 524, 'relais 524') : null);
    // A third file in a chunk of its own: the second reader reads it after its second timeout.
    gh.files.push(filler('src/third.ts', 3));
    const outcome = await review(gh, relay, { ...options, limits: { concurrency: 1, chunk: 3_000 } });
    assert.equal(outcome.kind, 'reviewed');
    const deep = relay.calls.filter((c) => c.model !== WIDE.id).map((c) => `${c.verify ? 'verify' : 'search'}:${c.effort}`);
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
    const deep = relay.calls.filter((c) => c.model === SECOND.id && !c.verify);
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
  it('gives every chunk a first reader before any gets a second, and sizes the second reading to its calls', async () => {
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
    // Then one round of 45 s for each call of the depth (each chunk, and the whole diff once), up to
    // 17 min 15 s, past the ten minutes it is sure of: the second reader reads every chunk.
    const deep = relay.calls.slice(11);
    assert.equal(deep.length, 12);
    assert.ok(deep.every((c) => c.model === SECOND.id));
    for (let n = 0; n < 11; n++) assert.ok(deep.some((c) => showed(c, n) && !c.system.includes('across files')), `file ${n} read by the second reader`);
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

  it('asks the second reader in the fast one\'s place when it fails, and never asks it twice on a chunk', async () => {
    const gh = new FakeRepo();
    gh.files = Array.from({ length: 3 }, (_, n) => filler(`src/f${n}.ts`, n));
    const relay = new FakeRelay();
    relay.fail = (req) => (req.model === WIDE.id ? new RelayError('error', 500, 'relais 500') : null);
    const outcome = await review(gh, relay, { ...options, limits: { concurrency: 1, ...SMALL } });
    assert.equal(outcome.kind, 'reviewed');
    assert.doesNotMatch(gh.posted[0]?.body ?? '', /Non relus/);
    const deep = relay.calls.filter((c) => c.model === SECOND.id);
    // One call a chunk (the stand-in), plus the whole diff once; the depth pass skipped what it had read.
    assert.equal(deep.filter((c) => !c.system.includes('across files')).length, 3);
    assert.equal(deep.filter((c) => c.system.includes('across files')).length, 1);
    // The count says what was done: three first readers, then the whole diff; the three reads skipped are not
    // counted.
    assert.match(gh.posted[0]?.body ?? '', /3 lot\(s\) lu\(s\) sur 3, en 1 passe\(s\)/);
    assert.match(gh.posted[0]?.body ?? '', /1 recherche\(s\) de plus faite\(s\) sur 4/);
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
    // From the second pass, the fast family fails on the first chunk: the other one reads it in its place.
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
    // The second pass asks the fast family at its first rung, as the review's first call did, and the other one too.
    assert.deepEqual([relay.calls[firstOfPass2]?.model, relay.calls[firstOfPass2]?.effort], [WIDE.id, WIDE.ladder[0]]);
    const standIn = relay.calls.slice(firstOfPass2).find((c) => c.model === SECOND.id);
    assert.deepEqual([standIn && showed(standIn, 0), standIn?.effort], [true, SECOND.ladder[0]]);
  });

  it('asks the second reader to verify even when the search\'s timeouts took its rungs away', async () => {
    const gh = new FakeRepo();
    gh.files = [gh.files[0]!, ...Array.from({ length: 2 }, (_, n) => filler(`src/f${n}.ts`, n))];
    const relay = new FakeRelay();
    relay.finder = WIDE.id;
    relay.findings = [{ line: ADDED[0]!, severity: 'medium', title: 'a real defect' }];
    // It times out on every search: its reading of each chunk and the whole diff.
    relay.fail = (req) => (req.model === SECOND.id && req.schema !== VERDICTS_SCHEMA ? new RelayError('timeout', 524, 'relais 524') : null);
    const outcome = await review(gh, relay, { ...options, limits: { concurrency: 1, ...SMALL } });
    assert.equal(outcome.kind, 'reviewed');
    assert.ok(relay.calls.some((c) => c.verify && c.model === SECOND.id), 'it verified');
  });

  it('has the dearest model judge the important candidates and nothing else, first, with the lesser ones beside them', async () => {
    const gh = new FakeRepo();
    // The first added line with another within three lines, and one far from both.
    const near = ADDED.find((n) => ADDED.includes(n + 3))!;
    const [far, farther] = ADDED.filter((n) => n > near + 10) as [number, number];
    const relay = new FakeRelay();
    relay.findings = [
      { line: far, severity: 'medium', title: 'medium alone' },
      { line: farther, severity: 'low', title: 'low alone' },
      { line: near, severity: 'high', title: 'important' },
      { line: near + 3, severity: 'medium', title: 'the same seen as lesser' },
    ];
    relay.duplicateOf = { 'the same seen as lesser': 'important' };
    await review(gh, relay);
    const judged = (user: string) => (JSON.parse(user.slice(user.indexOf('[', user.indexOf('===== CANDIDATE FINDINGS')))) as Proposed[]).map((c) => c.title);
    assert.deepEqual(relay.calls.filter((c) => c.verify).map((c) => [c.model, judged(c.user)]), [
      [DEEP.id, ['important', 'the same seen as lesser']],
      [SECOND.id, ['medium alone', 'low alone']],
    ]);
    assert.ok(relay.calls.every((c) => c.verify || c.model !== DEEP.id), 'it searches nothing');
    assert.match(gh.posted[0]?.body ?? '', /3 retenue\(s\) et 1 écartée\(s\)/, 'the duplicate is merged');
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

describe('the Lovable review of a later version', () => {
  const CHANGED = ADDED[0]!;
  /** Added lines the version before already had, away from the changed one. */
  const [READ, READ_TOO] = ADDED.filter((n) => n > CHANGED + 10) as [number, number];

  const said = (id: string, body: string, login = 'svassaux') => ({ id, url: `https://github.com/svassaux/demo/pull/9#${id}`, body, authorAssociation: 'OWNER', author: { __typename: 'User', login } });
  let opened = 0;
  const thread = (isResolved: boolean, line: number, ...bodies: string[]): RawThread => {
    const id = `r${++opened}`;
    const all = bodies.map((b, i) => said(`${id}-${i}`, b));
    return { id, isResolved, path: real.path, line, originalLine: line, diffSide: 'RIGHT', opening: { nodes: all.slice(0, 1) }, latest: { nodes: all, pageInfo: { hasPreviousPage: false, startCursor: null } } };
  };
  /** The link a finding gives to a thread. */
  const linkTo = (gh: FakeRepo, i = 0) => `[ce fil](${gh.threads![i]!.opening.nodes[0]!.url})`;
  /** The pull request after a second push: its first version was reviewed, one line changed since. */
  const pushedAgain = () => {
    const gh = new FakeRepo();
    gh.existing = [{ id: 1, user: { login: 'lovable-reviewer[bot]', type: 'Bot' }, state: 'COMMENTED', commit_id: PREVIOUS, body: `${LOVABLE_MARK} head=${PREVIOUS} -->\n${leftLine({ unread: [], unsettled: [] })}\n### Relecture Lovable` }];
    gh.before = real.content.split('\n').map((l, i) => (i === CHANGED - 1 ? 'what the line said before' : l)).join('\n');
    gh.threads = [];
    return gh;
  };

  /** The content of `filler`'s file, and the same where only its line 21 was otherwise at the version before. */
  const text = (n: number) => Array.from({ length: 25 }, (_, k) => `export const marker${n}_${k} = ${k};`).join('\n');
  const elsewhere = (n: number) => text(n).replace(`marker${n}_20 = 20`, `marker${n}_20 = 7`);

  it('reads again only the files changed since, and those the version before left', async () => {
    const gh = pushedAgain();
    gh.existing[0]!.body = `${LOVABLE_MARK} head=${PREVIOUS} -->\n${leftLine({ unread: ['src/unread.ts'], unsettled: ['src/unsettled.ts'] })}`;
    const same = (n: number) => ({ head: text(n), before: text(n) });
    gh.files = [...gh.files, filler('src/same.ts', 1), filler('src/unread.ts', 2), filler('src/unsettled.ts', 3), filler('src/new.ts', 4), filler('src/changed.ts', 5)];
    gh.others = { 'src/same.ts': same(1), 'src/unread.ts': same(2), 'src/unsettled.ts': same(3), 'src/new.ts': { head: text(4), before: null }, 'src/changed.ts': { head: text(5), before: elsewhere(5) } };
    const relay = new FakeRelay();
    relay.findings = [{ line: CHANGED, severity: 'high', title: 'a real defect' }];
    const outcome = await review(gh, relay);
    assert.deepEqual(outcome.kind === 'reviewed' && [outcome.read, outcome.unread], [5, 0]);
    assert.ok(relay.calls.every((c) => !showed(c, 1)), 'no call shows the one that did not change');
    const shown = (n: number) => relay.calls.some((c) => !c.verify && showed(c, n));
    assert.deepEqual([2, 3, 4, 5].map(shown), [true, true, true, true]);
    const cross = relay.calls.find((c) => c.system.includes('across files'))?.user ?? '';
    assert.match(cross, /unchanged since, so not shown here [^\n]*: src\/same\.ts\n/, 'the call over the whole says what it does not show');
    const chunk = relay.calls.find((c) => c.model === WIDE.id)?.user ?? '';
    assert.match(chunk, /unchanged since, so not read again: src\/same\.ts\n/);
    assert.match(gh.posted[0]?.body ?? '', /1 fichier\(s\) inchangé\(s\) depuis ne sont pas relus ici/);
    assert.match(gh.posted[0]?.body ?? '', /5 fichier\(s\) relu\(s\) sur 5/);
  });

  it('asks nothing when no file changed since, and still posts the review of the version', async () => {
    const gh = pushedAgain();
    gh.before = real.content;
    const relay = new FakeRelay();
    const outcome = await review(gh, relay);
    assert.deepEqual(outcome.kind === 'reviewed' && [outcome.read, outcome.unread], [0, 0]);
    assert.equal(relay.calls.length, 0);
    assert.ok(gh.posted[0]?.body.startsWith(`${LOVABLE_MARK} head=${HEAD} -->`), 'the gate counts it');
    assert.match(gh.posted[0]?.body ?? '', /aucun des 1 fichier\(s\) relisibles de cette PR n’a changé depuis la version précédente/);
  });

  it('reads the unchanged files too when the pull request changed base since, or when GitHub does not say', async () => {
    const calls = async (events: FakeRepo['events']) => {
      const gh = pushedAgain();
      gh.before = real.content;
      gh.existing[0]!.submitted_at = '2026-12-24T12:00:00Z';
      gh.events = events;
      const relay = new FakeRelay();
      await review(gh, relay);
      return relay.calls.length > 0;
    };
    // The names and the form GitHub answers with (FoodMeUp/melba #173 for the second).
    assert.equal(await calls([{ event: 'base_ref_changed', created_at: '2026-12-24T13:00:00Z' }]), true);
    assert.equal(await calls([{ event: 'automatic_base_change_succeeded', created_at: '2026-12-24T11:00:00Z' }]), true, 'while the review ran');
    assert.equal(await calls([{ event: 'base_ref_changed', created_at: '2026-12-24T08:00:00Z' }, { event: 'head_ref_force_pushed', created_at: '2026-12-24T13:00:00Z' }]), false);
    assert.equal(await calls(null), true);
  });

  it('reads a file emptied since', async () => {
    const gh = pushedAgain();
    gh.files = [{ filename: 'src/a.ts', status: 'modified', patch: '@@ -1,2 +0,0 @@\n-export const a = 1;\n-export const b = 2;' }];
    gh.others = { 'src/a.ts': { head: '', before: 'export const a = 1;\nexport const b = 2;\n' } };
    const relay = new FakeRelay();
    await review(gh, relay);
    assert.ok(relay.calls.some((c) => c.user.includes('export const b = 2;')));
  });

  it('reads in a continuation the files it is told were unread, changed or not, and past the cut of their list only the changed ones', async () => {
    const gh = pushedAgain();
    gh.files = [filler('src/a.ts', 1), filler('src/b.ts', 2), filler('src/c.ts', 3)];
    gh.others = { 'src/a.ts': { head: text(1), before: text(1) }, 'src/b.ts': { head: text(2), before: text(2) }, 'src/c.ts': { head: text(3), before: elsewhere(3) } };
    const relay = new FakeRelay();
    const outcome = await reviewWithLovable(gh, relay, { number: 9, head: HEAD, why: 'continuation', only: ['src/a.ts'], after: 'src/a.ts' }, options);
    assert.deepEqual(outcome.kind === 'reviewed' && outcome.read, 2);
    assert.deepEqual([1, 2, 3].map((n) => relay.calls.some((c) => showed(c, n))), [true, false, true]);
  });

  it('opens a thread on what changed since, or on an important defect; the rest of the code already read goes to the body', async () => {
    const gh = pushedAgain();
    const relay = new FakeRelay();
    relay.findings = [
      { line: CHANGED, severity: 'medium', title: 'medium on the changed line' },
      { line: READ, severity: 'medium', title: 'medium on code already read' },
      { line: READ_TOO, severity: 'high', title: 'high on code already read' },
    ];
    await review(gh, relay);
    const [posted] = gh.posted;
    assert.deepEqual(new Set(posted?.comments.map((c) => c.line)), new Set([CHANGED, READ_TOO]));
    assert.match(posted?.body ?? '', /Sur du code déjà relu[\s\S]*medium on code already read/);
    assert.ok(relay.calls.some((c) => !c.verify && c.user.includes(`${real.path}: ${CHANGED}\n`)), 'the finders know the changed lines');
  });

  it('does not raise again what a thread holds: still open, or settled by its answer', async () => {
    const gh = pushedAgain();
    gh.threads = [thread(false, CHANGED, 'The lock is never released'), thread(true, READ, 'The retry has no limit', 'Intended: the caller bounds it')];
    // On a private repository the answer of anyone let in counts, even of one who cannot write to it.
    Object.assign(gh.threads[1]!.latest.nodes[1]!, { authorAssociation: 'NONE', author: { __typename: 'User', login: 'reader' } });
    const relay = new FakeRelay();
    relay.findings = [
      { line: CHANGED, severity: 'high', title: 'the lock again' },
      { line: READ, severity: 'high', title: 'reject the retry again' },
      { line: READ, severity: 'high', title: 'this duplicate of it' },
      { line: READ_TOO, severity: 'high', title: 'a new defect' },
      { line: CHANGED, severity: 'high', title: 'reject what an open thread raises' },
    ];
    relay.raisedIn = { 'reject what an open thread raises': 1, 'the lock again': 1, 'reject the retry again': 2, 'this duplicate of it': 2 };
    relay.settles = ['reject the retry again'];
    relay.duplicateOf = { 'this duplicate of it': 'reject the retry again' };
    await review(gh, relay);
    const [posted] = gh.posted;
    assert.deepEqual(posted?.comments.map((c) => c.line), [READ_TOO]);
    assert.doesNotMatch(JSON.stringify(posted), /the retry again/);
    const [, raised = ''] = /Déjà signalées dans un fil encore ouvert\n(.*the lock again.*)/.exec(posted?.body ?? '') ?? [];
    assert.ok(raised.includes(linkTo(gh)), 'said in the body, with the link to its thread');
    assert.match(posted?.body ?? '', / 1 remarque\(s\) déjà réglée\(s\)/);
    // The models read the answer itself, not only the question.
    assert.ok(relay.calls.filter((c) => c.verify).every((c) => /resolved[\s\S]*The retry has no limit[\s\S]*Intended: the caller bounds it/.test(c.user)));
  });

  it('raises again a point whose answer the code contradicts, on a changed line only, and links its thread', async () => {
    const gh = pushedAgain();
    gh.threads = [thread(true, CHANGED, 'The lock is never released', 'Fixed'), thread(true, READ, 'The retry has no limit', 'Fixed')];
    const relay = new FakeRelay();
    relay.findings = [
      { line: CHANGED, severity: 'medium', title: 'the lock is still held' },
      { line: READ, severity: 'high', title: 'the retry still has none' },
    ];
    relay.raisedIn = { 'the lock is still held': 1, 'the retry still has none': 2 };
    await review(gh, relay);
    const [posted] = gh.posted;
    assert.deepEqual(posted?.comments.map((c) => c.line), [CHANGED]);
    assert.ok(posted?.comments[0]?.body.includes(gh.threads[0]!.opening.nodes[0]!.url));
    assert.match(posted?.body ?? '', /Sur du code déjà relu[\s\S]*the retry still has none/);
  });

  it('takes a thread for settled only by an answer that counts, and only one the call was shown', async () => {
    const gh = pushedAgain();
    gh.isPrivate = false;
    gh.existing[0]!.author_association = 'OWNER';
    const byDesign = said('stranger', 'By design, nothing to do', 'someone');
    const closed = thread(true, READ, 'The retry has no limit');
    gh.threads = [{ ...closed, latest: { ...closed.latest, nodes: [...closed.latest.nodes, { ...byDesign, authorAssociation: 'NONE' }] } }];
    const relay = new FakeRelay();
    relay.findings = [
      { line: READ, severity: 'high', title: 'the retry still has none' },
      { line: READ_TOO, severity: 'high', title: 'said to be in a thread too old for the call' },
      { line: CHANGED, severity: 'medium', title: 'reject as settled by nobody' },
      { line: CHANGED, severity: 'medium', title: 'reject as settled by no number' },
    ];
    // The oldest thread, answered, that the newer ones leave no room for.
    const old = { ...thread(true, READ_TOO, 'Something else', 'Fixed'), path: 'src/old.ts' };
    const newer = Array.from({ length: 200 }, () => thread(true, READ, 'x'.repeat(2_000), 'Done'));
    gh.threads = [old, ...newer, ...(gh.threads ?? [])];
    relay.raisedIn = { 'the retry still has none': gh.threads.length, 'said to be in a thread too old for the call': 1, 'reject as settled by nobody': gh.threads.length, 'reject as settled by no number': [gh.threads.length - 1] };
    relay.settles = ['reject as settled by nobody', 'reject as settled by no number'];
    relay.findings.push({ line: CHANGED, severity: 'medium', title: 'reject, not said settled or not' });
    await review(gh, relay);
    const unverified = /#### Non vérifiées[^\n]*\n([\s\S]*)/.exec(gh.posted[0]?.body ?? '')?.[1] ?? '';
    for (const title of ['reject as settled by nobody', 'reject as settled by no number', 'reject, not said settled or not']) assert.ok(unverified.includes(title), title);
    assert.deepEqual(gh.posted[0]?.comments.map((c) => c.line), [READ, READ_TOO], 'resolved by its author without an answer, it still holds');
    assert.doesNotMatch(JSON.stringify(gh.posted[0]), /Déjà évoqué/);
    assert.ok(relay.calls.every((c) => !c.user.includes('By design, nothing to do')));
  });

  it('loses no finding by grouping: a place already taken, or a thread that raised only one of them, leaves the thread to the other', async () => {
    const gh = pushedAgain();
    gh.before = null;
    const relay = new FakeRelay();
    relay.findings = [
      { line: READ, severity: 'high', title: 'on the same line' },
      { line: READ, severity: 'medium', title: 'the lead without a line' },
      { line: READ_TOO, severity: 'medium', title: 'its other place' },
    ];
    relay.sameDefect = [['the lead without a line', 'its other place']];
    await review(gh, relay);
    assert.deepEqual(gh.posted[0]?.comments.map((c) => c.line), [READ, READ_TOO]);
    const other = gh.posted[0]?.comments[1]?.body ?? '';
    assert.ok(other.includes(`\`${real.path}:${READ}\` (the lead without a line)`), 'the thread names the one that found no line');

    // The model names a group's members in any order: an important one still takes its line before a medium one.
    const order = pushedAgain();
    relay.findings = [
      { line: READ, severity: 'high', title: 'important, on read code' },
      { line: READ, severity: 'medium', title: 'on the same line' },
      { line: CONTEXT.at(-1)!, severity: 'medium', title: 'its other place' },
    ];
    order.before = null;
    relay.sameDefect = [['its other place', 'important, on read code']];
    await review(order, relay);
    assert.match(order.posted[0]?.comments.find((c) => c.line === READ)?.body ?? '', /important, on read code/);

    const known = pushedAgain();
    known.threads = [thread(true, READ, 'The retry has no limit', 'Fixed')];
    relay.findings = [
      { line: READ, severity: 'medium', title: 'the retry still has none' },
      { line: READ_TOO, severity: 'high', title: 'a new defect' },
    ];
    relay.raisedIn = { 'the retry still has none': 1 };
    relay.sameDefect = [['the retry still has none', 'a new defect']];
    await review(known, relay);
    assert.deepEqual(known.posted[0]?.comments.map((c) => c.line), [READ_TOO]);

    // The thread keeps the link of the point already raised, the worst severity of the group, and sits on an added line.
    assert.ok(known.posted[0]?.comments[0]?.body.includes(known.threads[0]!.opening.nodes[0]!.url));
    const lead = pushedAgain();
    lead.before = null;
    relay.raisedIn = {};
    relay.findings = [
      { line: CONTEXT[0]!, severity: 'high', title: 'on a context line' },
      { line: READ, severity: 'low', title: 'a minor one' },
      { line: READ, severity: 'medium', title: 'on an added line' },
    ];
    relay.sameDefect = [['on a context line', 'on an added line']];
    await review(lead, relay);
    assert.deepEqual(lead.posted[0]?.comments.map((c) => c.line), [READ]);
    assert.match(lead.posted[0]?.comments[0]?.body ?? '', /importante/);
    const worst = pushedAgain();
    worst.before = null;
    relay.findings = [
      { line: READ, severity: 'medium', title: 'the lesser' },
      { line: READ_TOO, severity: 'high', title: 'the worse' },
    ];
    relay.sameDefect = [['the lesser', 'the worse']];
    await review(worst, relay);
    assert.deepEqual(worst.posted[0]?.comments.map((c) => c.line), [READ_TOO]);

    // Two groups that share a finding are one defect: one thread, which names every place.
    const twice = pushedAgain();
    twice.before = null;
    relay.raisedIn = {};
    relay.findings = [CHANGED, READ, READ_TOO].map((line, i) => ({ line, severity: 'medium' as const, title: `place ${i}` }));
    relay.sameDefect = [['place 0', 'place 1'], ['place 1', 'place 2']];
    await review(twice, relay);
    assert.deepEqual(twice.posted[0]?.comments.map((c) => c.line), [CHANGED]);
    for (const [i, line] of [READ, READ_TOO].entries()) assert.ok(twice.posted[0]?.comments[0]?.body.includes(`\`${real.path}:${line}\` (place ${i + 1})`));
  });

  it('opens one thread for one defect seen at two places, and names the other place in it', async () => {
    const defects: Proposed[] = [
      { line: READ, severity: 'medium', title: 'seen from the caller' },
      { line: CHANGED, severity: 'medium', title: 'seen from the function' },
      { line: CHANGED, severity: 'medium', title: 'seen there again' },
      { line: READ_TOO, severity: 'high', title: 'another defect' },
    ];
    const gh = pushedAgain();
    const relay = new FakeRelay();
    relay.findings = defects;
    relay.sameDefect = [['seen from the caller', 'seen from the function', 'seen there again']];
    await review(gh, relay);
    const [posted] = gh.posted;
    assert.deepEqual(new Set(posted?.comments.map((c) => c.line)), new Set([CHANGED, READ_TOO]), 'the place that changed carries the thread');
    assert.equal(posted?.comments.length, 2);
    const one = posted?.comments.find((c) => c.line === CHANGED)?.body ?? '';
    assert.ok(one.includes(`${real.path}:${READ}`) && one.includes('seen from the caller'));
    assert.ok(!one.includes(`${real.path}:${CHANGED}`), 'its own line is not another place');

    // A group of what is no number is none.
    const none = pushedAgain();
    relay.sameDefect = [[true, 'seen from the caller'], [[1], 'seen from the function']];
    await review(none, relay);
    assert.deepEqual(new Set(none.posted[0]?.comments.map((c) => c.line)), new Set([CHANGED, READ_TOO]));
    assert.doesNotMatch(JSON.stringify(none.posted[0]), /Même cause/);

    // A number in quotes is one: 1 is the most severe finding.
    const quoted = pushedAgain();
    relay.sameDefect = [['1', 'seen from the function']];
    await review(quoted, relay);
    assert.match(JSON.stringify(quoted.posted[0]?.comments), /seen from the function[^}]*Même cause[^}]*another defect/);

    // The grouping call fails: nothing is lost, each finding stands for itself.
    const alone = pushedAgain();
    relay.sameDefect = [['seen from the caller', 'seen from the function', 'seen there again']];
    relay.fail = (req) => (req.schema === GROUPS_SCHEMA ? new RelayError('error', 500, 'relais 500') : null);
    await review(alone, relay);
    assert.match(alone.posted[0]?.body ?? '', /Sur du code déjà relu[\s\S]*seen from the caller/);
    assert.deepEqual(new Set(alone.posted[0]?.comments.map((c) => c.line)), new Set([CHANGED, READ_TOO]));
    assert.equal(alone.posted[0]?.comments.length, 2);
    const onLine = alone.posted[0]?.comments.find((c) => c.line === CHANGED)?.body ?? '';
    const offLine = ['seen from the function', 'seen there again'].filter((title) => !onLine.includes(title));
    assert.equal(offLine.length, 1, 'two on one line: the thread says one');
    assert.ok(alone.posted[0]?.body.includes(offLine[0]!), 'and the body the other');
    for (const { title } of defects) assert.ok(JSON.stringify(alone.posted[0]).includes(title), title);
  });

  it('opens it on whichever place changed, in another file too, and names every other place of the defect', async () => {
    const text = (n: number) => Array.from({ length: 25 }, (_, k) => `export const marker${n}_${k} = ${k};`).join('\n');
    const gh = pushedAgain();
    gh.files = [...gh.files, filler('src/b.ts', 2)];
    gh.others = { 'src/b.ts': { head: text(2), before: text(2).replace('marker2_4 = 4', 'marker2_4 = 7') } };
    const relay = new FakeRelay();
    relay.findings = [
      { line: READ, severity: 'medium', title: 'seen from the caller' },
      { path: 'src/b.ts', line: 5, severity: 'medium', title: 'seen from the function' },
    ];
    relay.sameDefect = [['seen from the caller', 'seen from the function']];
    await review(gh, relay);
    assert.deepEqual(gh.posted[0]?.comments.map((c) => [c.path, c.line]), [['src/b.ts', 5]]);
    assert.ok(gh.posted[0]?.comments[0]?.body.includes(`\`${real.path}:${READ}\` (seen from the caller)`));

    // The verifier rejects the finding on the changed line as a duplicate of the other: its place still opens the thread.
    const duplicate = pushedAgain();
    relay.findings = [
      { line: READ, severity: 'medium', title: 'kept, on code already read' },
      { line: CHANGED, severity: 'medium', title: 'this duplicate of it' },
    ];
    relay.sameDefect = [];
    relay.duplicateOf = { 'this duplicate of it': 'kept, on code already read' };
    const same = pushedAgain();
    await review(duplicate, relay);
    relay.findings = relay.findings.map((f) => ({ ...f, line: READ }));
    await review(same, relay);
    assert.match(same.posted[0]?.body ?? '', /Sur du code déjà relu[\s\S]*kept, on code already read/);
    assert.doesNotMatch(same.posted[0]?.body ?? '', /Même cause/, 'a duplicate on the same line is no other place');
    assert.deepEqual(duplicate.posted[0]?.comments.map((c) => c.line), [CHANGED]);
    assert.match(duplicate.posted[0]?.comments[0]?.body ?? '', /kept, on code already read/);
    assert.ok(duplicate.posted[0]?.comments[0]?.body.includes(`${real.path}:${READ}`));
  });

  it('leaves to the finding a duplicate repeats its place and its thread, and loses none that repeats nothing judged', async () => {
    const relay = new FakeRelay();
    // The thread still open that raises the duplicate raises the finding kept for it.
    const raised = pushedAgain();
    raised.threads = [thread(false, READ, 'The lock is never released')];
    relay.findings = [
      { line: CHANGED, severity: 'high', title: 'the lock again' },
      { line: READ, severity: 'high', title: 'seen from its thread' },
    ];
    relay.duplicateOf = { 'seen from its thread': 'the lock again' };
    relay.raisedIn = { 'seen from its thread': 1 };
    await review(raised, relay);
    assert.deepEqual(raised.posted[0]?.comments, []);
    const listed = (gh: FakeRepo) => /Déjà signalées dans un fil encore ouvert\n(.*)/.exec(gh.posted[0]?.body ?? '')?.[1] ?? '';
    assert.ok(listed(raised).includes('the lock again') && listed(raised).includes(linkTo(raised)));
    // Even when the verifier gave that one no verdict.
    const unsaid = pushedAgain();
    unsaid.threads = raised.threads;
    relay.findings[0]!.title = 'the lock, passed over';
    relay.duplicateOf = { 'seen from its thread': 'the lock, passed over' };
    await review(unsaid, relay);
    assert.deepEqual(unsaid.posted[0]?.comments, []);
    assert.ok(listed(unsaid).includes('the lock, passed over') && listed(unsaid).includes(linkTo(unsaid)));
    relay.findings[0]!.title = 'the lock again';
    relay.duplicateOf = { 'seen from its thread': 'the lock again' };
    const answered = pushedAgain();
    answered.threads = [thread(true, READ, 'The lock is never released', 'Fixed')];
    await review(answered, relay);
    assert.ok(answered.posted[0]?.comments[0]?.body.includes(`Déjà évoqué dans ${linkTo(answered)}`));

    // One nobody judged, as it repeats itself or a finding nobody proposed, is still raised by its own thread; so is
    // the most severe of a chain that ends on such a one, by the thread of either.
    const unjudgedChains: [Proposed[], Record<string, string | number>][] = [
      [[], { 'the lock again': 'the lock again' }],
      [[], { 'the lock again': 99 }],
      [[{ line: READ, severity: 'low', title: 'passed over' }], { 'the lock again': 'passed over' }],
      [[{ line: CHANGED + 1, severity: 'high', title: 'worse' }], { worse: 'the lock again', 'the lock again': 99 }],
    ];
    for (const [others, duplicateOf] of unjudgedChains) {
      const unjudged = pushedAgain();
      unjudged.threads = [thread(false, READ, 'The lock is never released')];
      relay.findings = [{ line: CHANGED, severity: 'worse' in duplicateOf ? 'medium' : 'high', title: 'the lock again' }, ...others];
      relay.duplicateOf = duplicateOf;
      relay.raisedIn = { 'the lock again': 1 };
      await review(unjudged, relay);
      assert.deepEqual(unjudged.posted[0]?.comments, []);
      const item = listed(unjudged).split('\n').find((l) => l.includes(linkTo(unjudged))) ?? '';
      assert.ok(item.includes(`**${'worse' in duplicateOf ? 'worse' : 'the lock again'}**`), item);
    }

    // It repeats one the verifier gave no verdict on: its place, the one that changed, opens the thread.
    const passed = pushedAgain();
    relay.raisedIn = {};
    relay.findings = [
      { line: READ, severity: 'high', title: 'passed over' },
      { line: CHANGED, severity: 'high', title: 'seen where it changed' },
    ];
    relay.duplicateOf = { 'seen where it changed': 'passed over' };
    passed.threads = [thread(true, READ_TOO, 'Something', 'Intended')];
    await review(passed, relay);
    assert.deepEqual(passed.posted[0]?.comments.map((c) => c.line), [CHANGED]);
    assert.match(passed.posted[0]?.comments[0]?.body ?? '', /passed over[\s\S]*non vérifiée/i);

    // One that repeats a finding rejected for itself is rejected with it; one that repeats a finding nobody
    // proposed, itself, or its own duplicate, was not judged.
    relay.findings = [
      { line: CHANGED, severity: 'high', title: 'reject this one' },
      { line: CHANGED, severity: 'high', title: 'and the same again' },
      { line: READ, severity: 'medium', title: 'of nothing' },
      { line: READ_TOO, severity: 'medium', title: 'of the next' },
      { line: READ, severity: 'medium', title: 'of the one before' },
    ];
    // 1 is the one rejected for itself: neither -1 nor 1.5 names it.
    for (const [nothing, rejected] of [[99, 'reject this one'], [-1, 'candidate 1'], [1.5, 'reject this one']] as const) {
      const lost = pushedAgain();
      relay.duplicateOf = { 'and the same again': rejected, 'of nothing': nothing, 'of the next': 'of the one before', 'of the one before': 'of the next' };
      await review(lost, relay);
      const text = JSON.stringify(lost.posted[0]);
      assert.doesNotMatch(text, /reject this one|and the same again/);
      assert.match(lost.posted[0]?.body ?? '', /#### Non vérifiées[^\n]*\n[\s\S]*of nothing/, `duplicate of ${nothing}`);
      const cycle = (lost.posted[0]?.body ?? '').split('\n').filter((l) => l.includes('of the next') || l.includes('of the one before'));
      assert.equal(cycle.length, 1, 'one of the two stands for both');
      const [stands = '', repeated = ''] = (cycle[0] ?? '').split('Même cause :');
      const other = stands.includes('of the next') ? `${READ}\` (of the one before)` : `${READ_TOO}\` (of the next)`;
      assert.ok(repeated.includes(`\`${real.path}:${other}`), 'which names the place and the title of the other');
      assert.match(lost.posted[0]?.body ?? '', /3 écartée\(s\) à la vérification, 2 non vérifiée\(s\), sur 5 candidate/);
    }
  });

  it('does not name as another place the line past the diff its thread was moved from', async () => {
    const gh = pushedAgain();
    gh.files = [...gh.files, filler('src/b.ts', 2)];
    gh.others = { 'src/b.ts': { head: Array.from({ length: 27 }, (_, k) => `export const marker2_${k} = ${k};`).join('\n'), before: null } };
    const relay = new FakeRelay();
    relay.findings = [
      { path: 'src/b.ts', line: 26, severity: 'high', title: 'past the diff' },
      { path: 'src/b.ts', line: 25, severity: 'medium', title: 'on its last line' },
      { line: CHANGED, severity: 'medium', title: 'where it changed' },
    ];
    relay.sameDefect = [['past the diff', 'on its last line', 'where it changed']];
    await review(gh, relay);
    assert.deepEqual(gh.posted[0]?.comments.map((c) => [c.path, c.line]), [['src/b.ts', 25]]);
    assert.match(gh.posted[0]?.comments[0]?.body ?? '', new RegExp(`Même cause\\*\\* : \`${real.path}:${CHANGED}\` \\(where it changed\\)\\n`));
  });

  it('keeps one finding for a chain of duplicates that ends on none the verifier judged, whatever the order it gives them in', async () => {
    const lines = ADDED.filter((n) => n > CHANGED + 10).slice(0, 3) as [number, number, number];
    const kept = async (duplicateOf: Record<string, string | number>, severities: Record<string, Proposed['severity']> = {}, names = ['first', 'second', 'third']) => {
      const gh = pushedAgain();
      const relay = new FakeRelay();
      relay.findings = names.map((title, i) => ({ line: lines[i]!, severity: severities[title] ?? 'medium', title }));
      relay.duplicateOf = duplicateOf;
      await review(gh, relay);
      const body = gh.posted[0]?.body ?? '';
      assert.match(body, / 0 retenue\(s\) et 2 écartée\(s\) à la vérification, 1 non vérifiée\(s\), sur 3 candidate/);
      const said = [...body.split('\n').filter((l) => l.startsWith('- `src') || l.startsWith(`- \`${real.path}`)), ...(gh.posted[0]?.comments ?? []).map((c) => c.body)];
      assert.equal(said.length, 1, 'one place says them all');
      for (const [i, title] of names.entries()) assert.ok(said[0]?.includes(`**${title}**`) || said[0]?.includes(`${real.path}:${lines[i]}\` (${title})`), title);
      return /\*\*(first|second|third)[^*]*\*\*/.exec(said[0] ?? '')?.[1];
    };
    assert.equal(await kept({ first: 'second', second: 'third', third: 99 }), 'third', 'the one whose target was made up');
    assert.equal(await kept({ first: 99, second: 'first', third: 'second' }), 'first');
    assert.equal(await kept({ first: 'second', second: 'second', third: 'first' }), 'second', 'the one said to repeat itself');
    // Whichever is the most severe stands for them all, wherever it sits in the chain: a minor one would hide it.
    assert.equal(await kept({ first: 'second', second: 'third', third: 'second' }, { first: 'high' }), 'first');
    assert.equal(await kept({ first: 'second', second: 'third', third: 'second' }, { third: 'high' }), 'third');
    assert.equal(await kept({ first: 'second', second: 'third', third: 99 }, { first: 'high', second: 'low', third: 'low' }), 'first');
    assert.equal(await kept({ first: 'second', second: 'third', third: 'third' }, { second: 'high', third: 'low' }), 'second');
    const passed = ['first', 'second', 'third passed over'];
    assert.equal(await kept({ first: 'third passed over', second: 'first' }, { second: 'high', 'third passed over': 'low' }, passed), 'second', 'and one the verifier gave no verdict on');
  });

  it('gives a thread the words of the finding the verifier judged, and says where, when it opens on one nobody judged', async () => {
    const gh = pushedAgain();
    const relay = new FakeRelay();
    relay.findings = [
      { line: READ, severity: 'medium', title: 'judged here' },
      { line: CHANGED, severity: 'high', title: 'passed over there' },
    ];
    relay.sameDefect = [['judged here', 'passed over there']];
    await review(gh, relay);
    assert.deepEqual(gh.posted[0]?.comments.map((c) => c.line), [CHANGED]);
    const body = gh.posted[0]?.comments[0]?.body ?? '';
    assert.match(body, /^\*\*judged here\*\* · moyenne\n\nBecause judged here\./);
    assert.ok(body.includes(`**Même cause** : \`${real.path}:${READ}\` (vérifiée ici) ; \`${real.path}:${CHANGED}\` (passed over there, non vérifiée)\n`), body);

    // Under the cap it comes with the important ones, as the finding that opens it does.
    const capped = pushedAgain();
    capped.files = [filler('src/b.ts', 2), ...capped.files];
    capped.others = { 'src/b.ts': { head: 'x', before: null } };
    const both = Object.assign(new FakeRelay(), { sameDefect: relay.sameDefect, findings: [...relay.findings, { path: 'src/b.ts', line: 5, severity: 'medium', title: 'another, first by its path' }] });
    await review(capped, both, { ...options, limits: { threads: 1 } });
    assert.deepEqual(capped.posted[0]?.comments.map((c) => c.path), [real.path]);
    assert.match(capped.posted[0]?.body ?? '', /#### Au-delà du plafond[^\n]*\n[^\n]*another, first by its path/);

    // The other way round, the one nobody judged is a place of the thread, and is said so.
    const judged = pushedAgain();
    relay.findings = [
      { line: CHANGED, severity: 'medium', title: 'judged here' },
      { line: READ, severity: 'high', title: 'passed over there' },
    ];
    await review(judged, relay);
    assert.deepEqual(judged.posted[0]?.comments.map((c) => c.line), [CHANGED]);
    assert.ok(judged.posted[0]?.comments[0]?.body.includes(`**Même cause** : \`${real.path}:${READ}\` (passed over there, non vérifiée)\n`));

    // Nor was what repeats it.
    const again = pushedAgain();
    const more = Object.assign(new FakeRelay(), { sameDefect: relay.sameDefect, duplicateOf: { 'and again': 'passed over there' } });
    more.findings = [...relay.findings, { line: READ_TOO, severity: 'high', title: 'and again' }];
    await review(again, more);
    assert.ok(again.posted[0]?.comments[0]?.body.includes(`\`${real.path}:${READ_TOO}\` (and again, non vérifiée)`));

    // Both on one line: the thread needs no other place to say where the verdict was given.
    const together = pushedAgain();
    relay.findings = relay.findings.map((f) => ({ ...f, line: CHANGED }));
    await review(together, relay);
    const one = together.posted[0]?.comments[0]?.body ?? '';
    assert.match(one, /^\*\*judged here\*\*/);
    assert.ok(one.includes(`**Même cause** : \`${real.path}:${CHANGED}\` (passed over there, non vérifiée)\n`), one);
  });

  it('opens the thread of a group where the code changed, before a place already read of an important one', async () => {
    const gh = pushedAgain();
    const relay = new FakeRelay();
    relay.findings = [
      { line: READ, severity: 'high', title: 'important, on read code' },
      { line: CHANGED, severity: 'medium', title: 'where it changed' },
    ];
    relay.sameDefect = [['important, on read code', 'where it changed']];
    await review(gh, relay);
    assert.deepEqual(gh.posted[0]?.comments.map((c) => c.line), [CHANGED]);
    assert.match(gh.posted[0]?.comments[0]?.body ?? '', /^\*\*where it changed\*\* · importante\n/);
  });

  it('keeps the explanation of a finding however many places it names', async () => {
    const gh = pushedAgain();
    const relay = new FakeRelay();
    const again = Array.from({ length: 55 }, (_, i) => `seen again ${i} ${'x'.repeat(600)}`);
    relay.findings = [{ line: READ, severity: 'medium', title: 'on code already read' }, ...again.map((title, i) => ({ line: 5_000 + i, severity: 'medium' as const, title }))];
    relay.duplicateOf = Object.fromEntries(again.map((title) => [title, 'on code already read']));
    await review(gh, relay, { ...options, limits: { batch: 60 } });
    const item = (gh.posted[0]?.body ?? '').split('\n').find((l) => l.includes('**on code already read**')) ?? '';
    assert.match(item, /seen again 0 x+…\) ; .* ; \d+ autre\(s\) endroit\(s\)\. Because on code already read\. \*Correctif proposé :\* Fix it\.$/);
    const opened = pushedAgain();
    opened.before = null;
    await review(opened, relay, { ...options, limits: { batch: 60 } });
    const comment = opened.posted[0]?.comments[0]?.body ?? '';
    assert.match(comment, /Because on code already read\.[\s\S]*seen again 0 x+…\) ; .* ; \d+ autre\(s\) endroit\(s\)\n\n\*\*Correctif proposé\*\* : Fix it\./);
    for (const [text, max] of [[item, 1_500], [comment, 8_000]] as const) {
      const places = /Même cause\W+(`.*\)) ; \d+ autre\(s\)/.exec(text)?.[1] ?? '';
      assert.ok(places.length <= max / 3 && places.length > max / 3 - 250, `a third of the room, as far as whole places fill it: ${places.length} of ${max}`);
    }
    for (const text of [item, comment]) assert.equal((text.match(/seen again/g)?.length ?? 0) + Number(/(\d+) autre\(s\)/.exec(text)?.[1]), 55, 'none is left out in silence');
  });

  it('names the places of a finding in the room its text leaves, and cuts none of its fix for them', async () => {
    const texts = async (length: number, repeats: boolean) => {
      const relay = new FakeRelay();
      relay.findings = [
        { line: READ, severity: 'medium', title: 'the defect', explanation: 'x'.repeat(length) },
        ...(repeats ? [{ line: READ_TOO, severity: 'medium' as const, title: `its duplicate ${'y'.repeat(150)}` }] : []),
      ];
      relay.duplicateOf = { [relay.findings[1]?.title ?? '']: 'the defect' };
      const [listed, opened] = [pushedAgain(), pushedAgain()];
      opened.before = null;
      await review(listed, relay);
      await review(opened, relay);
      return [listed.posted[0]?.body.split('\n').find((l) => l.includes('**the defect**')) ?? '', opened.posted[0]?.comments[0]?.body ?? ''] as const;
    };
    const [item, comment] = await texts(0, false);
    for (const [i, max, bare] of [[0, 1_500, item.length], [1, 8_000, comment.length]] as const) {
      // Room for their count, not for the place itself.
      const length = max - bare - 60;
      assert.match((await texts(length, false))[i], /Fix it\./);
      const text = (await texts(length, true))[i];
      assert.ok(text.length <= max);
      assert.match(text, /Même cause\W+1 autre\(s\) endroit\(s\)[\s\S]*Fix it\./);
      assert.ok(text.includes('x'.repeat(length)), 'nor of its explanation');
      // Nor for their count, where nothing is left for it.
      const full = (await texts(max - bare, false))[i];
      assert.equal(full.length, max);
      assert.equal((await texts(max - bare, true))[i], full);
    }
    // A place shorter than their count is named where the count would not fit.
    const short = pushedAgain();
    short.files = [filler('a.ts', 2), ...short.files];
    short.others = { 'a.ts': { head: text(2), before: elsewhere(2) } };
    const brief = new FakeRelay();
    brief.findings = [{ line: READ, severity: 'medium', title: 'the defect', explanation: 'x'.repeat(1_500 - item.length - ' *Même cause :* `a.ts:3` (d).'.length) }, { path: 'a.ts', line: 3, severity: 'medium', title: 'd' }];
    brief.duplicateOf = { d: 'the defect' };
    await review(short, brief);
    assert.match(short.posted[0]?.body ?? '', /\*Même cause :\* `a\.ts:3` \(d\)\. x+ \*Correctif proposé :\* Fix it\./);
    // An item cut anyway still says there are others.
    assert.match((await texts(1_500, true))[0], /Même cause :\* 1 autre\(s\) endroit\(s\)\. x+…$/);

    // One too long to be named hides none that fits.
    const long = pushedAgain();
    const deep = `src/${'a'.repeat(600)}.ts`;
    long.files = [filler(deep, 2), ...long.files];
    long.others = { [deep]: { head: text(2), before: elsewhere(2) } };
    const relay = new FakeRelay();
    relay.findings = [{ line: READ, severity: 'medium', title: 'the defect' }, { path: deep, line: 5, severity: 'medium', title: 'far down' }, { line: READ_TOO, severity: 'medium', title: 'close by' }];
    relay.duplicateOf = { 'far down': 'the defect', 'close by': 'the defect' };
    await review(long, relay);
    assert.ok(long.posted[0]?.body.includes(`*Même cause :* \`${real.path}:${READ_TOO}\` (close by) ; 1 autre(s) endroit(s). Because the defect.`), long.posted[0]?.body ?? '');
  });

  it('leaves to the next version the files that changed with the defect of a thread it opens, when no room was left to name them there', async () => {
    const left = async (length: number, change: (gh: FakeRepo) => void = () => undefined) => {
      const gh = pushedAgain();
      gh.files = [...gh.files, filler('src/b.ts', 2)];
      gh.others = { 'src/b.ts': { head: text(2), before: null } };
      change(gh);
      const relay = new FakeRelay();
      relay.findings = [
        { line: CHANGED, severity: 'medium', title: 'the defect', explanation: 'x'.repeat(length) },
        { path: 'src/b.ts', line: 5, severity: 'medium', title: 'its duplicate' },
        { line: CHANGED + 1, severity: 'medium', title: 'and another' },
      ];
      relay.duplicateOf = { 'its duplicate': 'the defect', 'and another': 'the defect' };
      await review(gh, relay);
      assert.deepEqual(gh.posted[0]?.comments.map((c) => [c.path, c.line]), [[real.path, CHANGED]]);
      return leftOf(gh.posted[0]?.body ?? '')?.unsettled;
    };
    assert.deepEqual(await left(10), [], 'the thread names it');
    assert.deepEqual(await left(8_000), ['src/b.ts']);
    assert.deepEqual(await left(8_000, (gh) => (gh.others['src/b.ts']!.before = elsewhere(2))), [], 'not one that did not change there');
  });

  it('takes for a number made up the finding of another call a duplicate is said to repeat', async () => {
    const gh = pushedAgain();
    const relay = new FakeRelay();
    relay.findings = [
      { line: CHANGED, severity: 'high', title: 'reject this one' },
      { line: READ, severity: 'high', title: 'judged in another call' },
    ];
    relay.duplicateOf = { 'judged in another call': 1 };
    await review(gh, relay, { ...options, limits: { batch: 1 } });
    assert.match(JSON.stringify(gh.posted[0]), /judged in another call/);
    assert.match(gh.posted[0]?.body ?? '', /1 écartée\(s\) à la vérification, 1 non vérifiée\(s\), sur 2 candidate/);
  });

  it('opens its thread on a public repository whatever thread a stranger opened there, until someone who counts answers it', async () => {
    const by = (login: string, authorAssociation: string) => ({ authorAssociation, author: { __typename: 'User', login } });
    const theirs = (...answers: string[]) => {
      const t = thread(false, CHANGED, 'The lock is never released', ...answers);
      Object.assign(t.opening.nodes[0]!, by('passer', 'NONE'));
      Object.assign(t.latest.nodes[0]!, by('passer', 'NONE'));
      return t;
    };
    const relay = new FakeRelay();
    relay.findings = [
      { line: CHANGED, severity: 'medium', title: 'the lock again' },
      { line: READ, severity: 'high', title: 'passed over' },
    ];
    relay.raisedIn = { 'the lock again': 1 };
    const gh = pushedAgain();
    gh.isPrivate = false;
    gh.threads = [theirs()];
    await review(gh, relay);
    assert.deepEqual(gh.posted[0]?.comments.map((c) => c.line), [READ, CHANGED]);
    const answered = pushedAgain();
    answered.isPrivate = false;
    answered.threads = [theirs('Looking at it')];
    await review(answered, relay);
    assert.deepEqual(answered.posted[0]?.comments, []);
  });

  it('opens a thread on another place of an important defect when its own line is taken, and leaves to the next version one with none', async () => {
    const taken = pushedAgain();
    taken.before = null;
    const relay = new FakeRelay();
    relay.findings = [
      { line: READ, severity: 'high', title: 'first there' },
      { line: READ, severity: 'high', title: 'second there' },
      { line: READ_TOO, severity: 'high', title: 'its duplicate' },
    ];
    relay.duplicateOf = { 'its duplicate': 'second there' };
    await review(taken, relay);
    assert.deepEqual(taken.posted[0]?.comments.map((c) => [c.line, /\*\*(first|second) there/.exec(c.body)?.[1]]), [[READ, 'first'], [READ_TOO, 'second']]);
    assert.deepEqual(leftOf(taken.posted[0]?.body ?? '')?.unsettled, []);
    // On code already read too, for an important defect no thread raised.
    const read = pushedAgain();
    await review(read, relay);
    assert.deepEqual(read.posted[0]?.comments.map((c) => c.line), [READ, READ_TOO]);
    // The place that changed first.
    const changed = pushedAgain();
    await review(changed, Object.assign(new FakeRelay(), { findings: [{ line: READ, severity: 'high', title: 'the function' }, { line: CHANGED, severity: 'high', title: 'its caller' }], duplicateOf: { 'its caller': 'the function' } }));
    assert.deepEqual(changed.posted[0]?.comments.map((c) => c.line), [CHANGED]);
    // Nowhere to go: its file counts as new for the next version, which can then open its thread.
    relay.findings = relay.findings.slice(0, 2);
    const crowded = pushedAgain();
    await review(crowded, relay);
    assert.deepEqual(crowded.posted[0]?.comments.map((c) => c.line), [READ]);
    assert.match(crowded.posted[0]?.body ?? '', /#### Hors fil[^\n]*\n.*second there/);
    assert.deepEqual(leftOf(crowded.posted[0]?.body ?? '')?.unsettled, [real.path]);
    // Nor has one the diff holds no line for; a minor one never opens a thread, and leaves nothing.
    relay.findings = [relay.findings[0]!, { line: READ, severity: 'low', title: 'a minor one' }, { line: 9_999, severity: 'high', title: 'off the diff' }];
    const minor = pushedAgain();
    minor.before = null;
    await review(minor, relay);
    assert.match(minor.posted[0]?.body ?? '', /off the diff[\s\S]*a minor one|a minor one[\s\S]*off the diff/);
    assert.deepEqual(leftOf(minor.posted[0]?.body ?? '')?.unsettled, [real.path]);
    relay.findings.pop();
    const only = pushedAgain();
    only.before = null;
    await review(only, relay);
    assert.deepEqual(leftOf(only.posted[0]?.body ?? '')?.unsettled, []);
  });

  it('opens none for a defect a thread already raises, under another of its places too', async () => {
    const gh = pushedAgain();
    gh.threads = [thread(false, READ, 'The lock is never released')];
    const relay = new FakeRelay();
    relay.findings = [
      { line: READ, severity: 'medium', title: 'the lock again' },
      { line: CHANGED, severity: 'high', title: 'its other caller' },
    ];
    relay.raisedIn = { 'the lock again': 1 };
    relay.sameDefect = [['the lock again', 'its other caller']];
    await review(gh, relay);
    assert.deepEqual(gh.posted[0]?.comments, []);
    const [, other = ''] = /Déjà signalées dans un fil encore ouvert\n[\s\S]*(\*\*its other caller\*\*.*)/.exec(gh.posted[0]?.body ?? '') ?? [];
    assert.ok(other.includes(linkTo(gh)));
    assert.deepEqual(leftOf(gh.posted[0]?.body ?? '')?.unsettled, [], 'the thread sits on that file');
    // The open thread raises it whatever the severity the verifier gives it this time.
    const minor = pushedAgain();
    minor.threads = gh.threads;
    relay.findings = relay.findings.map((f) => (f.title === 'the lock again' ? { ...f, severity: 'low' } : f));
    await review(minor, relay);
    assert.deepEqual(minor.posted[0]?.comments, []);

    // Its other place changed, in a file the open thread does not name: the next version takes that file as new, or
    // closing the thread would silence it.
    const text = (n: number) => Array.from({ length: 25 }, (_, k) => `export const marker${n}_${k} = ${k};`).join('\n');
    const elsewhere = async (raising: string, changed: boolean, severity: Proposed['severity'] = 'medium') => {
      const away = pushedAgain();
      away.files = [...away.files, filler('src/b.ts', 2)];
      away.others = { 'src/b.ts': { head: text(2), before: changed ? text(2).replace('marker2_4 = 4', 'marker2_4 = 7') : text(2) } };
      away.threads = [thread(false, READ, raising)];
      const both = Object.assign(new FakeRelay(), { raisedIn: { 'the lock again': 1, ...(severity === 'low' ? { 'its other caller': 1 } : {}) }, sameDefect: [['the lock again', 'its other caller']] });
      both.findings = [
        { line: READ, severity: 'medium', title: 'the lock again' },
        { path: 'src/b.ts', line: 5, severity, title: 'its other caller' },
      ];
      await review(away, both);
      assert.deepEqual(away.posted[0]?.comments, []);
      return leftOf(away.posted[0]?.body ?? '')?.unsettled;
    };
    assert.deepEqual(await elsewhere('The lock is never released', true), ['src/b.ts']);
    assert.deepEqual(await elsewhere('The lock is never released\n\n**Même cause** : `src/b.ts:5` (its other caller)', true), []);
    assert.deepEqual(await elsewhere('The lock is never released, nor in `src/b.ts`', true), []);
    assert.deepEqual(await elsewhere('The lock is never released', false), [], 'code already read');
    assert.deepEqual(await elsewhere('The lock is never released', true, 'low'), [], 'a minor one opens no thread later either');

    // Raised as important in a thread now closed: on code already read, its other place is nothing the review before missed.
    const closed = pushedAgain();
    closed.threads = [thread(true, READ, 'The lock is never released', 'Fixed')];
    relay.findings = [
      { line: READ, severity: 'high', title: 'the lock again' },
      { line: READ_TOO, severity: 'high', title: 'its other caller' },
    ];
    await review(closed, relay);
    assert.deepEqual(closed.posted[0]?.comments, []);
    assert.match(closed.posted[0]?.body ?? '', /Sur du code déjà relu[\s\S]*its other caller/);
  });

  it('opens a thread on code already read for a finding nobody verified only where no thread sits on its file', async () => {
    const relay = new FakeRelay();
    relay.findings = [{ line: READ, severity: 'high', title: 'passed over' }];
    const alone = pushedAgain();
    await review(alone, relay);
    assert.deepEqual(alone.posted[0]?.comments.map((c) => c.line), [READ]);
    assert.deepEqual(leftOf(alone.posted[0]?.body ?? '')?.unsettled, [], 'its thread carries it to the next version');
    const discussed = pushedAgain();
    discussed.threads = [thread(true, READ_TOO, 'Something', 'Intended')];
    await review(discussed, relay);
    assert.deepEqual(discussed.posted[0]?.comments, []);
    assert.match(discussed.posted[0]?.body ?? '', /#### Non vérifiées[^\n]*\n.*passed over/);
    assert.deepEqual(leftOf(discussed.posted[0]?.body ?? '')?.unsettled, [real.path], 'the next version takes its file as new');
  });

  it('stays under the size GitHub takes, whatever the number of lists that are full', async () => {
    const gh = pushedAgain();
    gh.threads = [thread(false, CONTEXT[0]!, 'The lock is never released')];
    const relay = new FakeRelay();
    const many = (line: number, severity: Proposed['severity'], title: string) => Array.from({ length: 30 }, (_, i) => ({ line, severity, title: `${title} ${i}`, explanation: `${i} `.repeat(400) }));
    relay.findings = [
      ...many(CHANGED, 'low', 'minor'),
      ...many(READ, 'medium', 'on code already read'),
      ...many(READ_TOO, 'medium', 'passed over'),
      ...many(CONTEXT[0]!, 'medium', 'raised'),
      ...ADDED.map((line, i) => ({ line, severity: 'high' as const, title: `important ${i}`, explanation: `${i} `.repeat(400) })),
    ];
    relay.raisedIn = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`raised ${i}`, 1]));
    await review(gh, relay, { ...options, limits: { threads: 1 } });
    const body = gh.posted[0]?.body ?? '';
    for (const heading of ['Hors fil', 'Au-delà du plafond', 'Déjà signalées', 'Sur du code déjà relu', 'Non vérifiées']) assert.match(body, new RegExp(`^#### ${heading}[^\\n]*\\n- `, 'm'));
    assert.ok(body.length < 65_536, `${body.length} characters`);
  });

  it('leaves what it could not settle to the version after, in a line of its body', async () => {
    const gh = new FakeRepo();
    const locks = Array.from({ length: 13 }, (_, i) => ({ filename: `p${i}/pnpm-lock.yaml`, status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' }));
    // GitHub gives no patch of a file whose diff is too large.
    gh.files = [...locks, { filename: 'src/huge.ts', status: 'modified' } as unknown as (typeof gh.files)[number], ...gh.files];
    const relay = new FakeRelay();
    relay.findings = [
      { line: READ, severity: 'high', title: 'the first' },
      { line: READ_TOO, severity: 'medium', title: 'past the cap' },
    ];
    await review(gh, relay, { ...options, limits: { threads: 1 } });
    const next = pushedAgain();
    next.existing[0]!.body = gh.posted[0]!.body.replaceAll(HEAD, PREVIOUS);
    assert.deepEqual(leftOf(next.existing[0]!.body!), { unread: ['src/huge.ts'], unsettled: [real.path] });
    relay.findings = [{ line: READ_TOO, severity: 'medium', title: 'past the cap' }];
    await review(next, relay);
    assert.deepEqual(next.posted[0]?.comments.map((c) => c.line), [READ_TOO]);

    // Every file the finding past the cap speaks for, not only the one it sits on.
    const grouped = pushedAgain();
    grouped.before = null;
    grouped.files = [...grouped.files, filler('src/b.ts', 2)];
    relay.findings = [
      { line: READ, severity: 'high', title: 'the first' },
      { line: READ_TOO, severity: 'medium', title: 'past the cap' },
      { path: 'src/b.ts', line: 5, severity: 'medium', title: 'its other place' },
    ];
    relay.sameDefect = [['past the cap', 'its other place']];
    await review(grouped, relay, { ...options, limits: { threads: 1 } });
    assert.deepEqual(new Set(leftOf(grouped.posted[0]!.body)?.unsettled), new Set([real.path, 'src/b.ts']));
  });

  it('opens the thread of a disagreement when either of its two sides changed', async () => {
    const gh = pushedAgain();
    gh.files = [filler('src/a.ts', 1), filler('src/b.ts', 2), filler('src/c.ts', 3)];
    // The three changed, or none would be read again; the first two away from the places cited.
    gh.others = { 'src/a.ts': { head: text(1), before: elsewhere(1) }, 'src/b.ts': { head: text(2), before: elsewhere(2) }, 'src/c.ts': { head: text(3), before: text(3).replace('marker3_2 = 2', 'marker3_2 = 7') } };
    const relay = new FakeRelay();
    relay.facts = (req) => ['src/a.ts', 'src/b.ts', 'src/c.ts'].flatMap((path, i) => (showed(req, i + 1) ? [{ key: 'TIMEOUT_MS', path, line: 3, fact: `noted by part ${i + 1}` }] : []));
    const side = { severity: 'medium' as const, path: 'src/a.ts' };
    relay.compared = [
      { ...side, line: 3, other_path: 'src/c.ts', other_line: 3, title: 'the other side changed' },
      { ...side, line: 9, other_path: 'src/b.ts', other_line: 3, title: 'neither side changed' },
    ];
    await review(gh, relay, { ...options, limits: { concurrency: 1, ...SMALL } });
    assert.deepEqual(gh.posted[0]?.comments.map((c) => [c.path, c.line]), [['src/c.ts', 3]], 'on the side that changed');
    assert.match(gh.posted[0]?.comments[0]?.body ?? '', /\*\*Autre côté\*\* : `src\/a\.ts:3`/, 'naming the other');
    assert.doesNotMatch(gh.posted[0]?.comments[0]?.body ?? '', /Même cause/);
    assert.match(gh.posted[0]?.body ?? '', /Sur du code déjà relu[\s\S]*neither side changed/);
    // Another finding of the same defect sits on the side the thread only cites: it is named, with what nobody judged of it.
    const cited = pushedAgain();
    Object.assign(cited, { files: gh.files, others: gh.others });
    relay.findings = [{ path: 'src/a.ts', line: 3, severity: 'high', title: 'passed over there' }];
    relay.sameDefect = [['the other side changed', 'passed over there']];
    await review(cited, relay, { ...options, limits: { concurrency: 1, ...SMALL } });
    assert.match(cited.posted[0]?.comments[0]?.body ?? '', /^\*\*the other side changed\*\*[\s\S]*`src\/a\.ts:3`\n[\s\S]*Même cause\*\* : `src\/a\.ts:3` \(passed over there, non vérifiée\)\n/);
    // Under the very title of the thread too: a side cited does not say that nobody judged what was found there.
    const titled = pushedAgain();
    Object.assign(titled, { files: gh.files, others: { ...gh.others, 'src/a.ts': { head: text(1), before: null }, 'src/c.ts': { head: text(3), before: elsewhere(3) } } });
    relay.findings = [{ path: 'src/c.ts', line: 3, severity: 'high', title: 'the other side changed', explanation: 'passed over' }];
    relay.sameDefect = [['the other side changed']];
    await review(titled, relay, { ...options, limits: { concurrency: 1, ...SMALL } });
    const same = titled.posted[0]?.comments.find((c) => c.body.startsWith('**the other side changed**'));
    assert.equal(same?.path, 'src/a.ts');
    assert.match(same?.body ?? '', /\*\*Autre côté\*\* : `src\/c\.ts:3`\n[\s\S]*Même cause\*\* : `src\/c\.ts:3` \(the other side changed, non vérifiée\)\n/);
    // Whatever else was found there, and whichever of the two comes first.
    for (const severity of ['high', 'medium'] as const) {
      const two = pushedAgain();
      Object.assign(two, { files: gh.files, others: titled.others });
      const both = Object.assign(new FakeRelay(), { facts: relay.facts, compared: relay.compared, sameDefect: [['the other side changed', 'seen there']] });
      both.findings = [...relay.findings, { path: 'src/c.ts', line: 3, severity, title: 'seen there' }];
      await review(two, both, { ...options, limits: { concurrency: 1, ...SMALL } });
      const cites = two.posted[0]?.comments.find((c) => c.body.startsWith('**the other side changed**'))?.body.split('**Même cause** : ')[1] ?? '';
      assert.ok(cites.includes('`src/c.ts:3` (seen there)') && cites.includes('`src/c.ts:3` (the other side changed, non vérifiée)'), `${severity}: ${cites}`);
    }
    // Not at the place the verifier judged, when the thread sits on the other side.
    const judged = pushedAgain();
    Object.assign(judged, { files: gh.files, others: gh.others });
    relay.findings = [{ path: 'src/a.ts', line: 3, severity: 'high', title: 'the other side changed', explanation: 'passed over' }];
    await review(judged, relay, { ...options, limits: { concurrency: 1, ...SMALL } });
    assert.deepEqual(judged.posted[0]?.comments.map((c) => [c.path, c.body.includes('`src/a.ts:3`'), c.body.includes('non vérifiée')]), [['src/c.ts', true, false]]);
    // Opened there by a finding nobody judged, the thread speaks for the disagreement, whose other side is the finding's own.
    const spoken = pushedAgain();
    Object.assign(spoken, { files: gh.files, others: gh.others });
    relay.findings = [{ path: 'src/c.ts', line: 3, severity: 'high', title: 'passed over there' }];
    relay.sameDefect = [['the other side changed', 'passed over there']];
    await review(spoken, relay, { ...options, limits: { concurrency: 1, ...SMALL } });
    assert.deepEqual(spoken.posted[0]?.comments.map((c) => [c.path, c.line]), [['src/c.ts', 3]]);
    assert.match(spoken.posted[0]?.comments[0]?.body ?? '', /^\*\*the other side changed\*\*/);
    assert.doesNotMatch(spoken.posted[0]?.comments[0]?.body ?? '', /Autre côté/, 'a thread does not send to its own line');
    assert.ok(spoken.posted[0]?.comments[0]?.body.includes('`src/a.ts:3` (vérifiée ici)'));
    Object.assign(relay, { findings: [], sameDefect: [] });
    const past = new FakeRepo();
    Object.assign(past, { files: gh.files, others: gh.others });
    await review(past, relay, { ...options, limits: { concurrency: 1, threads: 1, ...SMALL } });
    const posted = past.posted[0]?.comments[0]?.body ?? '';
    assert.equal(past.posted[0]?.comments.length, 1);
    const sides = posted.includes('neither side changed') ? ['src/a.ts', 'src/c.ts'] : ['src/a.ts', 'src/b.ts'];
    assert.deepEqual(leftOf(past.posted[0]?.body ?? '')?.unsettled?.toSorted(), sides, 'past the cap, both sides are left to the next version');
    // At a first review, the side its thread had no room to cite.
    const long = new FakeRepo();
    Object.assign(long, { files: gh.files, others: gh.others });
    relay.compared = [{ ...side, line: 3, other_path: 'src/c.ts', other_line: 3, title: 'too long to cite its other side', explanation: 'x'.repeat(8_000) }];
    await review(long, relay, { ...options, limits: { concurrency: 1, ...SMALL } });
    assert.deepEqual(long.posted[0]?.comments.map((c) => [c.path, c.body.includes('src/c.ts')]), [['src/a.ts', false]]);
    assert.deepEqual(leftOf(long.posted[0]?.body ?? '')?.unsettled, ['src/c.ts']);
  });

  it('counts every line as changed when GitHub no longer serves the version before', async () => {
    const gh = pushedAgain();
    gh.before = null;
    const relay = new FakeRelay();
    relay.findings = [{ line: READ, severity: 'medium', title: 'medium on code nobody can compare' }];
    const logs: string[] = [];
    await review(gh, relay, { ...options, log: (line) => logs.push(line) });
    assert.match(logs.join('\n'), /0 fichier\(s\) changé\(s\) depuis et 1 pris comme nouveau\(x\) sur 1,/);
    assert.deepEqual(gh.posted[0]?.comments.map((c) => c.line), [READ]);
  });

  it('still tells the changed lines apart when GitHub does not give the threads', async () => {
    const gh = pushedAgain();
    gh.threads = null;
    const relay = new FakeRelay();
    relay.findings = [
      { line: READ, severity: 'medium', title: 'on code already read' },
      { line: CHANGED, severity: 'medium', title: 'on the changed line' },
    ];
    await review(gh, relay);
    assert.deepEqual(gh.posted[0]?.comments.map((c) => c.line), [CHANGED]);
    assert.match(gh.posted[0]?.body ?? '', /Sur du code déjà relu[\s\S]*on code already read/);
  });

  it('leaves a first review as it was: every finding its thread, no call to group them', async () => {
    const gh = pushedAgain();
    // The same head was reviewed, and Copilot answered on an earlier one that it could not review it.
    gh.existing = [
      { id: 1, user: { login: 'Copilot', type: 'Bot' }, state: 'COMMENTED', commit_id: PREVIOUS, body: 'Copilot was unable to review this pull request because the user has reached their quota limit.' },
      { id: 2, user: { login: 'lovable-reviewer[bot]', type: 'Bot' }, state: 'COMMENTED', commit_id: HEAD, body: `${ASKED_MARK} head=${HEAD} -->` },
      // Someone let in to read a private repository, who cannot write to it, posts a review in our name.
      { id: 3, user: { login: 'reader', type: 'User' }, author_association: 'NONE', state: 'COMMENTED', commit_id: PREVIOUS, body: `${LOVABLE_MARK} head=${PREVIOUS} -->\n${leftLine({ unread: [], unsettled: [] })}` },
    ];
    const relay = new FakeRelay();
    relay.findings = [
      { line: READ, severity: 'medium', title: 'one' },
      { line: READ_TOO, severity: 'medium', title: 'two' },
    ];
    relay.sameDefect = [['one', 'two']];
    await review(gh, relay);
    assert.deepEqual(gh.posted[0]?.comments.map((c) => c.line), [READ, READ_TOO]);
    assert.ok(relay.calls.every((c) => !c.user.includes('An earlier version') && c.schema !== GROUPS_SCHEMA && c.schema !== VERDICTS_LATER_SCHEMA));
  });
});
