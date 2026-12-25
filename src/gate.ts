import { HttpError, sleep, type Api, type Response } from './github.ts';
import { withHeader } from './header.ts';
import {
  AWAIT_PREFIX,
  CODEX_ASK,
  CODEX_ASK_MARK,
  CONTEXT,
  HEADER_CLOSE,
  HEADER_OPEN,
  LABEL,
  NOTE_MARK,
  REGISTER_WAIT_S,
  type CodexFailure,
  type Config,
  type Quota,
  type ReviewEffort,
  type Snapshot,
  type Unreviewed,
} from './model.ts';
import { readQueue, readQuota, readSnapshot } from './snapshot.ts';
import { ciVerdict, CODEX_REASONS, decide, REASONS, reviewState, wantsRequest, withoutReview, type Plan, type Status } from './verdict.ts';

const TO_DRAFT = `mutation($id:ID!){convertPullRequestToDraft(input:{pullRequestId:$id}){clientMutationId}}`;
const TO_READY = `mutation($id:ID!){markPullRequestReadyForReview(input:{pullRequestId:$id}){clientMutationId}}`;
const ADD_COMMENT = `mutation($id:ID!,$body:String!){addComment(input:{subjectId:$id,body:$body}){clientMutationId}}`;
const EDIT_COMMENT = `mutation($id:ID!,$body:String!){updateIssueComment(input:{id:$id,body:$body}){clientMutationId}}`;

interface RequestAnswer {
  message?: string;
  failure_reason?: string;
}

interface Failure {
  reason: Unreviewed;
  /** What the run's line says: the status and GitHub's reason, or that the queue never showed it. */
  detail: string;
}

/**
 * Ask Copilot at `effort`, then confirm the request reached its queue. The effort travels with each
 * request: one that names none pays the account's default, which GitHub turned to Balanced on
 * 2026-09-28 (69 of the 73 reviews Copilot left on the gated repositories from 1 to 19 November 2026
 * say "Review effort: Balanced").
 * Returns why the request yielded nothing, `null` once Copilot has it, or `'queued'` when Copilot's queue
 * already held a request and none was sent.
 */
async function requestCopilot(gh: Api, s: Snapshot, effort: ReviewEffort, waitS: number): Promise<Failure | 'queued' | null> {
  // Copilot's queue just before asking: a request already there is not doubled, and its count of reviews
  // (the snapshot lists only the last 50) tells a served request apart, with the head it names.
  const before = await readQueue(gh, s.number);
  if (before.queued) return 'queued';
  let res: Response<RequestAnswer | null>;
  try {
    res = await gh.rest<RequestAnswer | null>('POST', gh.repoPath(`/pulls/${s.number}/copilot-code-review`), { review_effort: effort });
  } catch (err) {
    // A client error (no credits, ineligible repository or actor) is GitHub's refusal: the pull
    // request opens unreviewed. An outage or a rate limit throws on, and the next run asks again.
    if (err instanceof HttpError && !err.transient) return { reason: 'refused', detail: `refusée, ${err.status}` };
    throw err;
  }
  if (res.status === 422 && res.data?.failure_reason === 'INVALID_REVIEW_EFFORT') {
    throw new Error(`copilot-effort « ${effort} » refusé par GitHub : ${res.data.message ?? ''}`);
  }
  // 201 accepted, 409 a request already pending — which stands for the gate's own only if Copilot's
  // queue shows it: a stale one would otherwise keep the pull request waiting with no timeout.
  if (res.status !== 201 && res.status !== 409) {
    return { reason: 'refused', detail: `refusée, ${res.status}${res.data?.failure_reason ? ` ${res.data.failure_reason}` : ''}` };
  }
  // It still has to show up in the queue: Copilot without credits used to take a request and drop
  // it without a trace — no queue entry, no event, no review.
  const deadline = Date.now() + waitS * 1_000;
  for (;;) {
    const q = await readQueue(gh, s.number);
    if (q.queued || (q.reviews > before.reviews && q.lastCommit === s.head)) return null;
    if (Date.now() >= deadline) return { reason: 'ignored', detail: res.status === 409 ? 'en attente hors file' : 'ignorée' };
    await sleep(4_000);
  }
}

/**
 * Ask Codex for a review of this head: a comment of the gate token's owner, whose ChatGPT subscription pays for
 * it. Read again just before, so that two runs side by side ask once, and a head pushed since is left to its own run.
 * Sent once: GitHub may take a comment without answering, and the run the sweep starts reads whether it did.
 */
async function requestCodex(gh: Api, s: Snapshot, reason: Unreviewed): Promise<void> {
  const fresh = await readSnapshot(gh, s.number);
  if (!fresh || fresh.head !== s.head || fresh.codexRequest) return;
  await gh.graphql(ADD_COMMENT, { id: s.id, body: `${CODEX_ASK}\n\n${CODEX_ASK_MARK} head=${s.head} reason=${reason} -->` }, true);
}

