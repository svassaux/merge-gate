import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { gatePullRequest } from '../src/gate.ts';
import type { Api, Response } from '../src/github.ts';
import { APP_FAILED_MARK, ASKED_FAILED_MARK, ASKED_MARK, LABEL, LOVABLE_MARK } from '../src/model.ts';
import { parseSnapshot, SNAPSHOT_QUERY, type RawPullRequest } from '../src/snapshot.ts';
import { ago, cfg, GREEN, HEAD, held, NOW } from './helpers.ts';

const APP = 'lovable-reviewer';
const VIEWER = 'svassaux';
const appCfg = { ...cfg, lovable: true, reviewerApp: APP };

/** A held pull request, CI green, with no Copilot request or review. */
function raw(): RawPullRequest {
  const s = held();
  return {
    id: s.id,
    number: s.number,
    state: 'OPEN',
    isDraft: s.draft,
    headRefOid: s.head,
    labels: { nodes: [{ name: LABEL }] },
    reviewRequests: { nodes: [] },
    reviews: { nodes: [] },
    gateReviews: { nodes: [] },
    reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
    timelineItems: {
      nodes: [{ __typename: 'LabeledEvent', createdAt: s.labeledAt!, label: { name: LABEL } }],
    },
    comments: { nodes: [] },
    commits: {
      nodes: [{
        commit: {
          oid: HEAD,
          statusCheckRollup: {
            contexts: {
              nodes: GREEN.map((c) => ({
                __typename: 'StatusContext',
                context: c.name,
                state: 'SUCCESS',
                description: null,
                createdAt: c.at,
              })),
            },
          },
        },
      }],
    },
  };
}

function withReview(login = APP, body = `${LOVABLE_MARK} -->\nReviewed.`, typename = 'Bot'): RawPullRequest {
  const pr = raw();
  pr.gateReviews = {
    nodes: [{ author: { __typename: typename, login }, body, submittedAt: ago(3), commit: { oid: HEAD } }],
  };
  return pr;
}

function withFailure(head = HEAD, typename = 'Bot', mark = APP_FAILED_MARK): RawPullRequest {
  const pr = raw();
  pr.comments = {
    nodes: [{
      id: 'failure-comment',
      author: { __typename: typename, login: APP },
      body: `${mark} head=${head} failure=credits -->\nNo credits left.`,
    }],
  };
  return pr;
}

/** Records every call; reads needed only by an in-process relay are deliberately unsupported. */
class FakeGitHub implements Api {
  readonly owner = VIEWER;
  readonly repo = 'demo';
  readonly calls: string[] = [];
  readonly labelBodies: unknown[] = [];
  readonly statuses: string[] = [];
  readonly statusDescriptions: string[] = [];
  readonly pr: RawPullRequest;

  constructor(pr: RawPullRequest) {
    this.pr = pr;
  }

  repoPath(path: string): string {
    return `/repos/${this.owner}/${this.repo}${path}`;
  }

