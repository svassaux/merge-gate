import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { gatePullRequest, headerFor, noteBody } from '../src/gate.ts';
import { HttpError, isThrottled, type Api, type Response } from '../src/github.ts';
import { withHeader } from '../src/header.ts';
import { HEADER_CLOSE, HEADER_OPEN, LOCAL_MARK, REVIEW_EFFORTS, type CodexFailure, type Unreviewed } from '../src/model.ts';
import { SNAPSHOT_QUERY, type RawPullRequest } from '../src/snapshot.ts';
import { targets } from '../src/targets.ts';
import { CODEX_REASONS, REASONS, type Plan } from '../src/verdict.ts';
import { CODEX, CODEX_SAYS, cfg, NOW, snap } from './helpers.ts';

type Call = string;

/** The request for Copilot's review of #77, with the effort it names. */
const ASK = 'POST /pulls/77/copilot-code-review lite';
/** GitHub's answer to a request naming an effort it does not offer, recorded on 2026-11-19. */
const INVALID_EFFORT = {
  message: 'The requested review effort is not available for this pull request. Available review efforts: adaptive, lite, balanced, max.',
  failure_reason: 'INVALID_REVIEW_EFFORT',
};

/** A GitHub that answers from a recorded pull request and records every write, in order. */
class FakeGitHub implements Api {
  readonly owner = 'svassaux';
  readonly repo = 'demo';
  readonly calls: Call[] = [];
  /** The body of the last note the gate wrote. */
  note = '';
  queueAfterRequest = true;
  /** Copilot's queue already holds a request when the gate reads it just before asking. */
  queuedBeforeAsk = false;
  /** Runs when the gate asks Copilot: what lands between its two reads of the queue. */
  onAsk: (() => void) | null = null;
  requestAnswer: Response<unknown> = { status: 201, data: { node_id: 'CCR_1', state: 'PENDING' } };
  requestHeaders = new Headers();
  quota: object | null = { quota_snapshots: { premium_interactions: { has_quota: true, remaining: 900 } } };
  failOn: string | null = null;
  variableExists = false;
  /** The status descriptions the gate wrote, in order. */
  readonly statuses: string[] = [];
  /** The requests the gate sent Codex, in order. */
  readonly asks: string[] = [];
  /** The head GitHub shows once the snapshot was read; the snapshot's own by default. */
  headNow: string | null = null;
  /** The status GitHub answers an edit of the description with. */
  patchAnswer = 200;
  /** A GitHub outage on the reads whose `METHOD /path` starts with this: a 502, or no answer at all (0). */
  outageOn: string | null = null;
  outageStatus = 502;
  readonly pr: RawPullRequest;

  constructor(pr: RawPullRequest) {
    this.pr = pr;
  }

  repoPath(path: string): string {
    return `/repos/${this.owner}/${this.repo}${path}`;
  }

