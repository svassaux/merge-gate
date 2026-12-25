import type { Api } from './github.ts';
import { CODEX_READ, CODEX_RECEIPT, codexRefusal, codexState } from './codex.ts';
import {
  CODEX_ASK,
  CODEX_ASK_MARK,
  CODEX_LOGIN,
  CONTEXT,
  COPILOT_LOGIN,
  LABEL,
  LOCAL_MARK,
  LOVABLE_LOGIN,
  LOVABLE_MARK,
  NOTE_MARK,
  type Check,
  type CodexFailure,
  type CodexRequest,
  type Note,
  type Quota,
  type Snapshot,
  type Unreviewed,
} from './model.ts';

/** Everything the gate decides on, in one read. */
export const SNAPSHOT_QUERY = `query($owner:String!,$name:String!,$number:Int!){
  viewer{login}
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      id number state isDraft headRefOid body
      labels(first:50){nodes{name}}
      reviewRequests(first:30){nodes{requestedReviewer{__typename ... on Bot{login}}}}
      reviews(last:50,author:"${COPILOT_LOGIN}[bot]",states:[COMMENTED,APPROVED,CHANGES_REQUESTED]){nodes{submittedAt commit{oid} comments{totalCount}}}
      gateReviews:reviews(first:100,states:[COMMENTED]){nodes{author{__typename login} editor{login} body submittedAt commit{oid}}}
      lateGateReviews:reviews(last:100,states:[COMMENTED]){nodes{author{__typename login} editor{login} body submittedAt commit{oid}}}
      reviewThreads(first:100){pageInfo{hasNextPage endCursor} nodes{isResolved}}
      timelineItems(last:100,itemTypes:[REVIEW_REQUESTED_EVENT,LABELED_EVENT]){nodes{__typename
        ... on ReviewRequestedEvent{createdAt requestedReviewer{__typename ... on Bot{login}}}
        ... on LabeledEvent{createdAt label{name}}}}
      comments(last:100){nodes{id url body createdAt updatedAt editor{login} author{__typename login}}}
      commits(last:1){nodes{commit{oid statusCheckRollup{contexts(first:100){nodes{__typename
        ... on CheckRun{name status conclusion startedAt completedAt checkSuite{conclusion workflowRun{databaseId workflow{databaseId name}}}}
        ... on StatusContext{context state description createdAt}}}}}}}
    }
  }
}`;

const THREADS_QUERY = `query($owner:String!,$name:String!,$number:Int!,$after:String!){
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      reviewThreads(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{isResolved}}
    }
  }
}`;

const QUEUE_QUERY = `query($owner:String!,$name:String!,$number:Int!){
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      reviewRequests(first:30){nodes{requestedReviewer{__typename ... on Bot{login}}}}
      reviews(last:1,author:"${COPILOT_LOGIN}[bot]",states:[COMMENTED,APPROVED,CHANGES_REQUESTED]){totalCount nodes{commit{oid}}}
    }
  }
}`;

interface Page<T> {
  nodes: (T | null)[];
}
interface Threads extends Page<{ isResolved: boolean }> {
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
}
type Reviewer = { __typename: string; login?: string } | null;

type Context =
  | {
      __typename: 'CheckRun';
      name: string;
      status: string;
      conclusion: string | null;
      startedAt: string | null;
      completedAt: string | null;
      checkSuite: {
        /** Of the whole workflow run: `CANCELLED` whatever its jobs ended on. */
        conclusion: string | null;
        workflowRun: { databaseId: number | null; workflow: { databaseId?: number | null; name: string } | null } | null;
      } | null;
    }
  | { __typename: 'StatusContext'; context: string; state: string; description: string | null; createdAt: string };

interface Comment {
  id: string;
  url?: string;
  body: string;
  /** Absent from the fixtures recorded before the gate read them. */
  createdAt?: string;
  updatedAt?: string;
  editor?: { login: string } | null;
  author?: { __typename?: string; login: string } | null;
}

type GateReview = { author?: Comment['author']; editor?: Comment['editor']; body: string; submittedAt: string | null; commit: { oid: string } | null };

