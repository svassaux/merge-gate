import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { parseQuota, parseSnapshot, SNAPSHOT_QUERY, type RawPullRequest } from '../src/snapshot.ts';
import { ciVerdict, reviewState } from '../src/verdict.ts';
import { CODEX, CODEX_SAYS, cfg, OLD } from './helpers.ts';

/** Real answers to the gate's query, recorded with scripts/record-fixture.ts. */
const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8')) as RawPullRequest;

describe('reading a real pull request', () => {
  // garmlink #76, merged 2026-10-02: thirteen Copilot reviews, twenty threads, all resolved.
  const s = parseSnapshot(fixture('garmlink-76'));

  it('finds every Copilot review, oldest first, with the threads each opened', () => {
    assert.equal(s.copilotReviews.length, 13);
    assert.deepEqual(s.copilotReviews.at(0), {
      commit: s.copilotReviews[0]?.commit,
      submittedAt: s.copilotReviews[0]?.submittedAt,
      comments: 4,
    });
    assert.equal(s.copilotReviews.at(-1)?.commit, s.head);
    assert.equal(s.copilotReviews.at(-1)?.comments, 0);
    const times = s.copilotReviews.map((r) => r.submittedAt);
    assert.deepEqual(times, [...times].sort());
  });

  it('knows the last request to Copilot and that nothing is queued', () => {
    assert.equal(s.copilotRequestedAt, '2026-10-01T20:53:39Z');
    assert.equal(s.copilotQueued, false);
  });

  it('counts the threads and finds none open', () => {
    assert.equal(s.unresolvedThreads, 0);
  });

  it("reads the checks of the head with their workflow, and the deployments' statuses", () => {
    const verify = s.checks.filter((c) => c.name === 'verify');
    assert.deepEqual(
      verify.map((c) => [c.workflow, c.state]),
      [['CI', 'success']],
    );
    assert.equal(s.checks.filter((c) => c.workflow === 'merge-gate').length, 3);
    assert.ok(s.checks.some((c) => c.workflow === '' && c.name === 'garmlink - api' && c.state === 'success'));
    assert.equal(s.checks.find((c) => c.name === 'web')?.state, 'success', 'a skipped job counts as passed');
  });

  it("finds the CI green once the old gate's cancelled run and per-PR status are left out", () => {
    assert.ok(s.checks.some((c) => c.workflow === 'merge-gate' && c.state === 'cancelled'));
    assert.equal(ciVerdict(s.checks, cfg).state, 'green');
  });

  it('sees the pull request as merged, not open', () => {
    assert.equal(s.open, false);
    assert.equal(s.labeled, false);
    assert.equal(s.gateStatus, null);
  });

  // garmlink #77, open: one review on its head that opened a thread, answered and resolved since.
  const open = parseSnapshot(fixture('garmlink-77'));

  it('owes no review to an open pull request whose threads on this head were answered', () => {
    assert.equal(open.open, true);
    assert.equal(open.copilotReviews.length, 1);
    assert.equal(open.copilotReviews[0]?.comments, 1);
    assert.equal(reviewState(open, cfg, new Date('2026-10-02T12:00:00Z')).kind, 'done');
    assert.equal(ciVerdict(open.checks, cfg).state, 'green');
  });
});