  async graphql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    if (query === SNAPSHOT_QUERY) {
      return { viewer: { login: 'svassaux' }, repository: { pullRequest: this.pr } } as T;
    }
    if (query.includes('reviewRequests(first:30)') && query.includes('totalCount')) {
      // Accepted, or already pending: either way the queue shows it unless Copilot dropped it.
      const queued = this.queuedBeforeAsk || (this.calls.includes(ASK) && [201, 409].includes(this.requestAnswer.status) && this.queueAfterRequest);
      return {
        repository: {
          pullRequest: {
            reviewRequests: { nodes: queued ? [{ requestedReviewer: { __typename: 'Bot', login: 'copilot-pull-request-reviewer' } }] : [] },
            reviews: { totalCount: this.pr.reviews.nodes.length, nodes: this.pr.reviews.nodes.slice(-1) },
          },
        },
      } as T;
    }
    const name = /\{(\w+)\(input/.exec(query)?.[1] ?? 'graphql?';
    if (name === this.failOn) throw new Error(`${name} refused`);
    const text = String(variables['body']);
    if (name === 'addComment' && text.startsWith('@codex')) {
      this.calls.push('askCodex');
      this.asks.push(text);
      this.pr.comments.nodes.push({ id: `IC_ask${this.asks.length}`, author: { __typename: 'User', login: 'svassaux' }, body: text, createdAt: NOW.toISOString() });
      return {} as T;
    }
    this.calls.push(name);
    if (name === 'addComment' || name === 'updateIssueComment') this.note = text;
    // The writes a later read sees.
    if (name === 'convertPullRequestToDraft') this.pr.isDraft = true;
    if (name === 'markPullRequestReadyForReview') this.pr.isDraft = false;
    return {} as T;
  }

  async rest<T>(method: string, path: string, body?: unknown): Promise<Response<T>> {
    const short = `${method} ${path.replace(this.repoPath(''), '')}`;
    if (short === 'GET /copilot_internal/user') return { status: this.quota ? 200 : 404, data: this.quota as T };
    if (short.startsWith(this.failOn ?? '\0')) throw new Error(`${short} refused`);
    if (short.startsWith(this.outageOn ?? '\0')) throw new HttpError(this.outageStatus, `${short}: ${this.outageStatus}`);
    if (short === 'GET /pulls/77') return { status: 200, data: { title: 'A change', body: this.pr.body ?? '', head: { sha: this.headNow ?? this.pr.headRefOid } } as T };
    if (short === 'PATCH /pulls/77') {
      this.calls.push(short);
      if (this.patchAnswer === 200) this.pr.body = (body as { body: string }).body;
      return { status: this.patchAnswer, data: null as T };
    }
    const effort = (body as { review_effort?: string } | undefined)?.review_effort;
    if (short.endsWith('/copilot-code-review')) {
      this.calls.push(`${short} ${effort}`);
      this.onAsk?.();
      // As the real client: any status outside 404, 409 and 422 at 400 or above throws.
      const { status } = this.requestAnswer;
      if (status >= 400 && ![404, 409, 422].includes(status)) {
        const message = (this.requestAnswer.data as { message?: string } | null)?.message ?? '';
        throw new HttpError(status, `${short}: ${status} ${message}`, isThrottled(status, this.requestHeaders, message));
      }
      return this.requestAnswer as Response<T>;
    }
    const state = (body as { state?: string } | undefined)?.state;
    const description = (body as { description?: string } | undefined)?.description;
    if (path.includes('/statuses/') && description) {
      this.statuses.push(description);
      // The rollup holds a context's last status only.
      const contexts = this.pr.commits.nodes[0]!.commit.statusCheckRollup!.contexts;
      contexts.nodes = contexts.nodes.filter((c) => !(c?.__typename === 'StatusContext' && c.context === 'merge-gate'));
      contexts.nodes.push({
        __typename: 'StatusContext',
        context: 'merge-gate',
        state: String(state).toUpperCase(),
        description,
        createdAt: NOW.toISOString(),
      });
    }
    if (short === 'POST /issues/77/labels') this.pr.labels.nodes.push({ name: 'merge-gate' });
    if (short === 'DELETE /issues/77/labels/merge-gate') this.pr.labels.nodes = this.pr.labels.nodes.filter((l) => l?.name !== 'merge-gate');
    this.calls.push(state ? `${short} ${state}` : short);
    if (method === 'PATCH' && path.includes('/actions/variables/')) return { status: this.variableExists ? 204 : 404, data: null as T };
    return { status: 201, data: null as T };
  }
}

const recorded = () =>
  JSON.parse(readFileSync(new URL('./fixtures/garmlink-77.json', import.meta.url), 'utf8')) as RawPullRequest;

/** garmlink #77 without its reviews: a ready pull request Copilot never reviewed, CI green. */
function unreviewed(): RawPullRequest {
  const pr = recorded();
  pr.reviews.nodes = [];
  return pr;
}

/** Copilot's credits spent, no overage. */
const EXHAUSTED = { quota_snapshots: { premium_interactions: { has_quota: false, remaining: 0 } } };

const RUN = 'https://github.com/svassaux/demo/actions/runs/1';
const gate = (gh: FakeGitHub, now = NOW) => gatePullRequest(gh, 77, cfg, RUN, { now, registerWaitS: 0 });

/** Codex writes a comment on the pull request. */
const codexSays = (pr: RawPullRequest, body: string, at = NOW) =>
  pr.comments.nodes.push({ id: `IC_codex${pr.comments.nodes.length}`, author: CODEX, body, createdAt: at.toISOString() });

/** The gate asks Codex, whose limit is reached: the run its answer wakes, and its line. */
async function gateWithoutCodex(gh: FakeGitHub): Promise<string> {
  assert.match(await gate(gh), /Codex demandé → hold/);
  codexSays(gh.pr, CODEX_SAYS.limit);
  gh.calls.length = 0;
  return gate(gh);
}

describe('acting on a pull request', () => {
  it('on a hand-over: labels it, then draws it back to draft, asks Copilot, says why and keeps a wake-up', async () => {
    const gh = new FakeGitHub(unreviewed());
    await gate(gh);
    assert.deepEqual(gh.calls, [
      ASK,
      'POST /issues/77/labels',
      'convertPullRequestToDraft',
      'PATCH /actions/variables/MERGE_GATE_AWAIT_77',
      'POST /actions/variables',
      'POST /statuses/' + gh.pr.headRefOid + ' pending',
    ]);
  });

  it('asks Copilot again for the push that answered the review\'s threads — one review per pushed version', async () => {
    const pr = recorded(); // one Copilot review that opened a thread, since resolved
    pr.reviews.nodes = pr.reviews.nodes.map((r) => r && { ...r, commit: { oid: 'a'.repeat(40) } });
    assert.notEqual(pr.headRefOid, 'a'.repeat(40));
    const gh = new FakeGitHub(pr);
    await gate(gh);
    assert.ok(gh.calls.includes(ASK));
    assert.ok(!gh.calls.includes('POST /statuses/' + pr.headRefOid + ' success'));
  });

  it('opens a later push neither Copilot nor Codex could read with its status in success, and a note', async () => {
    const pr = recorded();
    pr.reviews.nodes = pr.reviews.nodes.map((r) => r && { ...r, commit: { oid: 'a'.repeat(40) } });
    const gh = new FakeGitHub(pr);
    gh.queueAfterRequest = false;
    const line = await gateWithoutCodex(gh);
    assert.ok(gh.calls.includes('addComment'));
    assert.ok(gh.calls.includes('POST /statuses/' + pr.headRefOid + ' success'));
    assert.match(gh.note, /Une version précédente de cette PR a été relue/);
    assert.match(line, /→ open/);
  });

  it('asks Codex when Copilot never queues the request, and holds the pull request meanwhile', async () => {
    const gh = new FakeGitHub(unreviewed());
    gh.queueAfterRequest = false;
    const line = await gate(gh);
    assert.deepEqual(gh.calls, [
      ASK,
      'POST /issues/77/labels',
      'convertPullRequestToDraft',
      'PATCH /actions/variables/MERGE_GATE_AWAIT_77',
      'POST /actions/variables',
      'askCodex',
      'POST /statuses/' + gh.pr.headRefOid + ' pending',
    ]);
    assert.match(line, /demande ignorée · Codex demandé → hold/);
  });

  it('keeps a wake-up for the pull request when its request to Codex fails', async () => {
    const gh = new FakeGitHub(unreviewed());
    gh.quota = EXHAUSTED;
    gh.failOn = 'addComment';
    await assert.rejects(gate(gh), /addComment refused/);
    assert.ok(gh.calls.includes('POST /actions/variables'), 'the sweep comes back to it');
  });

  it('opens without a review when Codex could not either — a note, and its status in failure', async () => {
    const gh = new FakeGitHub(unreviewed());
    gh.queueAfterRequest = false;
    await gateWithoutCodex(gh);
    assert.deepEqual(gh.calls, [
      'markPullRequestReadyForReview',
      'DELETE /issues/77/labels/merge-gate',
      'addComment',
      'POST /statuses/' + gh.pr.headRefOid + ' failure',
      'DELETE /actions/variables/MERGE_GATE_AWAIT_77',
      'PATCH /pulls/77',
    ]);
  });

  it('asks Copilot nothing when the credits are exhausted: Codex at once', async () => {
    const gh = new FakeGitHub(unreviewed());
    gh.quota = EXHAUSTED;
    const line = await gate(gh);
    assert.ok(!gh.calls.includes(ASK));
    assert.ok(gh.calls.includes('askCodex'));
    // No allowance to report, so the line says nothing about one: printing `(overage null)` would
    // put a number-shaped hole in the only trace of what the gate decided.
    assert.doesNotMatch(line, /overage/);
  });

  it('asks nothing once the overage allowance is spent, and still reports the room in the line', async () => {
    // Synthetic (no spent allowance was ever recorded). Two cases, because the room reported here is
    // the one value that is NOT positive: exactly zero when the counter met the cap, and negative
    // past it — token-based billing lets a single review cost more than what was left. Both have to
    // appear in the line: a reading that prints the room only when it is truthy
    // (`!quota.overageRemaining` instead of `=== null`) stays green on every other test and loses
    // precisely the number that explains why the gate stopped asking.
    for (const [spent, expected] of [
      [{ overage_count: 4000, remaining: -4000 }, /quota -4000 \(overage 0\)/],
      [{ overage_count: 4100, remaining: -4100 }, /quota -4100 \(overage -100\)/],
    ] as [Record<string, number>, RegExp][]) {
      const gh = new FakeGitHub(unreviewed());
      gh.quota = {
        quota_snapshots: {
          premium_interactions: { has_quota: true, overage_permitted: true, overage_entitlement: 4000, unlimited: false, ...spent },
        },
      };
      const line = await gate(gh);
      assert.ok(!gh.calls.includes(ASK), JSON.stringify(spent));
      assert.ok(gh.calls.includes('askCodex'), JSON.stringify(spent));
      assert.match(line, expected);
    }
  });

  it('past the included entitlement, leaves the paid overage alone and asks Codex, on the answer measured on 2026-10-03', async () => {
    const gh = new FakeGitHub(unreviewed());
    gh.quota = {
      quota_snapshots: {
        premium_interactions: { has_quota: true, remaining: -422, overage_permitted: true, overage_count: 421, overage_entitlement: 4000, unlimited: false },
      },
    };
    const line = await gate(gh);
    assert.ok(!gh.calls.includes(ASK));
    assert.match(gh.asks[0] ?? '', /reason=overage/);
    assert.match(line, /quota -422 \(overage 3579\)/);
  });

  it('takes a request already pending as its own only when Copilot’s queue shows it', async () => {
    const pending = { status: 409, data: { message: 'A Copilot code review request is already pending for this pull request' } };
    const gh = new FakeGitHub(unreviewed());
    gh.requestAnswer = pending;
    const line = await gate(gh);
    assert.ok(!gh.calls.includes('addComment'));
    assert.ok(gh.calls.includes('POST /statuses/' + gh.pr.headRefOid + ' pending'));
    assert.match(line, /Copilot demandé \(lite\)/);
    // A stale pending request never reaches the queue: waiting on it would have no timeout.
    const stale = new FakeGitHub(unreviewed());
    stale.requestAnswer = pending;
    stale.queueAfterRequest = false;
    assert.match(await gate(stale), /demande en attente hors file · Codex demandé → hold/);
    assert.match(stale.asks[0] ?? '', /reason=ignored/);
  });

  it('asks Codex when GitHub refuses the request, whether it answers 422 or another client error', async () => {
    // Neither refusal was ever recorded: the failure_reason of a refusal for want of credits is made
    // up, and 403 stands for any client error the real client throws on.
    for (const [answer, expected] of [
      [{ status: 422, data: { message: 'No quota remaining', failure_reason: 'QUOTA_EXHAUSTED' } }, /demande refusée, 422 QUOTA_EXHAUSTED · Codex demandé → hold/],
      [{ status: 403, data: { message: 'Resource not accessible' } }, /demande refusée, 403 · Codex demandé → hold/],
    ] as [Response<unknown>, RegExp][]) {
      const gh = new FakeGitHub(unreviewed());
      gh.requestAnswer = answer;
      assert.match(await gate(gh), expected);
      assert.match(gh.asks[0] ?? '', /reason=refused/);
    }
  });

  it('reads back every note it writes, so a run after it neither asks again nor adds a second note', async () => {
    const failures = Object.keys(CODEX_REASONS) as CodexFailure[];
    assert.ok(failures.length >= 4);
    for (const reason of Object.keys(REASONS) as Unreviewed[]) {
      for (const codex of failures) {
        const pr = unreviewed();
        pr.comments.nodes.push({ id: 'IC_note', author: { __typename: 'User', login: 'svassaux' }, body: noteBody(pr.headRefOid, reason, null, codex) });
        const gh = new FakeGitHub(pr);
        await gate(gh);
        for (const write of [ASK, 'askCodex', 'addComment', 'updateIssueComment']) assert.ok(!gh.calls.includes(write), `${reason} ${codex} ${write}`);
      }
    }
  });

  it('reads back the note of a later push too: a run after it neither asks again nor rewrites it', async () => {
    for (const reason of Object.keys(REASONS) as Unreviewed[]) {
      const pr = recorded();
      pr.reviews.nodes = pr.reviews.nodes.map((r) => r && { ...r, commit: { oid: 'a'.repeat(40) } });
      pr.comments.nodes.push({ id: 'IC_note', author: { __typename: 'User', login: 'svassaux' }, body: noteBody(pr.headRefOid, reason, null, 'limit', true) });
      if (reason === 'timeout') {
        // A later timeout holds while the request it timed out on is still queued.
        const copilot = { __typename: 'Bot', login: 'copilot-pull-request-reviewer' };
        pr.reviewRequests.nodes = [{ requestedReviewer: copilot }];
        pr.timelineItems.nodes.push({ __typename: 'ReviewRequestedEvent', createdAt: new Date(NOW.getTime() - 60 * 60_000).toISOString(), requestedReviewer: copilot });
      }
      const gh = new FakeGitHub(pr);
      await gate(gh);
      for (const write of [ASK, 'askCodex', 'addComment', 'updateIssueComment']) assert.ok(!gh.calls.includes(write), `${reason} ${write}`);
      assert.ok(gh.calls.includes('POST /statuses/' + pr.headRefOid + ' success'), reason);
    }
  });

  it('sends no second request when Copilot’s queue holds one just before asking', async () => {
    const pr = recorded();
    pr.reviews.nodes = pr.reviews.nodes.map((r) => r && { ...r, commit: { oid: 'a'.repeat(40) } });
    const gh = new FakeGitHub(pr);
    gh.queuedBeforeAsk = true;
    const line = await gate(gh);
    assert.ok(!gh.calls.includes(ASK));
    assert.match(line, /Copilot déjà en file, rien de demandé/);
    assert.equal(gh.statuses.at(-1), 'Gardée en brouillon — revue Copilot demandée');
  });

  it('does not take a review of an earlier head, landing as it asks, for the answer to its request', async () => {
    const pr = recorded();
    pr.reviews.nodes = pr.reviews.nodes.map((r) => r && { ...r, commit: { oid: 'a'.repeat(40) } });
    const gh = new FakeGitHub(pr);
    gh.queueAfterRequest = false;
    gh.onAsk = () => gh.pr.reviews.nodes.push({ submittedAt: NOW.toISOString(), commit: { oid: 'b'.repeat(40) }, comments: { totalCount: 0 } });
    await gate(gh);
    assert.ok(gh.calls.includes(ASK));
    assert.match(gh.asks[0] ?? '', /reason=ignored -->/);
  });

  it('fails the run on an outage or a rate limit instead of opening the pull request unreviewed', async () => {
    // GitHub's documented rate-limit answers: 429; 403 naming the rate limit, with retry-after
    // (secondary limit) or x-ratelimit-remaining 0 (primary limit). The next run asks again.
    for (const [status, headers, message] of [
      [503, {}, 'Service Unavailable'],
      [429, {}, 'Too Many Requests'],
      [403, {}, 'You have exceeded a secondary rate limit.'],
      // Each header alone, for a body that says nothing.
      [403, { 'retry-after': '60' }, ''],
      [403, { 'x-ratelimit-remaining': '0' }, ''],
    ] as [number, Record<string, string>, string][]) {
      const gh = new FakeGitHub(unreviewed());
      gh.requestAnswer = { status, data: { message } };
      gh.requestHeaders = new Headers(headers);
      await assert.rejects(gate(gh), new RegExp(String(status)));
      assert.ok(!gh.calls.includes('addComment'), String(status));
    }
  });

  it('fails the run on an effort GitHub does not offer, instead of opening the pull request unreviewed', async () => {
    const gh = new FakeGitHub(unreviewed());
    gh.requestAnswer = { status: 422, data: INVALID_EFFORT };
    await assert.rejects(gate(gh), /copilot-effort « lite » refusé par GitHub/);
    assert.deepEqual(gh.calls, [ASK]);
  });

  it('accepts exactly the efforts GitHub offers', () => {
    const offered = /Available review efforts: (.+)\./.exec(INVALID_EFFORT.message)?.[1]?.split(', ') ?? [];
    assert.ok(offered.length > 0, 'the recorded answer lists the efforts');
    assert.deepEqual([...REVIEW_EFFORTS].sort(), offered.sort());
  });

  it('edits its note on a new head instead of adding a second one', async () => {
    const pr = unreviewed();
    pr.comments.nodes.push({ id: 'IC_note', author: { __typename: 'User', login: 'svassaux' }, body: `<!-- merge-gate:unreviewed head=${'b'.repeat(40)} reason=quota -->` });
    const gh = new FakeGitHub(pr);
    gh.quota = EXHAUSTED;
    await gateWithoutCodex(gh);
    assert.ok(gh.calls.includes('updateIssueComment'));
    assert.ok(!gh.calls.includes('addComment'));
  });

  it('when opening a held pull request: ready first, then the label comes off', async () => {
    const pr = recorded();
    pr.isDraft = true;
    pr.labels.nodes.push({ name: 'merge-gate' });
    const gh = new FakeGitHub(pr);
    await gate(gh);
    assert.deepEqual(gh.calls.slice(0, 3), [
      'markPullRequestReadyForReview',
      'DELETE /issues/77/labels/merge-gate',
      'POST /statuses/' + pr.headRefOid + ' success',
    ]);
  });

  it('does not rewrite a status that already says the same', async () => {
    const pr = recorded();
    pr.commits.nodes[0]!.commit.statusCheckRollup!.contexts.nodes.push({
      __typename: 'StatusContext',
      context: 'merge-gate',
      state: 'SUCCESS',
      description: 'Prête — CI verte, relue par Copilot, aucun fil ouvert',
      createdAt: '2026-10-02T10:00:00Z',
    });
    const gh = new FakeGitHub(pr);
    await gate(gh);
    assert.deepEqual(gh.calls, ['DELETE /actions/variables/MERGE_GATE_AWAIT_77']);
  });

  it('leaves a head it opened unreviewed as it is: its own failure neither holds the pull request again nor is rewritten', async () => {
    const pr = unreviewed();
    pr.comments.nodes.push({ id: 'IC_note', author: { __typename: 'User', login: 'svassaux' }, body: noteBody(pr.headRefOid, 'quota', null, 'limit') });
    pr.commits.nodes[0]!.commit.statusCheckRollup!.contexts.nodes.push({
      __typename: 'StatusContext',
      context: 'merge-gate',
      state: 'FAILURE',
      description: 'NON relue par Copilot : crédits Copilot épuisés · ni par Codex : limite Codex de l’abonnement atteinte',
      createdAt: '2026-10-02T10:00:00Z',
    });
    const gh = new FakeGitHub(pr);
    await gate(gh);
    gh.calls.length = 0;
    await gate(gh);
    assert.deepEqual(gh.calls, ['DELETE /actions/variables/MERGE_GATE_AWAIT_77']);
  });

  it('updates the wake-up it already has rather than creating it again', async () => {
    const gh = new FakeGitHub(unreviewed());
    gh.variableExists = true;
    await gate(gh);
    assert.ok(gh.calls.includes('PATCH /actions/variables/MERGE_GATE_AWAIT_77'));
    assert.ok(!gh.calls.includes('POST /actions/variables'));
  });

  it('says on the head when it cannot draw the pull request back to draft, and fails the run', async () => {
    const pr = recorded();
    pr.reviewThreads.nodes.push({ isResolved: false });
    const gh = new FakeGitHub(pr);
    gh.failOn = 'convertPullRequestToDraft';
    await assert.rejects(gate(gh), /convertPullRequestToDraft refused/);
    assert.equal(gh.calls.at(-1), 'POST /statuses/' + pr.headRefOid + ' failure');
  });
});

describe('a head no bot could review', () => {
  const confirm = (pr: RawPullRequest, head = pr.headRefOid, login = 'svassaux') =>
    pr.comments.nodes.push({ id: 'IC_local', url: 'https://github.com/svassaux/demo/pull/77#issuecomment-1', author: { __typename: 'User', login }, body: `${LOCAL_MARK} head=${head} -->\nRelecture locale` });
  /** Copilot out of credits, and Codex at its limit on the head it was asked about. */
  const outOfCredits = async (pr: RawPullRequest) => {
    const gh = new FakeGitHub(pr);
    gh.quota = EXHAUSTED;
    await gate(gh);
    codexSays(pr, CODEX_SAYS.limit);
    return gh;
  };

  it('is named at the top of the description, which is kept, and refused until a local review is confirmed', async () => {
    const pr = unreviewed();
    pr.body = '## Summary\r\n- a change';
    const gh = await outOfCredits(pr);
    await gate(gh);
    assert.equal(gh.statuses.at(-1), 'NON relue par Copilot : crédits Copilot épuisés · ni par Codex : limite Codex de l’abonnement atteinte');
    assert.ok(pr.body.startsWith(HEADER_OPEN));
    assert.match(pr.body, new RegExp(`Non relu par Copilot ni par Codex\\*\\* : toute la PR \\(version \`${pr.headRefOid.slice(0, 7)}\``));
    assert.ok(pr.body.endsWith('\n\n## Summary\r\n- a change'));

    confirm(pr);
    await gate(gh);
    assert.match(gh.statuses.at(-1) ?? '', /^Prête — .*relue en local par Claude/);
    assert.equal(gh.calls.filter((c) => c.startsWith('POST /statuses/')).at(-1), `POST /statuses/${pr.headRefOid} success`);
    assert.equal(pr.body.split(HEADER_OPEN).length, 2, 'one header, replaced');
    assert.match(pr.body, /\[relecture locale confirmée par Claude\]\(https:/);
    assert.ok(pr.body.endsWith('\n\n## Summary\r\n- a change'));
  });

  it('counts no confirmation of another version, nor a stranger’s, nor one a stranger edited', async () => {
    for (const [head, login, editor] of [['c'.repeat(40), 'svassaux', null], [undefined, 'mallory', null], [undefined, 'svassaux', 'mallory']] as const) {
      const pr = unreviewed();
      confirm(pr, head ?? pr.headRefOid, login);
      pr.comments.nodes.at(-1)!.editor = editor && { login: editor };
      const gh = await outOfCredits(pr);
      await gate(gh);
      assert.match(gh.statuses.at(-1) ?? '', /^NON relue/, login);
    }
  });

  it('is still held by an open thread once confirmed', async () => {
    const pr = unreviewed();
    confirm(pr);
    const gh = await outOfCredits(pr);
    await gate(gh);
    assert.match(gh.statuses.at(-1) ?? '', /relue en local/);
    pr.reviewThreads.nodes.push({ isResolved: false });
    await gate(gh);
    assert.match(gh.statuses.at(-1) ?? '', /^Gardée en brouillon — 1 fil ouvert/);
  });

  it('says whether it may be merged all the same: only when an earlier version was reviewed', () => {
    const s = snap({ head: 'a'.repeat(40) });
    const plan = { kind: 'open', review: { kind: 'unreviewed', reason: 'quota', codex: 'limit' } } as Plan;
    assert.match(headerFor(s, plan) ?? '', /À ne pas fusionner/);
    const before = { ...s, copilotReviews: [{ commit: 'b'.repeat(40), submittedAt: '2026-10-01T10:00:00Z', comments: 0 }] };
    const later = { kind: 'open', review: { kind: 'done', by: 'copilot', missed: 'quota', codex: 'limit' } } as Plan;
    assert.match(headerFor(before, later) ?? '', /entre la version `bbbbbbb`.*`aaaaaaa`[\s\S]*la fusion reste permise/);
  });

  it('has no header while a bot may still review it, and the gate leaves a work draft’s alone', () => {
    const s = snap();
    assert.equal(headerFor(s, { kind: 'hold', review: { kind: 'waiting' } } as Plan), '');
    assert.equal(headerFor(s, { kind: 'hold', review: { kind: 'codex', reason: 'quota' } } as Plan), '');
    const unread = { kind: 'unreviewed', reason: 'quota', codex: 'limit' };
    for (const kind of ['work-draft', 'closed']) assert.equal(headerFor(s, { kind, review: unread } as Plan), null, kind);
  });

  it('loses its header once Copilot reviewed the head', async () => {
    const pr = recorded();
    pr.body = withHeader('text', `${HEADER_OPEN}\n> [!WARNING]\n> old\n${HEADER_CLOSE}`);
    await gate(new FakeGitHub(pr));
    assert.equal(pr.body, 'text');
  });

  it('keeps its verdict when GitHub refuses the description', async () => {
    const gh = await outOfCredits(unreviewed());
    gh.patchAnswer = 422;
    await gate(gh);
    assert.equal(gh.calls.at(-1), 'PATCH /pulls/77');
    assert.match(gh.statuses.at(-1) ?? '', /^NON relue/);
  });
});

describe('the header of the description', () => {
  const header = `${HEADER_OPEN}\n> [!NOTE]\n> x\n${HEADER_CLOSE}`;

  it('gives back the author’s text untouched, and replaces itself without growing', () => {
    for (const text of ['', 'text', '\n\ntext', '\r\ntext\r\n', `The gate writes:\n${HEADER_OPEN}\n...\n${HEADER_CLOSE}\nend`]) {
      const once = withHeader(text, header);
      assert.equal(withHeader(once, header), once);
      assert.equal(withHeader(once, ''), text);
      assert.equal(withHeader(once.replaceAll('\n', '\r\n').replaceAll('\r\r', '\r'), '').replaceAll('\r', ''), text.replaceAll('\r', ''));
    }
    for (const fence of ['```', '~~~~']) {
      for (const end of [`\n${fence}\nafter`, '']) {
        const example = `before\n${fence}md\n${header}${end}`;
        assert.equal(withHeader(`${header}\n\n${example}`, ''), example, 'an example in a code block is the author’s');
      }
    }
    assert.equal(withHeader(`\`\`\`pnpm test\`\`\` passes\n${header}\n\nbelow`, ''), '```pnpm test``` passes\nbelow', 'ticks closed on their line open no code block');
    assert.equal(withHeader(`above\n${header}\n\nbelow`, header), `${header}\n\nabove\nbelow`, 'one left below the author’s words is replaced too');
    assert.equal(withHeader(header.replace(HEADER_CLOSE, 'the author'), ''), 'the author', 'one whose closing mark was deleted goes too');
  });

  it('says nothing of a version once another was pushed', async () => {
    const gh = new FakeGitHub(unreviewed());
    gh.quota = EXHAUSTED;
    gh.headNow = 'd'.repeat(40);
    assert.match(await gateWithoutCodex(gh), /→ open/);
    assert.ok(!gh.calls.includes('PATCH /pulls/77'));
  });
});

describe('Codex in Copilot’s place', () => {
  const spent = (pr = unreviewed()) => {
    const gh = new FakeGitHub(pr);
    gh.quota = EXHAUSTED;
    return gh;
  };
  const later = (min: number) => new Date(NOW.getTime() + min * 60_000);

  it('is asked in a comment naming the head, once: a second run waits for its answer', async () => {
    const gh = spent();
    await gate(gh);
    assert.equal(gh.asks[0], `@codex review\n\n<!-- merge-gate:codex-asked head=${gh.pr.headRefOid} reason=quota -->`);
    assert.equal(gh.statuses.at(-1), 'Gardée en brouillon — Codex relit (crédits Copilot épuisés)');
    gh.calls.length = 0;
    codexSays(gh.pr, CODEX_SAYS.running(gh.pr.headRefOid));
    await gate(gh, later(19));
    assert.equal(gh.asks.length, 1);
    assert.ok(!gh.calls.includes('markPullRequestReadyForReview'));
    assert.ok(gh.calls.includes('PATCH /actions/variables/MERGE_GATE_AWAIT_77'), 'still awaited');
  });

  it('is asked again for a new head', async () => {
    const gh = spent();
    await gate(gh);
    codexSays(gh.pr, CODEX_SAYS.nothing(gh.pr.headRefOid));
    gh.pr.headRefOid = 'd'.repeat(40);
    await gate(gh);
    assert.equal(gh.asks.length, 2);
    assert.match(gh.asks[1] ?? '', /head=dddd/);
  });

  it('is not asked when another run did just before, nor about a head pushed over', async () => {
    for (const change of [
      (pr: RawPullRequest) => void pr.comments.nodes.push({ id: 'IC_other', author: { __typename: 'User', login: 'svassaux' }, body: `@codex review\n\n<!-- merge-gate:codex-asked head=${pr.headRefOid} reason=quota -->`, createdAt: NOW.toISOString() }),
      (pr: RawPullRequest) => void (pr.headRefOid = 'd'.repeat(40)),
    ]) {
      const gh = spent(structuredClone(unreviewed()));
      // Lands after the run's own reading: the label is the first write of a run that holds.
      const rest = gh.rest.bind(gh);
      gh.rest = async <T>(method: string, path: string, body?: unknown) => {
        if (method === 'POST' && path.endsWith('/labels')) change(gh.pr);
        return rest<T>(method, path, body);
      };
      const pr = gh.pr;
      const graphql = gh.graphql.bind(gh);
      // The snapshot the run already holds must not change under it, as an answer of GitHub's would not.
      gh.graphql = async <T>(query: string, variables?: Record<string, unknown>) => structuredClone(await graphql<T>(query, variables));
      await gate(gh);
      assert.equal(gh.asks.length, 0, pr.headRefOid);
    }
  });

  it('opens the pull request when it found nothing', async () => {
    const gh = spent();
    await gate(gh);
    codexSays(gh.pr, CODEX_SAYS.nothing(gh.pr.headRefOid));
    await gate(gh);
    assert.equal(gh.statuses.at(-1), 'Prête — CI verte, relue par Codex à la place de Copilot, aucun fil ouvert');
    assert.equal(gh.pr.isDraft, false);
    assert.equal(gh.note, '');
  });

  it('holds the pull request on the threads it opened, then opens it once they are resolved', async () => {
    const gh = spent();
    await gate(gh);
    const pr = gh.pr;
    pr.gateReviews = { nodes: [{ author: CODEX, body: CODEX_SAYS.findings(pr.headRefOid), submittedAt: NOW.toISOString(), commit: { oid: pr.headRefOid } }] };
    pr.reviewThreads.nodes.push({ isResolved: false }, { isResolved: false });
    await gate(gh);
    assert.equal(gh.statuses.at(-1), 'Gardée en brouillon — 2 fils ouverts à traiter');
    for (const t of pr.reviewThreads.nodes) t!.isResolved = true;
    await gate(gh);
    assert.match(gh.statuses.at(-1) ?? '', /^Prête — CI verte, relue par Codex/);
  });

  it('opens the pull request unreviewed, saying why, when it cannot review or stays silent', async () => {
    for (const [answer, minutes, reason, expected] of [
      [CODEX_SAYS.limit, 1, 'limit', /limite Codex de l’abonnement atteinte/],
      [CODEX_SAYS.adminLimit, 1, 'limit', /limite Codex de l’abonnement atteinte/],
      [CODEX_SAYS.noEnvironment, 1, 'refused', /Codex non relié à ce dépôt/],
      [CODEX_SAYS.noAccount, 1, 'refused', /Codex non relié à ce dépôt/],
      [CODEX_SAYS.failed(unreviewed().headRefOid), 1, 'error', /erreur de Codex/],
      [CODEX_SAYS.error, 1, 'error', /erreur de Codex/],
      [null, 20, 'timeout', /Codex muet depuis 20 min/],
    ] as [string | null, number, CodexFailure, RegExp][]) {
      const gh = spent();
      await gate(gh);
      if (answer) codexSays(gh.pr, answer, later(minutes));
      await gate(gh, later(minutes));
      assert.match(gh.statuses.at(-1) ?? '', /^NON relue par Copilot/, reason);
      assert.match(gh.statuses.at(-1) ?? '', expected, reason);
      assert.match(gh.note, new RegExp(`reason=quota codex=${reason} -->`));
      assert.equal(gh.pr.isDraft, false);
      assert.equal(gh.asks.length, 1, 'never asked again on this head');
    }
  });
});

describe('the pull requests an event concerns', () => {
  const gh = new FakeGitHub(recorded());
  const restOf = (data: unknown) =>
    Object.assign(Object.create(gh) as FakeGitHub, { rest: async () => ({ status: 200, data }) });

  it('a pull request event: its own', async () => {
    assert.deepEqual(await targets(gh, 'pull_request', { pull_request: { number: 5 } }), [5]);
  });

  it('a finished workflow: the pull requests it lists', async () => {
    const event = { workflow_run: { head_sha: 'x', pull_requests: [{ number: 8 }] } };
    assert.deepEqual(await targets(gh, 'workflow_run', event), [8]);
  });

  it('a finished workflow that lists none: the open pull requests whose head it ran on', async () => {
    const api = restOf([
      { number: 3, state: 'open', head: { sha: 'x' } },
      { number: 4, state: 'closed', head: { sha: 'x' } },
      { number: 6, state: 'open', head: { sha: 'y' } },
    ]);
    assert.deepEqual(await targets(api, 'workflow_run', { workflow_run: { head_sha: 'x', pull_requests: [] } }), [3]);
  });

  it('the sweep: the pull requests waiting on Copilot', async () => {
    // RELEASE_CHANNEL_V2 is as long as the prefix and ends in a number: only the prefix tells them apart.
    const api = restOf({ variables: [{ name: 'MERGE_GATE_AWAIT_12' }, { name: 'RELEASE_CHANNEL_V2' }, { name: 'MERGE_GATE_AWAIT_3' }] });
    assert.deepEqual(await targets(api, 'schedule', {}), [12, 3]);
  });

  it('a manual run: the pull request asked for, or every one the gate keeps', async () => {
    assert.deepEqual(await targets(gh, 'workflow_dispatch', { inputs: { pr: '9' } }), [9]);
    const api = restOf([
      { number: 1, draft: false, labels: [] },
      { number: 2, draft: true, labels: [] },
      { number: 3, draft: true, labels: [{ name: 'merge-gate' }] },
    ]);
    assert.deepEqual(await targets(api, 'workflow_dispatch', { inputs: { pr: '' } }), [1, 3]);
  });
});

describe('the note of a later version nobody could review', () => {
  it('says which bot still tries a new commit while a Copilot request stays queued', () => {
    const last = noteBody('c'.repeat(40), 'overage', null, 'limit', true).split('\n').at(-1) ?? '';
    assert.equal(last, 'Un nouveau commit relance la tentative de revue, sauf quand une demande Copilot reste en file sans réponse : seul Codex retente alors.');
  });
});