export interface RawPullRequest {
  id: string;
  number: number;
  state: string;
  isDraft: boolean;
  headRefOid: string;
  /** Absent from the fixtures recorded before the gate read it, as a comment's `url`. */
  body?: string;
  labels: Page<{ name: string }>;
  reviewRequests: Page<{ requestedReviewer: Reviewer }>;
  reviews: Page<{ submittedAt: string | null; commit: { oid: string } | null; comments: { totalCount: number } }>;
  /**
   * The first and the last hundred `COMMENTED` reviews, where Codex's and the former relay's are looked for.
   * Each answer to a thread is such a review: one is missed only on a pull request with more than two hundred
   * of them, where it sits past the first hundred and before the last. Absent from the fixtures recorded
   * before the gate read them.
   */
  gateReviews?: Page<GateReview>;
  lateGateReviews?: Page<GateReview>;
  reviewThreads: Threads;
  timelineItems: Page<{
    __typename: string;
    createdAt?: string;
    requestedReviewer?: Reviewer;
    label?: { name: string } | null;
  }>;
  comments: Page<Comment>;
  commits: Page<{ commit: { oid: string; statusCheckRollup: { contexts: Page<Context> } | null } }>;
}

const present = <T>(nodes: (T | null)[]): T[] => nodes.filter((n): n is T => n !== null);

/** A queued check sorts after every started one: it is the newest run of its name. */
const NOT_STARTED = '￿';

type CheckRun = Extract<Context, { __typename: 'CheckRun' }>;

const runId = (c: CheckRun) => c.checkSuite?.workflowRun?.databaseId ?? null;

/**
 * The workflow runs a later run of the same workflow replaced on this commit: cancelled, with a run of
 * the same workflow and a higher run id on this head. Same workflow means same workflow id (two files
 * can both be named `CI`); the name is used only when the id is missing. A second event on the same
 * head — the gate's own draft conversion, a `ready_for_review` — cancels the run in flight
 * (`cancel-in-progress`; a new push would move the head instead), and what that run left behind says
 * nothing about the code: jobs named
 * for a matrix it never expanded (`test`, where the next run has `test (1)`), an aggregator that
 * concluded `failure` for "a required job failed: cancelled". A cancelled run that is the latest of its
 * workflow is not here: nothing replaced it, and it still fails the head. Run ids grow with time.
 */
function supersededRuns(contexts: readonly Context[]): Set<number> {
  const newest = new Map<string, number>();
  const cancelled: { workflow: string; id: number }[] = [];
  for (const c of contexts) {
    if (c.__typename !== 'CheckRun') continue;
    const wf = c.checkSuite?.workflowRun?.workflow;
    const workflow = wf ? (wf.databaseId != null ? `#${wf.databaseId}` : wf.name) : undefined;
    const id = runId(c);
    if (!workflow || id === null) continue;
    newest.set(workflow, Math.max(newest.get(workflow) ?? 0, id));
    if (c.checkSuite?.conclusion === 'CANCELLED') cancelled.push({ workflow, id });
  }
  return new Set(cancelled.filter((r) => r.id < (newest.get(r.workflow) ?? 0)).map((r) => r.id));
}

function toCheck(c: Context, superseded: ReadonlySet<number>): Check {
  if (c.__typename === 'StatusContext') {
    const state =
      c.state === 'SUCCESS'
        ? 'success'
        : c.state === 'PENDING' || c.state === 'EXPECTED'
          ? 'pending'
          : // A superseded deployment (Railway reaps the first of two deploys of one commit) says nothing about the code.
            /cancel/i.test(c.description ?? '')
            ? 'ignored'
            : 'failure';
    return { workflow: '', name: c.context, state, at: c.createdAt };
  }
  const wf = c.checkSuite?.workflowRun?.workflow;
  const workflow = wf?.name ?? '';
  const of = wf?.databaseId != null ? { workflow, workflowId: wf.databaseId } : { workflow };
  const at = c.startedAt ?? c.completedAt ?? '';
  const id = runId(c);
  // The suite's own conclusion too: a re-run attempt keeps its run id, and must not be hidden with it.
  if (id !== null && superseded.has(id) && c.checkSuite?.conclusion === 'CANCELLED') return { ...of, name: c.name, state: 'ignored', at };
  if (c.status !== 'COMPLETED') return { ...of, name: c.name, state: 'pending', at: c.startedAt ?? NOT_STARTED };
  const state =
    c.conclusion === 'SUCCESS' || c.conclusion === 'NEUTRAL' || c.conclusion === 'SKIPPED'
      ? 'success'
      : c.conclusion === 'STALE'
        ? 'ignored'
        : c.conclusion === 'CANCELLED'
          ? 'cancelled'
          : 'failure';
  return { ...of, name: c.name, state, at };
}