export function noteBody(head: string, reason: Unreviewed, quota: Quota | null, codex: CodexFailure | null, later = false): string {
  const reset = (reason === 'quota' || reason === 'overage') && quota?.resetAt ? ` (remise à zéro le ${quota.resetAt.slice(0, 10)})` : '';
  return [
    // `codex=` says Codex failed on this head too, read back by the next run: it does not ask again.
    `${NOTE_MARK} head=${head} reason=${reason}${codex ? ` codex=${codex}` : ''}${later ? ' later=1' : ''} -->`,
    `**Pas de revue Copilot sur \`${head.slice(0, 7)}\`** : ${REASONS[reason]}${reset}.`,
    ...(codex ? ['', `**Ni de relecture Codex** : ${CODEX_REASONS[codex]}.`] : []),
    '',
    later
      ? 'Une version précédente de cette PR a été relue : celle-ci ne bloque pas la PR, merge-gate passe en succès dès que la CI est verte et qu’aucun fil n’est ouvert.'
      : 'Dès que la CI est verte et qu’aucun fil n’est ouvert, la porte passe la PR en prête, mais avec son statut merge-gate en échec : là où la protection de branche exige ce statut, la fusion est refusée sans dérogation d’un administrateur. Une relecture locale de ce commit, confirmée par Claude dans un commentaire, fait passer ce statut en succès.',
    '',
    `Un nouveau commit relance la tentative de revue, sauf quand une demande Copilot reste en file sans réponse : seul Codex retente alors.${reason === 'timeout' ? ' Si la revue Copilot arrive malgré tout, relancer le workflow merge-gate sur cette PR : rien de ce que fait Copilot ne réveille la porte.' : ''}`,
  ].join('\n');
}

/**
 * What no bot reviewed on this head, for the top of the description; empty when a bot reviewed it or still may,
 * null when the gate has nothing to say (a closed pull request, a work draft).
 */
export function headerFor(s: Snapshot, plan: Plan): string | null {
  if (plan.kind === 'closed' || plan.kind === 'work-draft') return null;
  const r = plan.review;
  if (r.kind !== 'unreviewed' && r.kind !== 'done') return '';
  const reason = r.kind === 'unreviewed' ? r.reason : r.missed;
  if (!reason) return '';
  const local = r.kind === 'done' && r.by === 'local';
  const head = `\`${s.head.slice(0, 7)}\``;
  const before = [...s.copilotReviews, ...(s.codexReview ? [s.codexReview] : []), ...(s.lovableReview ? [s.lovableReview] : [])].sort((a, b) => a.submittedAt.localeCompare(b.submittedAt)).at(-1);
  const what = before
    ? `ce qui a changé entre la version \`${before.commit.slice(0, 7)}\`, la dernière relue, et la version ${head}`
    : `toute la PR (version ${head}), dont aucune version n’a été relue par un robot`;
  const link = s.localReview?.url ? `[relecture locale confirmée par Claude](${s.localReview.url})` : 'relecture locale confirmée par Claude';
  return [
    HEADER_OPEN,
    local ? '> [!NOTE]' : '> [!WARNING]',
    `> **Non relu par Copilot${r.codex ? ' ni par Codex' : ''}** : ${what}.`,
    `> Pourquoi : ${REASONS[reason]}${r.codex ? ` · ${CODEX_REASONS[r.codex]}` : ''}.`,
    local
      ? `> À la place : ${link} sur cette version.`
      : before
        ? '> Une version précédente ayant été relue, la fusion reste permise une fois la CI verte et les fils fermés.'
        : '> À ne pas fusionner tant que Claude n’a pas confirmé une relecture locale de cette version.',
    HEADER_CLOSE,
  ].join('\n');
}

/**
 * Keep the header at the top of the description. Read again just before the write, so that an edit made since the
 * snapshot is kept and a head pushed since gets no word on the one before. The header only informs: a write GitHub refuses never costs the pull request its verdict.
 */