  async graphql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    if (query === SNAPSHOT_QUERY) {
      assert.equal(variables['number'], this.pr.number);
      return { viewer: { login: VIEWER }, repository: { pullRequest: this.pr } } as T;
    }
    const name = /\{(\w+)\(input/.exec(query)?.[1];
    assert.ok(name, `Unexpected GraphQL query: ${query}`);
    this.calls.push(name);
    assert.ok(['convertPullRequestToDraft', 'markPullRequestReadyForReview', 'addComment', 'updateIssueComment'].includes(name));
    if (name === 'convertPullRequestToDraft') this.pr.isDraft = true;
    if (name === 'markPullRequestReadyForReview') this.pr.isDraft = false;
    return {} as T;
  }

  async rest<T>(method: string, path: string, body?: unknown): Promise<Response<T>> {
    const short = `${method} ${path.replace(this.repoPath(''), '')}`;
    this.calls.push(short);
    if (short === 'GET /copilot_internal/user') {
      return {
        status: 200,
        data: { quota_snapshots: { premium_interactions: { has_quota: false, remaining: 0 } } } as T,
      };
    }
    if (short === `POST /issues/${this.pr.number}/labels`) {
      this.labelBodies.push(body);
      const labels = (body as { labels: string[] }).labels;
      for (const name of labels) this.pr.labels.nodes.push({ name });
    } else if (short === `DELETE /issues/${this.pr.number}/labels/relay-review`) {
      const had = this.pr.labels.nodes.some((label) => label?.name === 'relay-review');
      this.pr.labels.nodes = this.pr.labels.nodes.filter((label) => label?.name !== 'relay-review');
      if (!had) return { status: 404, data: null as T };
    } else if (short === `DELETE /issues/${this.pr.number}/labels/${LABEL}`) {
      this.pr.labels.nodes = this.pr.labels.nodes.filter((label) => label?.name !== LABEL);
    } else if (short === `GET /pulls/${this.pr.number}`) {
      return { status: 200, data: { body: this.pr.body ?? '', head: { sha: this.pr.headRefOid } } as T };
    } else if (short === `PATCH /pulls/${this.pr.number}`) {
      this.pr.body = (body as { body: string }).body;
    } else if (short === `POST /statuses/${HEAD}`) {
      this.statuses.push((body as { state: string }).state);
      this.statusDescriptions.push((body as { description: string }).description);
    } else {
      assert.ok(
        short === `PATCH /actions/variables/MERGE_GATE_AWAIT_${this.pr.number}` ||
        short === `DELETE /actions/variables/MERGE_GATE_AWAIT_${this.pr.number}`,
        `Unexpected REST call: ${short}`,
      );
    }
    return { status: 200, data: null as T };
  }
}

describe('reviewer app', () => {
  it('counts the marked GraphQL app review only when the app is configured', () => {
    const pr = withReview();
    assert.deepEqual(parseSnapshot(pr, VIEWER, APP).lovableReview, { commit: HEAD, submittedAt: ago(3) });
    assert.equal(parseSnapshot(pr, VIEWER, '').lovableReview, null);
  });

  it('does not count a person whose login is the app slug', () => {
    assert.equal(parseSnapshot(withReview(APP, undefined, 'User'), VIEWER, APP).lovableReview, null);
  });

  it('does not count an app review without the mark', () => {
    assert.equal(parseSnapshot(withReview(APP, 'Reviewed.'), VIEWER, APP).lovableReview, null);
  });

  it('does not count a review a person asked the app for: it replaces no review', () => {
    assert.equal(parseSnapshot(withReview(APP, `${ASKED_MARK} head=${HEAD} -->\nReviewed.`), VIEWER, APP).lovableReview, null);
  });

  it('does not read an asked review’s failure as the stand-in’s', () => {
    assert.equal(parseSnapshot(withFailure(HEAD, 'Bot', ASKED_FAILED_MARK), VIEWER, APP).appFailure, null);
  });

  it('does not count someone else’s marked review', () => {
    assert.equal(parseSnapshot(withReview('someone-else'), VIEWER, APP).lovableReview, null);
  });

  it('reads the app’s marked failure comment for the current head', () => {
    assert.equal(parseSnapshot(withFailure(), VIEWER, APP).appFailure, 'credits');
  });

  it('does not count an app failure comment for another head', () => {
    const head = HEAD === 'a'.repeat(40) ? 'b'.repeat(40) : 'a'.repeat(40);
    assert.equal(parseSnapshot(withFailure(head), VIEWER, APP).appFailure, null);
  });

  it('does not count a failure comment from a person whose login is the app slug', () => {
    assert.equal(parseSnapshot(withFailure(HEAD, 'User'), VIEWER, APP).appFailure, null);
  });

  it('does not count an app failure comment when the app is not configured', () => {
    assert.equal(parseSnapshot(withFailure(), VIEWER, '').appFailure, null);
  });

  it('hands a held PR to the app when Copilot has no quota, without an in-process relay', async () => {
    const gh = new FakeGitHub(raw());
    const line = await gatePullRequest(gh, gh.pr.number, appCfg, '', { now: NOW, registerWaitS: 0 });

    assert.ok(gh.calls.includes('GET /copilot_internal/user'));
    assert.ok(gh.calls.includes(`POST /issues/${gh.pr.number}/labels`));
    assert.deepEqual(gh.labelBodies, [{ labels: ['relay-review'] }]);
    const off = gh.calls.indexOf(`DELETE /issues/${gh.pr.number}/labels/relay-review`);
    assert.ok(off >= 0 && off < gh.calls.indexOf(`POST /issues/${gh.pr.number}/labels`), 'off before on: every hand-over is a webhook');
    assert.ok(!line.includes('en échec'), 'a label not there to take off is no failure');
    assert.equal(gh.calls.includes('markPullRequestReadyForReview'), false);
    assert.equal(gh.pr.isDraft, true);
    assert.ok(gh.pr.labels.nodes.some((label) => label?.name === LABEL));
    assert.ok(line.endsWith('relecture confiée à lovable-reviewer'));
  });

  it('opens a held PR unreviewed when Copilot has no quota and the app failed on this head', async () => {
    const gh = new FakeGitHub(withFailure());
    const line = await gatePullRequest(gh, gh.pr.number, appCfg, '', { now: NOW, registerWaitS: 0 });

    assert.ok(gh.calls.includes('GET /copilot_internal/user'));
    assert.equal(gh.calls.includes(`POST /issues/${gh.pr.number}/labels`), false);
    assert.deepEqual(gh.labelBodies, []);
    assert.ok(gh.calls.includes('markPullRequestReadyForReview'));
    assert.equal(gh.pr.isDraft, false);
    assert.equal(gh.pr.labels.nodes.some((label) => label?.name === LABEL), false);
    assert.ok(gh.calls.includes('addComment'));
    assert.deepEqual(gh.statuses, ['failure']);
    assert.equal(gh.statusDescriptions.length, 1);
    assert.match(gh.statusDescriptions[0]!, /ni par Lovable/);
    assert.equal(line.includes('relecture confiée'), false);
  });

  it('hands a later version to the app too: its review of an earlier head is not this one’s', async () => {
    const pr = withReview();
    pr.gateReviews!.nodes[0]!.commit = { oid: 'b'.repeat(40) };
    // Left by the earlier version's hand-over: taken off first, so that adding it again is an event naming this head.
    pr.labels.nodes.push({ name: 'relay-review' });
    const gh = new FakeGitHub(pr);
    const line = await gatePullRequest(gh, gh.pr.number, appCfg, '', { now: NOW, registerWaitS: 0 });

    const removed = gh.calls.indexOf(`DELETE /issues/${gh.pr.number}/labels/relay-review`);
    assert.ok(removed >= 0 && removed < gh.calls.indexOf(`POST /issues/${gh.pr.number}/labels`), 'taken off before it is added');
    assert.ok(gh.pr.labels.nodes.some((label) => label?.name === 'relay-review'));
    assert.deepEqual(gh.labelBodies, [{ labels: ['relay-review'] }]);
    assert.equal(gh.pr.isDraft, true);
    assert.equal(gh.calls.includes('addComment'), false, 'no note: the review is coming');
    assert.ok(line.endsWith('relecture confiée à lovable-reviewer'));
  });

  it('opens a later version the app failed on in success, with a note naming both reasons, no label', async () => {
    const pr = withFailure();
    pr.gateReviews = { nodes: [{ author: { __typename: 'Bot', login: APP }, body: `${LOVABLE_MARK} -->\nReviewed.`, submittedAt: ago(30), commit: { oid: 'b'.repeat(40) } }] };
    const gh = new FakeGitHub(pr);
    await gatePullRequest(gh, gh.pr.number, appCfg, '', { now: NOW, registerWaitS: 0 });

    assert.deepEqual(gh.labelBodies, []);
    assert.equal(gh.pr.isDraft, false);
    assert.deepEqual(gh.statuses, ['success']);
    assert.match(gh.statusDescriptions[0]!, /relue sur une version précédente, celle-ci ni par Copilot ni par Lovable/);
    assert.ok(gh.calls.includes('addComment'));
  });

  it('opens a PR already reviewed by the app, without posting a label', async () => {
    const gh = new FakeGitHub(withReview());
    const line = await gatePullRequest(gh, gh.pr.number, appCfg, '', { now: NOW, registerWaitS: 0 });

    assert.ok(gh.calls.includes('markPullRequestReadyForReview'));
    assert.equal(gh.pr.isDraft, false);
    assert.deepEqual(gh.labelBodies, []);
    assert.equal(gh.calls.includes(`POST /issues/${gh.pr.number}/labels`), false);
    assert.equal(gh.calls.includes('addComment'), false);
    assert.deepEqual(gh.statuses, ['success']);
    assert.match(line, /revue done/);
    assert.equal(line.includes('relecture confiée'), false);
  });
});