/** `lovable=`: written before Codex took the relay's place; Codex has not tried that head. */
const NOTE_FIELDS = /head=([0-9a-f]{40}) reason=(quota|overage|refused|ignored|timeout)(?: lovable=[a-z]+)?(?: codex=(limit|refused|error|timeout))?(?: later=(1))?/;
const ASK_FIELDS = new RegExp(`^${CODEX_ASK}\\s+${CODEX_ASK_MARK} head=([0-9a-f]{40}) reason=(quota|overage|refused|ignored|timeout) -->\\s*$`);

/** The whole first line: one that only starts like the mark confirms nothing. */
const LOCAL_FIELDS = new RegExp(`^${LOCAL_MARK} head=([0-9a-f]{40}) -->[ \\t]*(?:\\r?\\n|$)`);

function toNote(comment: { id: string; body: string }): Note | null {
  if (!comment.body.startsWith(NOTE_MARK)) return null;
  const m = NOTE_FIELDS.exec(comment.body);
  return m?.[1] && m[2] ? { id: comment.id, head: m[1], reason: m[2] as Unreviewed, codex: (m[3] as CodexFailure | undefined) ?? null, later: m[4] === '1' } : null;
}

/** Codex's own words: anyone may write the same comment, and whoever has write access may edit Codex's. */
const isCodex = (c: { author?: Comment['author']; editor?: Comment['editor'] }) =>
  c.author?.__typename === 'Bot' && c.author.login === CODEX_LOGIN && (c.editor?.login ?? CODEX_LOGIN) === CODEX_LOGIN;

/** What Codex's summary says of its review of `head` (its first characters are enough), and since when. */
function codexSummary(comments: readonly Comment[], head: string): { status: string; at: string } | null {
  return (
    comments
      .filter(isCodex)
      .map((c) => ({ state: codexState(c.body), at: c.updatedAt ?? c.createdAt ?? '' }))
      .filter((c) => c.state?.commit?.startsWith(head))
      .map((c) => ({ status: c.state!.status, at: c.at }))
      .at(-1) ?? null
  );
}

/** Someone else calling Codex this long before the gate may still be the one a refusal answers. */
const STRANGER_MS = 10 * 60_000;

/**
 * The gate's request on `head`, the last when there are several, and Codex's refusal since. A refusal names no
 * commit nor whom it answers, so its words count only when written after the request, with nobody else's call to
 * Codex they could answer, and while Codex's summary does not show it at work on this head. They outrank the bare
 * `failed` of that summary, which says nothing of the limit.
 */