async function syncHeader(gh: Api, s: Snapshot, header: string | null): Promise<void> {
  if (header === null) return;
  // GitHub gives back CRLF for a description edited on the site.
  const plain = (body: string) => body.replaceAll('\r\n', '\n').trimEnd();
  const same = (body: string) => plain(withHeader(body, header)) === plain(body);
  if (same(s.body)) return;
  try {
    const { status, data } = await gh.rest<{ body: string | null; head: { sha: string } } | null>('GET', gh.repoPath(`/pulls/${s.number}`));
    if (status !== 200 || !data) throw new Error(`lecture : ${status}`);
    if (data.head.sha !== s.head || same(data.body ?? '')) return;
    const res = await gh.rest('PATCH', gh.repoPath(`/pulls/${s.number}`), { body: withHeader(data.body ?? '', header) });
    if (res.status >= 400) throw new Error(`écriture : ${res.status}`);
  } catch (err) {
    console.log(`::warning title=merge-gate #${s.number}::En-tête de la PR non mis à jour : ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function setStatus(gh: Api, sha: string, status: Status, runUrl: string): Promise<void> {
  await gh.rest('POST', gh.repoPath(`/statuses/${sha}`), { ...status, context: CONTEXT, target_url: runUrl });
}

async function syncAwait(gh: Api, s: Snapshot, awaiting: boolean): Promise<void> {
  const name = `${AWAIT_PREFIX}${s.number}`;
  if (!awaiting) {
    await gh.rest('DELETE', gh.repoPath(`/actions/variables/${name}`));
    return;
  }
  const res = await gh.rest('PATCH', gh.repoPath(`/actions/variables/${name}`), { name, value: s.head });
  if (res.status === 404) await gh.rest('POST', gh.repoPath('/actions/variables'), { name, value: s.head });
}

async function apply(gh: Api, s: Snapshot, plan: Plan, quota: Quota | null, runUrl: string): Promise<void> {
  try {
    // Holding: the label goes on before the draft, so a run that dies in between leaves a pull
    // request the gate still recognizes. Opening: ready first, then the label comes off.
    if (plan.label === 'add') await gh.rest('POST', gh.repoPath(`/issues/${s.number}/labels`), { labels: [LABEL] });
    if (plan.draft === 'to-draft') await gh.graphql(TO_DRAFT, { id: s.id });
    if (plan.draft === 'to-ready') await gh.graphql(TO_READY, { id: s.id });
    if (plan.label === 'remove') await gh.rest('DELETE', gh.repoPath(`/issues/${s.number}/labels/${LABEL}`));
    if (plan.note) {
      const body = noteBody(s.head, plan.note.reason, quota, plan.note.codex, plan.note.later);
      if (s.note) await gh.graphql(EDIT_COMMENT, { id: s.note.id, body });
      else await gh.graphql(ADD_COMMENT, { id: s.id, body });
    }
    // Before what may fail: a pull request that waits always has the sweep to come back to it.
    if (plan.awaiting) await syncAwait(gh, s, true);
    if (plan.askCodex) await requestCodex(gh, s, plan.askCodex);
    const current = s.gateStatus;
    if (plan.status && (current?.state !== plan.status.state || current.description !== plan.status.description)) {
      await setStatus(gh, s.head, plan.status, runUrl);
    }
    if (!plan.awaiting) await syncAwait(gh, s, false);
    await syncHeader(gh, s, headerFor(s, plan));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await setStatus(gh, s.head, { state: 'failure', description: `La porte n’a pas pu agir : ${message}`.slice(0, 140) }, runUrl).catch(
      () => undefined,
    );
    throw err;
  }
}

export interface Options {
  now?: Date;
  /** How long a request gets to reach Copilot's queue. */
  registerWaitS?: number;
}

/**
 * Read the pull request, decide, act. Returns the line the run logs. Where Copilot cannot review the head — the
 * pull request's first version or a later one — the run asks Codex and holds the pull request; a later run,
 * woken by the app (wake.ts) or the sweep, decides on what Codex answered.
 */
export async function gatePullRequest(gh: Api, number: number, cfg: Config, runUrl: string, opts: Options = {}): Promise<string> {
  const s = await readSnapshot(gh, number);
  if (!s) return `#${number} — introuvable`;
  const ci = ciVerdict(s.checks, cfg);
  const review = reviewState(s, cfg, opts.now ?? new Date());
  const quota = wantsRequest(s, ci, review) ? await readQuota(gh) : null;
  let plan = decide(s, ci, review, quota);
  let requested = '';
  if (plan.request) {
    const failure = await requestCopilot(gh, s, cfg.copilotEffort, opts.registerWaitS ?? REGISTER_WAIT_S);
    if (failure === 'queued') requested = ' · Copilot déjà en file, rien de demandé';
    else if (failure === null) requested = ` · Copilot demandé (${cfg.copilotEffort})`;
    else {
      requested = ` · demande ${failure.detail}`;
      plan = decide(s, ci, withoutReview(s, failure.reason, review.kind === 'due' ? (review.codex ?? null) : null), quota);
    }
  }
  if (plan.askCodex) requested += ' · Codex demandé';
  await apply(gh, s, plan, quota, runUrl);
  const facts = `CI ${ci.state} · ${s.unresolvedThreads} fil(s) · revue ${review.kind}${quota ? ` · quota ${quota.remaining ?? '?'}${quota.overageRemaining === null ? '' : ` (overage ${quota.overageRemaining})`}` : ''}`;
  return `#${number} ${s.head.slice(0, 7)} — ${facts}${requested} → ${plan.kind}${plan.status ? ` : ${plan.status.description}` : ''}`;
}
