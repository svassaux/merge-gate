import { HttpError, sleep, type Api, type Response } from './github.ts';
import { withHeader } from './header.ts';
import {
  AWAIT_PREFIX,
  CONTEXT,
  HEADER_CLOSE,
  HEADER_OPEN,
  LABEL,
  NOTE_MARK,
  REGISTER_WAIT_S,
  type Config,
  type LovableFailure,
  type Quota,
  type ReviewEffort,
  type Snapshot,
  type Unreviewed,
} from './model.ts';
import type { Relay } from './relay.ts';
import { reviewWithLovable, type LovableOutcome, type ReviewOptions } from './review.ts';
import { RELAY_LABEL } from './reviewer.ts';
import { readQueue, readQuota, readSnapshot } from './snapshot.ts';
import { ciVerdict, decide, LOVABLE_REASONS, REASONS, reviewState, wantsLovable, wantsRequest, withoutReview, type Plan, type Status } from './verdict.ts';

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

export function noteBody(head: string, reason: Unreviewed, quota: Quota | null, lovable: LovableFailure | null = null, later = false): string {
  const reset = (reason === 'quota' || reason === 'overage') && quota?.resetAt ? ` (remise à zéro le ${quota.resetAt.slice(0, 10)})` : '';
  if (later) {
    // `lovable=` says the relay failed on this head too, read back by the next run: it does not try again.
    return [
      `${NOTE_MARK} head=${head} reason=${reason}${lovable ? ` lovable=${lovable}` : ''} later=1 -->`,
      `**Pas de revue Copilot sur \`${head.slice(0, 7)}\`** : ${REASONS[reason]}${reset}.`,
      ...(lovable ? ['', `**Ni de relecture Lovable** : ${LOVABLE_REASONS[lovable]}.`] : []),
      '',
      lovable
        ? 'Le relais Lovable relit chaque version que Copilot ne peut pas relire ; il n’a pas pu relire celle-ci. Une version précédente de cette PR a été relue : celle-ci ne bloque pas la PR, merge-gate passe en succès dès que la CI est verte et qu’aucun fil n’est ouvert.'
        : 'Une version précédente de cette PR a été relue : celle-ci ne bloque pas la PR, merge-gate passe en succès dès que la CI est verte et qu’aucun fil n’est ouvert. Aucun relais Lovable n’est branché sur ce dépôt pour la relire à la place de Copilot.',
      '',
      lovable
        ? 'Un nouveau commit relance la tentative de revue, sauf quand une demande Copilot reste en file sans réponse : seul le relais Lovable retente alors.'
        : 'Un nouveau commit relance la demande de revue, sauf quand une demande Copilot reste en file sans réponse.',
    ].join('\n');
  }
  return [
    `${NOTE_MARK} head=${head} reason=${reason}${lovable ? ` lovable=${lovable}` : ''} -->`,
    `**Pas de revue Copilot sur \`${head.slice(0, 7)}\`** : ${REASONS[reason]}${reset}.`,
    ...(lovable ? ['', `**Ni de relecture Lovable** : ${LOVABLE_REASONS[lovable]}.`] : []),
    '',
    'Dès que la CI est verte et qu’aucun fil n’est ouvert, la porte passe la PR en prête, mais avec son statut merge-gate en échec : là où la protection de branche exige ce statut, la fusion est refusée sans dérogation d’un administrateur. Une relecture locale de ce commit, confirmée par Claude dans un commentaire, fait passer ce statut en succès.',
    '',
    'Ce commit reste à relire. Un nouveau commit relance la tentative de revue, sauf quand une demande Copilot reste en file sans réponse : seul le relais Lovable, là où il est installé, retente alors.' +
      (reason === 'timeout' ? ' Si la revue Copilot arrive malgré tout, relancer le workflow merge-gate sur cette PR : rien de ce que fait Copilot ne réveille la porte.' : ''),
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
  const before = [...s.copilotReviews, ...(s.lovableReview ? [s.lovableReview] : [])].sort((a, b) => a.submittedAt.localeCompare(b.submittedAt)).at(-1);
  const what = before
    ? `ce qui a changé entre la version \`${before.commit.slice(0, 7)}\`, la dernière relue, et la version ${head}`
    : `toute la PR (version ${head}), dont aucune version n’a été relue par un robot`;
  const link = s.localReview?.url ? `[relecture locale confirmée par Claude](${s.localReview.url})` : 'relecture locale confirmée par Claude';
  return [
    HEADER_OPEN,
    local ? '> [!NOTE]' : '> [!WARNING]',
    `> **Non relu par Copilot${r.lovable ? ' ni par Lovable' : ''}** : ${what}.`,
    `> Pourquoi : ${REASONS[reason]}${r.lovable ? ` · ${LOVABLE_REASONS[r.lovable]}` : ''}.`,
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

/** `restamp`: write the status even when it reads the same, so that its time is now (the relay's lock). */
async function apply(gh: Api, s: Snapshot, plan: Plan, quota: Quota | null, runUrl: string, restamp = false): Promise<void> {
  try {
    // Holding: the label goes on before the draft, so a run that dies in between leaves a pull
    // request the gate still recognizes. Opening: ready first, then the label comes off.
    if (plan.label === 'add') await gh.rest('POST', gh.repoPath(`/issues/${s.number}/labels`), { labels: [LABEL] });
    if (plan.draft === 'to-draft') await gh.graphql(TO_DRAFT, { id: s.id });
    if (plan.draft === 'to-ready') await gh.graphql(TO_READY, { id: s.id });
    if (plan.label === 'remove') await gh.rest('DELETE', gh.repoPath(`/issues/${s.number}/labels/${LABEL}`));
    if (plan.note) {
      const body = noteBody(s.head, plan.note.reason, quota, plan.note.lovable, plan.note.later);
      if (s.note) await gh.graphql(EDIT_COMMENT, { id: s.note.id, body });
      else await gh.graphql(ADD_COMMENT, { id: s.id, body });
    }
    const current = s.gateStatus;
    if (plan.status && (restamp || current?.state !== plan.status.state || current.description !== plan.status.description)) {
      await setStatus(gh, s.head, plan.status, runUrl);
    }
    await syncAwait(gh, s, plan.awaiting);
    await syncHeader(gh, s, headerFor(s, plan));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // A run that only watches another run's review leaves the status alone even here: it is that review's
    // lock, and a failure written over it would let a later run start a second paid review meanwhile.
    if (plan.review.kind !== 'relaying') {
      await setStatus(gh, s.head, { state: 'failure', description: `La porte n’a pas pu agir : ${message}`.slice(0, 140) }, runUrl).catch(
        () => undefined,
      );
    }
    throw err;
  }
}

export interface Options {
  now?: Date;
  /** How long a request gets to reach Copilot's queue. */
  registerWaitS?: number;
  /** The Lovable relay, when the caller handed over its secrets: it reviews each version of a pull request Copilot cannot. */
  relay?: Relay;
  /** Passed to the relay's review: its clock, its log of each call, its limits. */
  review?: ReviewOptions;
  /**
   * Shared by the pull requests of one run: the relay reviews one of them at most, as a review takes
   * minutes and the job's timeout is 20. The others stay held and awaited for a later run.
   */
  relayTurn?: { taken: boolean };
}

/**
 * Read the pull request, decide, act. Returns the line the run logs. Where Copilot cannot review the head —
 * the pull request's first version or a later one — and the relay can, the run holds the pull request and has
 * the relay review it. Run in this job (`opts.relay`), the relay takes minutes, not seconds, and the run decides
 * again on what that review left: its threads, or the relay's failure. Handed to the reviewer app, the run ends
 * at the hand-over, and a later run decides on the app's review or failure.
 */
export async function gatePullRequest(gh: Api, number: number, cfg: Config, runUrl: string, opts: Options = {}): Promise<string> {
  let s = await readSnapshot(gh, number, cfg.reviewerApp);
  if (!s) return `#${number} — introuvable`;
  const now = opts.now ?? new Date();
  const lovable = cfg.lovable && (opts.relay !== undefined || cfg.reviewerApp !== '');
  const relayFree = !opts.relayTurn?.taken;
  let ci = ciVerdict(s.checks, cfg);
  const review = reviewState(s, cfg, now);
  let quota = wantsRequest(s, ci, review) ? await readQuota(gh) : null;
  let plan = decide(s, ci, review, quota, lovable, relayFree);
  let requested = '';
  const ask = async (snapshot: Snapshot, p: Plan): Promise<Plan> => {
    if (!p.request) return p;
    const failure = await requestCopilot(gh, snapshot, cfg.copilotEffort, opts.registerWaitS ?? REGISTER_WAIT_S);
    if (failure === 'queued') {
      requested = ' · Copilot déjà en file, rien de demandé';
      return p;
    }
    requested = failure === null ? ` · Copilot demandé (${cfg.copilotEffort})` : ` · demande ${failure.detail}`;
    const failed = snapshot.note?.head === snapshot.head ? snapshot.note.lovable : null;
    return failure === null ? p : decide(snapshot, ci, withoutReview(snapshot, failure.reason, failed), quota, lovable, relayFree);
  };
  plan = await ask(s, plan);
  let reviewed = '';
  const afterFailure = (snapshot: Snapshot, reason: Unreviewed, failure: LovableFailure): Plan => {
    const current = reviewState(snapshot, cfg, now);
    return decide(snapshot, ci, current.kind === 'done' ? current : withoutReview(snapshot, reason, failure), quota, lovable);
  };
  if (cfg.reviewerApp !== '' && wantsLovable(s, ci, plan)) {
    if (s.appFailure !== null) {
      plan = afterFailure(s, plan.review.reason, s.appFailure);
    } else {
      // The app reviews outside Actions and posts as its own bot; the gate only hands over
      // and holds the pull request until that review lands.
      await apply(gh, s, plan, quota, runUrl, true);
      let labelFailure = '';
      try {
        // Off then on: adding a label already there sends no webhook, and the app reviews only the head a
        // hand-over's webhook names, never a label left from an earlier version.
        const off = await gh.rest('DELETE', gh.repoPath(`/issues/${number}/labels/${encodeURIComponent(RELAY_LABEL)}`));
        if (off.status >= 300 && off.status !== 404) labelFailure = ` · retrait du label ${RELAY_LABEL} en échec : GitHub ${off.status}`;
        const res = await gh.rest('POST', gh.repoPath(`/issues/${number}/labels`), { labels: [RELAY_LABEL] });
        if (res.status >= 400) throw new Error(`GitHub : ${res.status}`);
      } catch (err) {
        labelFailure += ` · label ${RELAY_LABEL} en échec : ${err instanceof Error ? err.message : String(err)}`;
      }
      const facts = `CI ${ci.state} · ${s.unresolvedThreads} fil(s) · revue ${review.kind}${quota ? ` · quota ${quota.remaining ?? '?'}${quota.overageRemaining === null ? '' : ` (overage ${quota.overageRemaining})`}` : ''}`;
      return `#${number} ${s.head.slice(0, 7)} — ${facts}${requested} → ${plan.kind}${plan.status ? ` : ${plan.status.description}` : ''}${labelFailure} · relecture confiée à ${cfg.reviewerApp}`;
    }
  }
  if (opts.relay && relayFree && wantsLovable(s, ci, plan)) {
    if (opts.relayTurn) opts.relayTurn.taken = true;
    // Said before the minutes the review takes: the pull request is held, and the status names the
    // relay — written again even when it reads the same, as its time is what other runs judge it by.
    await apply(gh, s, plan, quota, runUrl, true);
    const reason = plan.review.reason;
    let outcome: LovableOutcome;
    try {
      outcome = await reviewWithLovable(gh, opts.relay, { number, head: s.head, why: REASONS[reason] }, opts.review);
    } catch (err) {
      // GitHub out, unreachable or throttling passes: the run fails, and once its status is past the
      // lock's 20 minutes the next run reviews again. Anything else — a review GitHub refuses, or a bug —
      // is decided on, or the pull request would stay held with a wake-up that starts the whole paid
      // review again, and again.
      if (err instanceof HttpError && err.transient) throw err;
      const message = err instanceof Error ? err.message : String(err);
      outcome = { kind: 'failed', failure: 'unavailable', threads: 0, line: `relecture Lovable en échec : ${message}` };
    }
    if (outcome.kind === 'moved') return `#${number} ${s.head.slice(0, 7)} — la tête a bougé pendant la relecture, rien n’est posté : le run de la nouvelle tête décidera`;
    reviewed = outcome.kind === 'copilot' ? ' · Copilot a relu pendant la relecture Lovable, rien n’est posté' : ` · ${outcome.line}`;
    // Minutes went by: the CI, the threads and the head may have moved. Decide on the pull request as it
    // is now, with what the review left — counted even when GitHub's read lags behind the post.
    const fresh = await readSnapshot(gh, number, cfg.reviewerApp);
    if (!fresh) return `#${number} — introuvable`;
    if (fresh.head !== s.head) return `#${number} ${s.head.slice(0, 7)} —${reviewed} · la tête a bougé depuis : son run décidera`;
    ci = ciVerdict(fresh.checks, cfg);
    if (outcome.kind === 'copilot') {
      // Copilot reviewed this very head during the relay's review (one of an earlier head leaves the relay
      // posting its own): decide on it now, not at the next sweep, counted even when GraphQL does not list it
      // yet (REST named its commit), the threads and CI not bypassed.
      const head = fresh.head;
      const seen = { commit: head, submittedAt: now.toISOString(), comments: 0 };
      s = fresh.copilotReviews.some((r) => r.commit === head) ? fresh : { ...fresh, copilotReviews: [...fresh.copilotReviews, seen] };
      plan = decide(s, ci, reviewState(s, cfg, now), quota, lovable);
    } else if (outcome.kind === 'reviewed') {
      s = {
        ...fresh,
        // Counted even when GraphQL does not list it yet; an earlier version's review is not this head's.
        lovableReview: fresh.lovableReview?.commit === fresh.head ? fresh.lovableReview : { commit: fresh.head, submittedAt: now.toISOString() },
        unresolvedThreads: Math.max(fresh.unresolvedThreads, outcome.threads),
      };
      plan = decide(s, ci, reviewState(s, cfg, now), quota, lovable);
    } else {
      // An interrupted review may have posted what it had found, as information. A Copilot review of this
      // head that landed meanwhile stands: no note says there was none. One of an earlier head makes this a
      // later version left unread.
      s = { ...fresh, unresolvedThreads: Math.max(fresh.unresolvedThreads, outcome.threads) };
      plan = afterFailure(s, reason, outcome.failure);
    }
  }
  await apply(gh, s, plan, quota, runUrl);
  const facts = `CI ${ci.state} · ${s.unresolvedThreads} fil(s) · revue ${review.kind}${quota ? ` · quota ${quota.remaining ?? '?'}${quota.overageRemaining === null ? '' : ` (overage ${quota.overageRemaining})`}` : ''}`;
  return `#${number} ${s.head.slice(0, 7)} — ${facts}${requested}${reviewed} → ${plan.kind}${plan.status ? ` : ${plan.status.description}` : ''}`;
}