function codexRequest(comments: readonly Comment[], viewer: string, head: string): CodexRequest | null {
  const asked = comments
    .filter((c) => !!viewer && c.author?.login === viewer && (c.editor?.login ?? viewer) === viewer && c.createdAt)
    .map((c) => ({ at: c.createdAt as string, fields: ASK_FIELDS.exec(c.body) }))
    .filter((c) => c.fields?.[1] === head)
    .at(-1);
  if (!asked?.fields) return null;
  const summary = codexSummary(comments, head);
  const current = summary && summary.at >= asked.at ? summary.status : null;
  const strangers = comments
    .filter((c) => c.author?.login !== viewer && !isCodex(c) && /@codex\b/i.test(c.body) && c.createdAt)
    .map((c) => Date.parse(c.createdAt!))
    .filter((at) => at >= Date.parse(asked.at) - STRANGER_MS);
  const words =
    current === null || current === 'failed'
      ? comments
          .filter((c) => isCodex(c) && !codexState(c.body) && (c.createdAt ?? '') >= asked.at)
          .filter((c) => !strangers.some((at) => at <= Date.parse(c.createdAt!)))
          .map((c) => codexRefusal(c.body))
          .filter((f) => f !== null)
      : [];
  const failure = words.find((f) => f !== 'error') ?? words.at(-1) ?? (current === 'failed' ? 'error' : null);
  return { reason: asked.fields[2] as Unreviewed, askedAt: asked.at, failure };
}

/**
 * Codex's review of `head`, else its newest: a review whose threads hold what it found, or a comment when it
 * found nothing. Only what opens with its receipt: an answer it writes in a thread is a review for GitHub too.
 * What it left on a version before its summary said that review failed is no whole review.
 */
function codexReview(reviews: readonly GateReview[], comments: readonly Comment[], head: string): Snapshot['codexReview'] {
  const found = reviews
    .filter((r) => isCodex(r) && r.body.startsWith(CODEX_RECEIPT) && r.commit && r.submittedAt)
    .map((r) => ({ commit: r.commit!.oid, submittedAt: r.submittedAt! }));
  for (const c of comments) {
    const read = isCodex(c) && c.body.startsWith(CODEX_RECEIPT) ? CODEX_READ.exec(c.body)?.[1] : undefined;
    if (read) found.push({ commit: head.startsWith(read) ? head : read, submittedAt: c.createdAt ?? '' });
  }
  found.sort((a, b) => a.submittedAt.localeCompare(b.submittedAt));
  const whole = found.filter((r) => {
    const summary = codexSummary(comments, r.commit);
    return summary?.status !== 'failed' || r.submittedAt > summary.at;
  });
  return whole.findLast((r) => r.commit === head) ?? whole.at(-1) ?? null;
}

const isCopilot = (r: Reviewer | undefined) => r?.__typename === 'Bot' && r.login === COPILOT_LOGIN;

/**
 * The pull request as the gate sees it. `unresolvedThreads` counts the first page; `readSnapshot` adds the rest.
 * A review of the former Lovable relay starts with LOVABLE_MARK, and was posted by `viewer`, the gate token's
 * owner, or by its app (GraphQL omits [bot]).
 * A note, a request to Codex, and the confirmation of a local review, count only when `viewer` wrote them:
 * anyone may comment on a public pull request.
 */