describe('the gate’s own marks', () => {
  const base = fixture('garmlink-77');
  const head = base.headRefOid;

  it('reads its status on the head', () => {
    const raw = structuredClone(base);
    raw.commits.nodes[0]!.commit.statusCheckRollup!.contexts.nodes.push({
      __typename: 'StatusContext',
      context: 'merge-gate',
      state: 'PENDING',
      description: 'Copilot relit',
      createdAt: '2026-10-02T10:00:00Z',
    });
    assert.deepEqual(parseSnapshot(raw).gateStatus, { state: 'pending', description: 'Copilot relit', at: '2026-10-02T10:00:00Z' });
  });

  it('reads its note, and only a note it wrote', () => {
    const raw = structuredClone(base);
    const gate = { __typename: 'User', login: 'svassaux' };
    raw.comments.nodes.push(
      { id: 'IC_b', author: gate, body: `<!-- merge-gate:unreviewed head=${head} reason=timeout -->\n**Pas de revue**` },
      { id: 'IC_a', author: gate, body: `Quoting <!-- merge-gate:unreviewed head=${head} reason=quota --> is not a note` },
    );
    assert.deepEqual(parseSnapshot(raw, 'svassaux').note, { id: 'IC_b', head, reason: 'timeout', codex: null, later: false });
    // Anyone may comment on a public pull request: the same note from someone else is no note.
    const forged = structuredClone(base);
    forged.comments.nodes.push({ id: 'IC_c', author: { __typename: 'User', login: 'someone' }, body: `<!-- merge-gate:unreviewed head=${head} reason=quota later=1 -->` });
    assert.equal(parseSnapshot(forged, 'svassaux').note, null);
  });

  it('reads the confirmation of a local review only from a first line that is the mark alone, on this head', () => {
    const read = (body: string) => {
      const pr = structuredClone(base);
      pr.comments.nodes.push({ id: 'IC_local', url: 'u', author: { __typename: 'User', login: 'svassaux' }, body: body.replace('HEAD', pr.headRefOid) });
      return parseSnapshot(pr, 'svassaux').localReview;
    };
    assert.deepEqual(read('<!-- merge-gate:local-review head=HEAD -->\r\nread'), { url: 'u' });
    for (const body of ['<!-- merge-gate:local-review head=HEAD --> not yet', '> <!-- merge-gate:local-review head=HEAD -->', '<!-- merge-gate:local-review head=HEAD']) assert.equal(read(body), null, body);
  });

  it('reads the Lovable review it posted, and only one it posted — never Copilot’s, nor a stranger’s', () => {
    // The pull request's real COMMENTED reviews, read live on 2026-11-19: Copilot's overview and a reply.
    const copilot = JSON.parse(readFileSync(new URL('./fixtures/garmlink-77-gate-reviews.json', import.meta.url), 'utf8')) as RawPullRequest['gateReviews'];
    const raw = structuredClone(base);
    raw.gateReviews = copilot;
    assert.equal(parseSnapshot(raw, 'svassaux').lovableReview, null);
    const mark = `<!-- merge-gate:lovable-review head=${head} -->\n### Relecture Lovable`;
    raw.gateReviews = {
      nodes: [
        ...(copilot?.nodes ?? []),
        { author: { login: 'svassaux' }, body: `Quoting <!-- merge-gate:lovable-review head=${head} --> is not a review`, submittedAt: '2026-11-19T10:00:00Z', commit: { oid: head } },
        // On a public repository anyone may post a review that starts with the mark.
        { author: { login: 'mallory' }, body: mark, submittedAt: '2026-11-19T10:30:00Z', commit: { oid: head } },
        { author: { login: 'svassaux' }, body: mark, submittedAt: '2026-11-19T11:00:00Z', commit: { oid: head } },
      ],
    };
    assert.deepEqual(parseSnapshot(raw, 'svassaux').lovableReview, { commit: head, submittedAt: '2026-11-19T11:00:00Z' });
    assert.equal(parseSnapshot(raw).lovableReview, null, 'the token’s owner unknown: no review counts');
  });

  it('reads the relay’s review of this head when it reviewed several versions, else its newest', () => {
    const raw = structuredClone(base);
    const at = (commit: string, when: string) => ({
      author: { login: 'svassaux' },
      body: `<!-- merge-gate:lovable-review head=${commit} -->\n### Relecture Lovable`,
      submittedAt: when,
      commit: { oid: commit },
    });
    const older = 'b'.repeat(40);
    const newer = 'c'.repeat(40);
    // GitHub lists them oldest first: the head's review is not the first nor the last here.
    raw.gateReviews = { nodes: [at(older, '2026-12-21T10:00:00Z'), at(head, '2026-12-21T11:00:00Z'), at(newer, '2026-12-21T12:00:00Z')] };
    assert.deepEqual(parseSnapshot(raw, 'svassaux').lovableReview, { commit: head, submittedAt: '2026-12-21T11:00:00Z' });
    // None of this head: the newest of the earlier versions, whatever the order they come in.
    raw.gateReviews = { nodes: [at(older, '2026-12-21T10:00:00Z'), at(newer, '2026-12-21T12:00:00Z')] };
    assert.deepEqual(parseSnapshot(raw, 'svassaux').lovableReview, { commit: newer, submittedAt: '2026-12-21T12:00:00Z' });
    raw.gateReviews = { nodes: [at(newer, '2026-12-21T12:00:00Z'), at(older, '2026-12-21T10:00:00Z')] };
    assert.deepEqual(parseSnapshot(raw, 'svassaux').lovableReview, { commit: newer, submittedAt: '2026-12-21T12:00:00Z' });
  });

  it('finds the Lovable review among the last reviews when a hundred came before it', () => {
    const raw = structuredClone(base);
    const reply = (i: number) => ({ author: { login: 'svassaux' }, body: `Fixed (${i}).`, submittedAt: '2026-11-19T09:00:00Z', commit: { oid: head } });
    raw.gateReviews = { nodes: Array.from({ length: 100 }, (_, i) => reply(i)) };
    const mark = `<!-- merge-gate:lovable-review head=${head} -->\n### Relecture Lovable`;
    raw.lateGateReviews = { nodes: [{ author: { login: 'svassaux' }, body: mark, submittedAt: '2026-11-19T11:00:00Z', commit: { oid: head } }, reply(100)] };
    assert.deepEqual(parseSnapshot(raw, 'svassaux').lovableReview, { commit: head, submittedAt: '2026-11-19T11:00:00Z' });
  });

  it('reads a note written in Lovable’s days as one Codex has no part in, and its own since', () => {
    const raw = fixture('garmlink-77');
    const head = raw.headRefOid;
    const read = (fields: string) => {
      raw.comments.nodes = [{ id: 'IC_n', author: { __typename: 'User', login: 'svassaux' }, body: `<!-- merge-gate:unreviewed head=${head} reason=quota${fields} -->` }];
      return parseSnapshot(raw, 'svassaux').note;
    };
    assert.deepEqual(read(' lovable=credits later=1'), { id: 'IC_n', head, reason: 'quota', codex: null, later: true });
    assert.deepEqual(read(' codex=limit'), { id: 'IC_n', head, reason: 'quota', codex: 'limit', later: false });
  });

  it('knows when its label was put on', () => {
    const raw = structuredClone(base);
    raw.labels.nodes.push({ name: 'merge-gate' });
    raw.timelineItems.nodes.push(
      { __typename: 'LabeledEvent', createdAt: '2026-10-02T10:00:00Z', label: { name: 'merge-gate' } },
      { __typename: 'LabeledEvent', createdAt: '2026-10-02T11:00:00Z', label: { name: 'bug' } },
    );
    const s = parseSnapshot(raw);
    assert.equal(s.labeled, true);
    assert.equal(s.labeledAt, '2026-10-02T10:00:00Z');
  });

  it('sees Copilot in the queue, and only Copilot', () => {
    const raw = structuredClone(base);
    raw.reviewRequests.nodes.push({ requestedReviewer: { __typename: 'User', login: 'someone' } });
    assert.equal(parseSnapshot(raw).copilotQueued, false);
    raw.reviewRequests.nodes.push(
      { requestedReviewer: { __typename: 'Bot', login: 'copilot-pull-request-reviewer' } },
    );
    assert.equal(parseSnapshot(raw).copilotQueued, true);
  });

  it('reads a check still running, and a queued one as the newest', () => {
    const raw = structuredClone(base);
    const nodes = raw.commits.nodes[0]!.commit.statusCheckRollup!.contexts.nodes;
    nodes.push({
      __typename: 'CheckRun',
      name: 'verify',
      status: 'QUEUED',
      conclusion: null,
      startedAt: null,
      completedAt: null,
      checkSuite: { conclusion: null, workflowRun: { databaseId: null, workflow: { name: 'CI' } } },
    });
    const s = parseSnapshot(raw);
    assert.equal(ciVerdict(s.checks, cfg).state, 'pending');
  });

  it('reads a cancelled job as cancelled, so a later batch of the same workflow can replace it', () => {
    const raw = structuredClone(base);
    raw.commits.nodes[0]!.commit.statusCheckRollup!.contexts.nodes.push({
      __typename: 'CheckRun',
      name: 'verify',
      status: 'COMPLETED',
      conclusion: 'CANCELLED',
      startedAt: '2026-10-02T11:30:00Z',
      completedAt: '2026-10-02T11:30:05Z',
      checkSuite: { conclusion: null, workflowRun: { databaseId: null, workflow: { name: 'CI' } } },
    });
    const s = parseSnapshot(raw);
    assert.ok(s.checks.some((c) => c.name === 'verify' && c.state === 'cancelled'));
    assert.equal(ciVerdict(s.checks, cfg).state, 'green', 'the completed run of verify in the fixture speaks');
  });

  it('ignores a deployment cancelled because a second one replaced it, and fails one that errored', () => {
    const raw = structuredClone(base);
    const nodes = raw.commits.nodes[0]!.commit.statusCheckRollup!.contexts.nodes;
    nodes.push({ __typename: 'StatusContext', context: 'garmlink - web', state: 'FAILURE', description: 'Deployment cancelled', createdAt: '2026-10-02T11:00:00Z' });
    assert.equal(ciVerdict(parseSnapshot(raw).checks, cfg).state, 'green');
    nodes.push({ __typename: 'StatusContext', context: 'garmlink - api', state: 'ERROR', description: 'Build failed', createdAt: '2026-10-02T11:01:00Z' });
    assert.equal(ciVerdict(parseSnapshot(raw).checks, cfg).state, 'red');
  });
});