export function parseSnapshot(pr: RawPullRequest, viewer = ''): Snapshot {
  const timeline = present(pr.timelineItems.nodes);
  const latest = (times: (string | undefined)[]) => times.filter((t): t is string => !!t).sort().at(-1) ?? null;
  const commit = present(pr.commits.nodes)[0]?.commit;
  const contexts = present(commit?.statusCheckRollup?.contexts.nodes ?? []);
  const superseded = supersededRuns(contexts);
  const gate = contexts.find((c) => c.__typename === 'StatusContext' && c.context === CONTEXT);
  const comments = present(pr.comments.nodes);
  const notes = comments.filter((c) => !!viewer && c.author?.login === viewer).map(toNote).filter((n): n is Note => n !== null);
  // Anyone with write access may edit another's comment: an edit by someone else voids the confirmation.
  const local = comments.filter((c) => !!viewer && c.author?.login === viewer && (c.editor?.login ?? viewer) === viewer && LOCAL_FIELDS.exec(c.body)?.[1] === pr.headRefOid).at(-1);
  const reviews = present([...(pr.gateReviews?.nodes ?? []), ...(pr.lateGateReviews?.nodes ?? [])]);
  const relayed = reviews
    .filter(
      (r) =>
        ((!!viewer && r.author?.login === viewer) || (r.author?.__typename === 'Bot' && r.author.login === LOVABLE_LOGIN)) &&
        r.body.startsWith(LOVABLE_MARK) && r.commit && r.submittedAt,
    )
    .sort((a, b) => a.submittedAt!.localeCompare(b.submittedAt!));
  const lovable = relayed.find((r) => r.commit!.oid === pr.headRefOid) ?? relayed.at(-1);
  return {
    id: pr.id,
    number: pr.number,
    open: pr.state === 'OPEN',
    draft: pr.isDraft,
    head: pr.headRefOid,
    labeled: present(pr.labels.nodes).some((l) => l.name === LABEL),
    labeledAt: latest(timeline.filter((t) => t.__typename === 'LabeledEvent' && t.label?.name === LABEL).map((t) => t.createdAt)),
    copilotQueued: present(pr.reviewRequests.nodes).some((r) => isCopilot(r.requestedReviewer)),
    copilotRequestedAt: latest(
      timeline.filter((t) => t.__typename === 'ReviewRequestedEvent' && isCopilot(t.requestedReviewer)).map((t) => t.createdAt),
    ),
    copilotReviews: present(pr.reviews.nodes)
      .filter((r) => r.submittedAt && r.commit)
      .map((r) => ({ commit: r.commit!.oid, submittedAt: r.submittedAt!, comments: r.comments.totalCount }))
      .sort((a, b) => a.submittedAt.localeCompare(b.submittedAt)),
    codexReview: codexReview(reviews, comments, pr.headRefOid),
    codexRequest: codexRequest(comments, viewer, pr.headRefOid),
    lovableReview: lovable ? { commit: lovable.commit!.oid, submittedAt: lovable.submittedAt! } : null,
    localReview: local ? { url: local.url ?? '' } : null,
    body: pr.body ?? '',
    unresolvedThreads: present(pr.reviewThreads.nodes).filter((t) => !t.isResolved).length,
    checks: contexts.map((c) => toCheck(c, superseded)),
    gateStatus:
      gate?.__typename === 'StatusContext' ? { state: gate.state.toLowerCase(), description: gate.description ?? '', at: gate.createdAt } : null,
    note: notes.at(-1) ?? null,
  };
}

export async function readSnapshot(gh: Api, number: number): Promise<Snapshot | null> {
  const vars = { owner: gh.owner, name: gh.repo, number };
  const data = await gh.graphql<{ viewer?: { login: string }; repository: { pullRequest: RawPullRequest | null } }>(SNAPSHOT_QUERY, vars);
  const pr = data.repository.pullRequest;
  if (!pr) return null;
  const snapshot = parseSnapshot(pr, data.viewer?.login);
  let page = pr.reviewThreads.pageInfo;
  while (page.hasNextPage && page.endCursor) {
    const more = await gh.graphql<{ repository: { pullRequest: { reviewThreads: Threads } } }>(THREADS_QUERY, {
      ...vars,
      after: page.endCursor,
    });
    const threads = more.repository.pullRequest.reviewThreads;
    snapshot.unresolvedThreads += present(threads.nodes).filter((t) => !t.isResolved).length;
    page = threads.pageInfo;
  }
  return snapshot;
}

/** Copilot's queue on the pull request, the number of its reviews, and the head its last review names. */
export async function readQueue(gh: Api, number: number): Promise<{ queued: boolean; reviews: number; lastCommit: string | null }> {
  const data = await gh.graphql<{
    repository: { pullRequest: { reviewRequests: Page<{ requestedReviewer: Reviewer }>; reviews: Page<{ commit: { oid: string } | null }> & { totalCount: number } } };
  }>(QUEUE_QUERY, { owner: gh.owner, name: gh.repo, number });
  const pr = data.repository.pullRequest;
  return {
    queued: present(pr.reviewRequests.nodes).some((r) => isCopilot(r.requestedReviewer)),
    reviews: pr.reviews.totalCount,
    lastCommit: present(pr.reviews.nodes ?? []).at(-1)?.commit?.oid ?? null,
  };
}

interface RawQuota {
  quota_reset_date_utc?: string;
  quota_reset_date?: string;
  quota_snapshots?: {
    premium_interactions?: {
      has_quota?: boolean;
      remaining?: number;
      unlimited?: boolean;
      overage_permitted?: boolean;
      overage_count?: number;
      overage_entitlement?: number;
    };
  };
}

/**
 * The token owner's Copilot premium-request quota. The endpoint is undocumented: an answer it does not
 * give, or gives in another shape, reads as unknown — and an unknown quota never stops a request. The
 * one exception is permission to overspend, read below as a strict yes/no: not a yes means no.
 */
export function parseQuota(raw: RawQuota): Quota | null {
  const q = raw.quota_snapshots?.premium_interactions;
  if (!q || (q.has_quota === undefined && q.remaining === undefined)) return null;
  const remaining = typeof q.remaining === 'number' ? q.remaining : null;
  // `remaining` counts the INCLUDED entitlement and goes negative past it, which is not the same as
  // out of credits: where overage is permitted, GitHub bills against a second allowance, and Copilot
  // is expected to keep answering. What was measured on 2026-10-03, in order: Copilot reviewed head
  // `dfb9c04` of loudwear #18 at 16:59:16Z; the branch was force-pushed to `04944ce` at 17:01:58Z;
  // the gate wrote "crédits Copilot épuisés" on that new head, on `remaining <= 0` alone, and its
  // log line for that run reads `quota -422` (17:04:02Z, the time of the line); at 17:10:58Z this
  // endpoint answered `remaining: -422`, `overage_permitted: true`, `overage_count: 421` against an
  // `overage_entitlement` of 4000; and a later run logged `quota -422` again at 17:18:03Z, on
  // `07ec8e9`. The two log lines bracket the full payload at the same `remaining`. The quota AT
  // 16:59:16Z, when the review was served, is the one moment nothing recorded — so whether that
  // review was billed to the overage is not established. What the readings do establish is the
  // arithmetic: the second allowance was open and a tenth spent while the gate was calling the
  // credits gone, so `remaining <= 0` read as exhausted opens pull requests unreviewed from the
  // moment the entitlement runs out until the monthly reset.
  //
  // The silence of 2026-09-30 fits this reading rather than contradicting it. A note dated that day
  // in this workspace's GitHub skill — not versioned, so it cannot be re-read at a commit — records
  // `remaining: -4171` against a 7000 entitlement, `overage_permitted: true`, and every request going
  // silent. If the overage cap was 4000 that day too (unmeasured), then −4171 is PAST it, and the
  // reading below calls that day exhausted — which is what the silence showed. Where it would still
  // ask into silence, the other paths catch it: the request is dropped within 20 s, or the review
  // never comes, and both open the pull request unreviewed.
  const spent = q.has_quota === false || (remaining !== null && remaining <= 0);
  // Permission and room are read differently, on purpose. Room that the answer does not size reads
  // as unknown, and an unknown quota never stops a request — the same rule as the shape check above.
  // Permission is a yes/no, so anything that is not the boolean `true` is not a yes: inventing it
  // from another shape would make the gate wait 20 s for a review it cannot get, on every head where
  // one is due, from the moment the entitlement is spent. A cap of 0 therefore reads as no room;
  // whether the endpoint uses 0 for an uncapped overage is unmeasured.
  const permitted = q.overage_permitted === true;
  const overageRemaining =
    permitted && typeof q.overage_entitlement === 'number' && typeof q.overage_count === 'number'
      ? q.overage_entitlement - q.overage_count
      : null;
  const room = permitted && (overageRemaining === null || overageRemaining > 0);
  const exhausted = !q.unlimited && spent && !room;
  return {
    exhausted,
    overage: !q.unlimited && spent && room,
    remaining,
    overageRemaining,
    resetAt: raw.quota_reset_date_utc ?? raw.quota_reset_date ?? null,
  };
}

export async function readQuota(gh: Api): Promise<Quota | null> {
  try {
    const res = await gh.rest<RawQuota>('GET', '/copilot_internal/user');
    return res.status === 200 && res.data ? parseQuota(res.data) : null;
  } catch {
    return null;
  }
}