describe('what Codex answered', () => {
  const raw = fixture('garmlink-77');
  const head = raw.headRefOid;
  const at = (min: number) => `2026-12-25T12:${String(min).padStart(2, '0')}:00Z`;
  const ask = (min = 10, commit = head, over = {}) => ({ id: 'IC_ask', author: { __typename: 'User', login: 'svassaux' }, body: `@codex review\n\n<!-- merge-gate:codex-asked head=${commit} reason=overage -->`, createdAt: at(min), ...over });
  const says = (body: string, min = 12, over = {}) => ({ id: 'IC_codex', author: CODEX, body, createdAt: at(min), ...over });
  const read = (comments: ReturnType<typeof says>[], reviews: NonNullable<RawPullRequest['gateReviews']>['nodes'] = []) =>
    parseSnapshot({ ...raw, comments: { ...raw.comments, nodes: comments }, gateReviews: { nodes: reviews } }, 'svassaux');
  const review = (commit: string, over = {}) => ({ author: CODEX, body: CODEX_SAYS.findings(commit), submittedAt: at(12), commit: { oid: commit }, ...over });

  it('a review with remarks, or a comment saying it found none: the review of the head it names', () => {
    assert.deepEqual(read([ask()], [review(head)]).codexReview, { commit: head, submittedAt: at(12) });
    assert.deepEqual(read([ask(), says(CODEX_SAYS.nothing(head))]).codexReview, { commit: head, submittedAt: at(12) });
  });

  it('of an earlier version: that version’s, and this head’s wins over a newer one', () => {
    assert.equal(read([ask(), says(CODEX_SAYS.nothing(OLD))]).codexReview?.commit, OLD.slice(0, 10));
    assert.equal(read([ask(), says(CODEX_SAYS.nothing(OLD), 14)], [review(head)]).codexReview?.commit, head);
  });

  it('no review in its summary, nor in an answer it writes in a thread', () => {
    assert.equal(read([ask(), says(CODEX_SAYS.completed(head))], [review(head, { body: 'Good catch, fixed.' })]).codexReview, null);
  });

  it('no review in a stranger’s words, a user of the same name’s, or its own once edited by another', () => {
    for (const over of [{ author: { __typename: 'User', login: 'mallory' } }, { author: { ...CODEX, __typename: 'User' } }, { editor: { login: 'mallory' } }]) {
      const s = read([ask(), says(CODEX_SAYS.nothing(head), 12, over), says(CODEX_SAYS.limit, 12, over)], [review(head, over)]);
      assert.equal(s.codexReview, null, JSON.stringify(over));
      assert.equal(s.codexRequest?.failure, null, JSON.stringify(over));
    }
  });

  it('a refusal, whichever its words, when it follows the request', () => {
    for (const [body, failure] of [
      [CODEX_SAYS.limit, 'limit'],
      [CODEX_SAYS.adminLimit, 'limit'],
      [CODEX_SAYS.noEnvironment, 'refused'],
      [CODEX_SAYS.noAccount, 'refused'],
      [CODEX_SAYS.error, 'error'],
      [CODEX_SAYS.failed(head), 'error'],
      [CODEX_SAYS.failed(OLD), null],
      [CODEX_SAYS.running(head), null],
      [CODEX_SAYS.securityLimit, null],
    ] as const) {
      assert.deepEqual(read([ask(), says(body)]).codexRequest, { reason: 'overage', askedAt: at(10), failure }, body.slice(0, 80));
      assert.equal(read([says(body, 8), ask()]).codexRequest?.failure, null, 'one written before the request answers another');
    }
    assert.equal(read([ask(), says(CODEX_SAYS.limit), says(CODEX_SAYS.failed(head), 13)]).codexRequest?.failure, 'limit', 'the words outrank the bare state');
    assert.equal(read([says(CODEX_SAYS.failed(head), 8, { updatedAt: at(13) }), ask()]).codexRequest?.failure, 'error', 'a summary counts from its last edit');
  });

  it('not a refusal that may answer somebody else, nor one its summary contradicts', () => {
    const mallory = (min: number) => says('@codex review', min, { author: { __typename: 'User', login: 'mallory' } });
    for (const body of [CODEX_SAYS.noAccount, CODEX_SAYS.limit, CODEX_SAYS.error]) {
      assert.equal(read([ask(), mallory(11), says(body, 12)]).codexRequest?.failure, null, 'called after the gate');
      assert.equal(read([mallory(9), ask(), says(body, 12)]).codexRequest?.failure, null, 'called just before it');
      assert.notEqual(read([ask(), says(body, 12), mallory(13)]).codexRequest?.failure, null, 'called once Codex had answered');
      for (const state of [CODEX_SAYS.running(head), CODEX_SAYS.completed(head)]) {
        assert.equal(read([ask(), says(state, 11), says(body, 12)]).codexRequest?.failure, null, 'at work on this head since');
      }
    }
    assert.equal(read([says(CODEX_SAYS.limit, 8, { updatedAt: at(13) }), ask()]).codexRequest?.failure, null, 'an old one touched since');
    assert.equal(read([ask(), says('The fix covers usage limits for code reviews.')]).codexRequest?.failure, null, 'its own prose on limits');
  });

  it('no whole review of a head it left remarks on before failing', () => {
    const failed = says(CODEX_SAYS.failed(head), 11, { updatedAt: at(13) });
    assert.equal(read([ask(), failed], [review(head)]).codexReview, null);
    assert.equal(read([ask(), failed], [review(OLD)]).codexReview?.commit, OLD, 'an earlier version keeps its own');
    const failedBefore = says(CODEX_SAYS.failed(OLD), 11, { updatedAt: at(13) });
    assert.equal(read([failedBefore, ask()], [review(OLD)]).codexReview, null, 'a review cut short on an earlier version is no review of it');
    assert.equal(read([says(CODEX_SAYS.nothing(OLD), 11), failedBefore, ask()]).codexReview, null, 'nor its comment, which names the commit short');
    assert.equal(read([ask(), failed], [review(head, { submittedAt: at(14) })]).codexReview?.commit, head, 'asked again by hand since');
  });

  it('reads who edited a review: without it, a rewritten one would count', () => {
    assert.equal(SNAPSHOT_QUERY.match(/reviews\((?:first|last):100,states:\[COMMENTED\]\)\{nodes\{author\{__typename login\} editor\{login\}/g)?.length, 2);
  });

  it('only to a request the gate wrote, on this head', () => {
    assert.equal(read([says(CODEX_SAYS.limit)]).codexRequest, null);
    assert.equal(read([ask(10, OLD)]).codexRequest, null);
    assert.equal(read([ask(10, head, { author: { __typename: 'User', login: 'mallory' } })]).codexRequest, null);
    assert.equal(read([ask(10, head, { editor: { login: 'mallory' } })]).codexRequest, null);
    assert.equal(read([ask(10, head, { body: '@codex review' })]).codexRequest, null);
  });
});

describe('a workflow run that a later run of its workflow replaced', () => {
  const base = fixture('garmlink-77');

  /** A workflow run of the head: its id, and what its check suite concluded (`null` while it runs). */
  const run = (id: number | null, suite: string | null, workflow = 'CI', workflowId: number | null = null) => ({ id, suite, workflow, workflowId });
  /** One of its jobs, shaped as the gate's query returns it; `conclusion: null` is a job in flight. */
  const job = (r: ReturnType<typeof run>, name: string, conclusion: string | null, startedAt: string) => ({
    __typename: 'CheckRun' as const,
    name,
    status: conclusion === null ? 'IN_PROGRESS' : 'COMPLETED',
    conclusion,
    startedAt,
    completedAt: conclusion === null ? null : startedAt,
    checkSuite: { conclusion: r.suite, workflowRun: { databaseId: r.id, workflow: { databaseId: r.workflowId, name: r.workflow } } },
  });
  /** The pull request's head, carrying only these jobs. */
  const head = (...jobs: ReturnType<typeof job>[]) => {
    const raw = structuredClone(base);
    raw.commits.nodes[0]!.commit.statusCheckRollup!.contexts.nodes = jobs;
    return parseSnapshot(raw);
  };

  it('ignores the jobs of a run cancelled before its matrix expanded, whose names the next run changed', () => {
    // filterwise #155, 2026-10-23: run 39984518172 was cancelled by a second run on the same head and left "test" and
    // "build"; run 39984543826 named the same jobs "test (1)", "build (0)", so no name ever replaced them.
    const cancelled = run(39984518172, 'CANCELLED');
    const later = run(39984543826, 'SUCCESS');
    const s = head(
      job(cancelled, 'test', 'CANCELLED', '2026-10-23T15:10:02Z'),
      job(cancelled, 'build', 'CANCELLED', '2026-10-23T15:10:02Z'),
      job(later, 'test (1)', 'SUCCESS', '2026-10-23T15:10:30Z'),
      job(later, 'build (0)', 'SUCCESS', '2026-10-23T15:10:30Z'),
      job(later, 'verify', 'SUCCESS', '2026-10-23T15:12:40Z'),
    );
    assert.deepEqual(
      s.checks.filter((c) => c.state === 'ignored').map((c) => c.name),
      ['test', 'build'],
    );
    const ci = ciVerdict(s.checks, cfg);
    assert.deepEqual(ci.failing, []);
    assert.equal(ci.state, 'green');
  });

  it('ignores the aggregator the cancelled run ran to a failure, and waits on the run that replaced it', () => {
    // garmlink #89, 2026-10-23: run 40015853896 was cancelled by 40015874388, started on the same head 14 s
    // later (20:00:35 → 20:00:49); its `verify` RAN and failed ("a required job failed: cancelled"), while the
    // later run's had not started. Once the later run's `verify` exists it replaces the old one by name anyway:
    // the window this fix closes is the one before it starts.
    const cancelled = run(40015853896, 'CANCELLED');
    const old = [
      job(cancelled, 'changes', 'SUCCESS', '2026-10-23T20:00:35Z'),
      job(cancelled, 'api', 'CANCELLED', '2026-10-23T20:00:40Z'),
      job(cancelled, 'verify', 'FAILURE', '2026-10-23T20:00:43Z'),
    ];
    const running = run(40015874388, null);
    const inFlight = [
      ...old,
      job(running, 'changes', 'SUCCESS', '2026-10-23T20:00:49Z'),
      job(running, 'api', 'SUCCESS', '2026-10-23T20:00:58Z'),
      job(running, 'e2e-preview', null, '2026-10-23T20:00:58Z'),
    ];
    for (const jobs of [inFlight, [...inFlight].reverse()]) {
      const ci = ciVerdict(head(...jobs).checks, cfg);
      assert.deepEqual(ci.failing, []);
      assert.equal(ci.state, 'pending');
      assert.deepEqual(ci.pending, ['e2e-preview', 'verify'], 'the job in flight, then the required aggregator that has not started');
    }
  });

  it('reads the real garmlink #89 as waiting on its second run, not failed by its first', () => {
    // Recorded 2026-10-23 at 20:05Z with scripts/record-fixture.ts, run 40015874388 still going.
    const s = parseSnapshot(fixture('garmlink-89'));
    const ignored = s.checks.filter((c) => c.state === 'ignored');
    assert.equal(ignored.length, 8, 'every job of the cancelled run, the failed verify included');
    assert.ok(ignored.some((c) => c.name === 'verify'));
    const ci = ciVerdict(s.checks, cfg);
    assert.deepEqual(ci.failing, []);
    assert.equal(ci.state, 'pending');
  });

  it('still fails a cancelled run that no later run of its workflow replaced', () => {
    const cancelled = run(500, 'CANCELLED');
    const alone = [job(cancelled, 'test', 'CANCELLED', '2026-10-23T15:00:00Z'), job(cancelled, 'verify', 'FAILURE', '2026-10-23T15:00:05Z')];
    const ci = ciVerdict(head(...alone).checks, cfg);
    assert.equal(ci.state, 'red');
    assert.deepEqual(ci.failing, ['test', 'verify']);

    // A later run of ANOTHER workflow is not a replacement.
    const lint = run(501, 'SUCCESS', 'Lint');
    assert.equal(ciVerdict(head(...alone, job(lint, 'lint', 'SUCCESS', '2026-10-23T15:00:09Z')).checks, cfg).state, 'red');

    // An EARLIER run of its workflow is not one either: the cancelled run is the newest, and it speaks.
    const earlier = run(499, 'SUCCESS');
    const newest = ciVerdict(head(job(earlier, 'test (1)', 'SUCCESS', '2026-10-23T14:50:00Z'), ...alone).checks, cfg);
    assert.equal(newest.state, 'red');
    assert.deepEqual(newest.failing, ['test', 'verify']);
  });

  it('a later run of ANOTHER workflow file also called CI replaces nothing', () => {
    // Two workflow files can share a display name; the workflow id tells them apart.
    const cancelled = run(1000, 'CANCELLED', 'CI', 11);
    const other = run(1001, 'SUCCESS', 'CI', 22);
    const ci = ciVerdict(
      head(job(cancelled, 'test', 'CANCELLED', '2026-10-23T15:00:00Z'), job(other, 'lint', 'SUCCESS', '2026-10-23T15:01:00Z')).checks,
      cfg,
    );
    assert.equal(ci.state, 'red');
    assert.deepEqual(ci.failing, ['test']);

    // Nor does the other file's job of the same name, run later, speak for this file's failure.
    const failed = run(1002, 'FAILURE', 'CI', 11);
    const passed = run(1003, 'SUCCESS', 'CI', 22);
    const same = ciVerdict(
      head(job(failed, 'test', 'FAILURE', '2026-10-23T15:02:00Z'), job(passed, 'test', 'SUCCESS', '2026-10-23T15:03:00Z')).checks,
      cfg,
    );
    assert.equal(same.state, 'red');
    assert.deepEqual(same.failing, ['test']);
  });

  it('still fails an earlier run that FAILED, even with a later run of its workflow in flight', () => {
    // Only a cancelled run is replaced: a failure says something about the code, whatever runs after it.
    const failed = run(600, 'FAILURE');
    const later = run(601, null);
    const ci = ciVerdict(
      head(job(failed, 'test', 'FAILURE', '2026-10-23T15:00:00Z'), job(later, 'test (1)', null, '2026-10-23T15:05:00Z')).checks,
      cfg,
    );
    assert.equal(ci.state, 'red');
    assert.deepEqual(ci.failing, ['test']);
  });

  it('a cancelled job whose run id is unknown is not taken for a replaced one', () => {
    const later = run(800, 'SUCCESS');
    const s = head(
      job(run(null, 'CANCELLED'), 'test', 'CANCELLED', '2026-10-23T15:00:00Z'),
      job(later, 'test (1)', 'SUCCESS', '2026-10-23T15:01:00Z'),
    );
    assert.equal(s.checks.find((c) => c.name === 'test')?.state, 'cancelled');
    const ci = ciVerdict(s.checks, cfg);
    assert.equal(ci.state, 'red');
    assert.deepEqual(ci.failing, ['test']);
  });

  it('a run id shown under a second suite keeps that suite\'s verdict: only the cancelled suite\'s jobs are ignored', () => {
    // A re-run attempt keeps its run id. Should the rollup show it under a suite of its own, its failure is
    // its own and must not be hidden with the cancelled attempt's jobs.
    const first = run(900, 'CANCELLED');
    const again = run(900, 'FAILURE');
    const later = run(901, 'SUCCESS', 'CI');
    const s = head(
      job(first, 'test', 'CANCELLED', '2026-10-23T15:00:00Z'),
      job(again, 'lint', 'FAILURE', '2026-10-23T15:02:00Z'),
      job(later, 'test (1)', 'SUCCESS', '2026-10-23T15:03:00Z'),
    );
    assert.deepEqual(s.checks.map((c) => [c.name, c.state]), [['test', 'ignored'], ['lint', 'failure'], ['test (1)', 'success']]);
    assert.deepEqual(ciVerdict(s.checks, cfg).failing, ['lint']);
  });

  it('of two cancelled runs, only the earlier yields: the latest is not replaced and still fails', () => {
    const first = run(700, 'CANCELLED');
    const second = run(701, 'CANCELLED');
    const s = head(
      job(first, 'test', 'CANCELLED', '2026-10-23T15:00:00Z'),
      job(second, 'test (1)', 'CANCELLED', '2026-10-23T15:01:00Z'),
      job(second, 'verify', 'FAILURE', '2026-10-23T15:01:30Z'),
    );
    assert.deepEqual(s.checks.filter((c) => c.state === 'ignored').map((c) => c.name), ['test']);
    const ci = ciVerdict(s.checks, cfg);
    assert.equal(ci.state, 'red');
    assert.deepEqual(ci.failing, ['test (1)', 'verify']);
  });
});

describe('the Copilot quota', () => {
  // The shape copilot_internal/user returned to GATE_TOKEN from an Actions run on 2026-10-02.
  const reading = (q: object) => ({ quota_reset_date_utc: '2026-11-01T00:00:00.000Z', quota_snapshots: { premium_interactions: q } });

  it('has credits left', () => {
    assert.deepEqual(parseQuota(reading({ has_quota: true, remaining: 1656, percent_remaining: 23.6, overage_permitted: true })), {
      exhausted: false,
      overage: false,
      remaining: 1656,
      overageRemaining: null,
      resetAt: '2026-11-01T00:00:00.000Z',
    });
  });

  // The `premium_interactions` snapshot as the endpoint gave it on 2026-10-03 at 17:10:58Z, fields
  // and all (the enclosing reset date is `reading()`'s, from the 2026-10-02 shape above). Two gate
  // log lines bracket it at the same `remaining: -422` — 17:04:02Z, the run that wrote "crédits
  // épuisés" on loudwear #18 on that alone, and 17:18:03Z. Copilot had reviewed an EARLIER head of
  // that same pull request (`dfb9c04`) at 16:59:16Z, before the force-push to the head the note
  // landed on. What this payload settles is therefore not the timing — nothing read the quota at
  // 16:59 — but the arithmetic: 421 of 4000 against a permitted overage is room, and a reading that
  // answers "exhausted" here is wrong on the numbers it was given.
  it('keeps asking past the included entitlement while the overage allowance has room', () => {
    assert.deepEqual(
      parseQuota(
        reading({
          credits_used: 7421,
          entitlement: 7000,
          has_quota: true,
          overage_count: 421,
          overage_entitlement: 4000,
          overage_permitted: true,
          percent_remaining: 0,
          quota_id: 'premium_interactions',
          quota_remaining: -421.2,
          quota_reset_at: 0,
          remaining: -422,
          timestamp_utc: '2026-10-03T17:10:58.067Z',
          token_based_billing: true,
          unlimited: false,
        }),
      ),
      { exhausted: false, overage: true, remaining: -422, overageRemaining: 3579, resetAt: '2026-11-01T00:00:00.000Z' },
    );
  });

  it('is exhausted once the overage allowance is spent too', () => {
    // The last request in is the one with room left, not the one with room to spare. Every bound here
    // is synthetic — no answer with a spent allowance was ever recorded. The silence of 2026-09-30
    // (`remaining: -4171`, overage permitted) is consistent with the overshoot case below IF the cap
    // was 4000 then, which nobody measured; it is not evidence for these exact bounds. The overshoot
    // is the case a strict `> 0` catches and an `!== 0` does not: with token-based billing a single
    // review can cost more than the room left, so a count PAST the cap is plausible and must read as
    // spent, not as room again.
    assert.equal(
      parseQuota(reading({ has_quota: true, remaining: -4000, overage_permitted: true, overage_count: 4000, overage_entitlement: 4000 }))?.exhausted,
      true,
    );
    assert.equal(
      parseQuota(reading({ has_quota: true, remaining: -3999, overage_permitted: true, overage_count: 3999, overage_entitlement: 4000 }))?.exhausted,
      false,
    );
    const overshot = parseQuota(reading({ has_quota: true, remaining: -4100, overage_permitted: true, overage_count: 4100, overage_entitlement: 4000 }));
    assert.equal(overshot?.exhausted, true);
    assert.equal(overshot?.overageRemaining, -100);
  });

  it('is exhausted at zero when no overage is permitted', () => {
    assert.equal(parseQuota(reading({ has_quota: true, remaining: 0 }))?.exhausted, true);
    assert.equal(parseQuota(reading({ has_quota: true, remaining: 0, overage_permitted: false }))?.exhausted, true);
    assert.equal(parseQuota(reading({ has_quota: false, remaining: 12 }))?.exhausted, true);
  });

  it('asks anyway when the allowance is permitted but not sized', () => {
    // Synthetic, like the bounds above: the only answer recorded in full, the one at 17:10:58Z, does
    // carry both sizes, and the 2026-10-02 fixture is a hand-trimmed copy whose missing sizes may be
    // the trimming rather than the endpoint. Room the answer does not size reads as unknown, and an
    // unknown quota never stops a request — if Copilot has nothing left the request is dropped, and
    // the gate opens the pull request on that instead.
    // One size alone is no size: subtracting an absent field would give NaN, and NaN > 0 is false.
    // Unknown is reported as unknown, not reconstructed: a missing size read as zero, or sizes read
    // out of strings, would put a number in the log line that nothing measured.
    for (const sizes of [{}, { overage_entitlement: 4000 }, { overage_count: 5 }, { overage_entitlement: '4000', overage_count: '5' }]) {
      const q = parseQuota(reading({ has_quota: true, remaining: -5, overage_permitted: true, ...sizes }));
      assert.equal(q?.exhausted, false, JSON.stringify(sizes));
      assert.equal(q?.overageRemaining, null, JSON.stringify(sizes));
    }
    // `has_quota: false` with an overage permitted was never observed — at −422 it stayed `true`.
    // The reading follows the same rule rather than carving out a case nobody has seen.
    assert.equal(parseQuota(reading({ has_quota: false, remaining: -5, overage_permitted: true }))?.exhausted, false);
  });

  it('reads permission as a yes/no, and reports no allowance when none is permitted', () => {
    // Permission is the one field that says GitHub will bill further. Anything that is not the
    // boolean `true` is not a yes — otherwise an unexpected shape would have the gate wait 20 s on
    // every head. `overageRemaining` then stays null, so the log line cannot show room the gate
    // would not use.
    assert.equal(parseQuota(reading({ has_quota: true, remaining: -5, overage_permitted: 'true' }))?.exhausted, true);
    const notPermitted = parseQuota(reading({ has_quota: true, remaining: -5, overage_permitted: false, overage_entitlement: 4000, overage_count: 5 }));
    assert.equal(notPermitted?.exhausted, true);
    assert.equal(notPermitted?.overageRemaining, null);
    // A cap of zero reads as no room: nothing says the endpoint uses it for an uncapped overage.
    assert.equal(parseQuota(reading({ has_quota: true, remaining: -5, overage_permitted: true, overage_entitlement: 0, overage_count: 0 }))?.exhausted, true);
  });

  it('is never exhausted on an unlimited plan', () => {
    assert.equal(parseQuota(reading({ has_quota: true, remaining: 0, unlimited: true }))?.exhausted, false);
    assert.equal(
      parseQuota(reading({ has_quota: true, remaining: -9, unlimited: true, overage_permitted: true, overage_count: 9000, overage_entitlement: 4000 }))?.exhausted,
      false,
    );
  });

  it('is unknown when the answer has another shape', () => {
    assert.equal(parseQuota({}), null);
    assert.equal(parseQuota(reading({ entitlement: 7000 })), null);
  });
});
