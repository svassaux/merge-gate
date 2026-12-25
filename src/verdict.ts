import {
  CODEX_TIMEOUT_MIN,
  CONTEXT,
  COPILOT_LOGIN,
  COPILOT_TIMEOUT_MIN,
  COPILOT_WORKFLOW,
  RULESET_GRACE_MIN,
  type Check,
  type CodexFailure,
  type Config,
  type Quota,
  type Snapshot,
  type Unreviewed,
} from './model.ts';

export interface Ci {
  state: 'green' | 'pending' | 'red';
  failing: string[];
  pending: string[];
  /** A pending commit status, such as a deployment's: no workflow event announces its end. */
  statusPending: boolean;
}

export type Reviewer = 'copilot' | 'codex' | 'lovable' | 'local';

export type Review =
  /**
   * This head is reviewed: Copilot's review, or Codex's in its place (Lovable's, before Codex). With `missed`, a
   * push after the pull request's first review that neither Copilot nor Codex could review (`codex`: why Codex
   * failed on it): the earlier versions' review stands. By `local`, always with `missed`: neither could review
   * this head, and Claude confirmed a local review of it.
   */
  | { kind: 'done'; by: Reviewer; missed?: Unreviewed; codex?: CodexFailure | null }
  /** Copilot's review is due and nobody asked for it. `codex`: Codex already failed on this head. */
  | { kind: 'due'; codex?: CodexFailure }
  /** Copilot is queued. */
  | { kind: 'waiting' }
  /** `first-review: ruleset` — the ruleset still has time to request the first review. */
  | { kind: 'grace' }
  /**
   * Copilot cannot review this head, nor can Codex when `codex` is set. No version before it was reviewed: the
   * gate marks the pull request ready without a review, its status in failure, so that a branch protection
   * requiring it refuses the merge, until a local review of it is confirmed. `later`: an earlier version was, and
   * where Codex cannot review this one either, decide() keeps that earlier review (`done` with `missed`).
   */
  | { kind: 'unreviewed'; reason: Unreviewed; codex: CodexFailure | null; later?: boolean }
  /**
   * Copilot cannot review this head and Codex is to be asked, once the CI is not red and no thread is open:
   * every version, the first and each one pushed after (owner's rule, 2026-12-21).
   */
  | { kind: 'codex'; reason: Unreviewed }
  /** Codex was asked for this head and has not answered. */
  | { kind: 'codex-asked'; reason: Unreviewed };

export interface Status {
  state: 'pending' | 'success' | 'failure';
  description: string;
}

export interface Plan {
  kind: 'closed' | 'work-draft' | 'hold' | 'open';
  label: 'add' | 'remove' | null;
  draft: 'to-draft' | 'to-ready' | null;
  request: boolean;
  /** Ask Codex for a review of this head, and why Copilot gives none. */
  askCodex: Unreviewed | null;
  status: Status | null;
  /** Record that this head goes without a review, and why; `later` when an earlier version was reviewed. */
  note: { reason: Unreviewed; codex: CodexFailure | null; later: boolean } | null;
  /** Where the review stands once the quota is read: what the gate acts on. */
  review: Review;
  /**
   * Keep the variable that wakes the scheduled sweep. Neither Copilot's review nor Codex's raises an event the
   * gate can run on, and neither does a commit status such as a deployment's.
   */
  awaiting: boolean;
}

export const REASONS: Record<Unreviewed, string> = {
  quota: 'crédits Copilot épuisés',
  overage: 'crédits Copilot inclus épuisés, dépassement payant évité',
  refused: 'demande refusée par GitHub (crédits, dépôt ou compte non éligible)',
  ignored: 'demande ignorée par Copilot (quota ou panne)',
  timeout: `Copilot n’a pas rendu sa revue en ${COPILOT_TIMEOUT_MIN} min`,
};

export const CODEX_REASONS: Record<CodexFailure, string> = {
  limit: 'limite Codex de l’abonnement atteinte',
  refused: 'Codex non relié à ce dépôt',
  error: 'erreur de Codex',
  timeout: `Codex muet depuis ${CODEX_TIMEOUT_MIN} min`,
};

const NAMES: Record<Exclude<Reviewer, 'local'>, string> = { copilot: 'Copilot', codex: 'Codex', lovable: 'Lovable' };

/** A commit status description holds at most 140 characters. */
const DESCRIPTION_MAX = 140;

function excluded(c: Check, cfg: Config): boolean {
  return (
    c.workflow === cfg.ownWorkflow ||
    c.workflow === COPILOT_WORKFLOW ||
    c.name === COPILOT_LOGIN ||
    c.name.startsWith(CONTEXT) ||
    cfg.ignoreChecks.includes(c.name)
  );
}

/** How much a run says about the code: a result or a run in flight, then a cancelled run, then a stale one. */
const WEIGHT: Record<Check['state'], number> = { success: 2, failure: 2, pending: 2, cancelled: 1, ignored: 0 };

/**
 * The run of a check that speaks for it: the latest one, except that a cancelled run yields to any
 * non-cancelled run of the same check, whichever started later. A second batch of the same workflow
 * on one commit cancels the first (`cancel-in-progress`, or the gate's own draft conversion firing
 * `converted_to_draft` seconds after the push), and the cancelled jobs can carry the later
 * `startedAt`. Alone, or beside only stale runs, a cancelled run fails. Known limit: a run cancelled
 * by hand after an earlier pass of the same check leaves that pass standing — the rollup covers one
 * head commit, so the pass is of the same code.
 */
function speaking(a: Check | undefined, b: Check): Check {
  if (!a) return b;
  const weight = WEIGHT[b.state] - WEIGHT[a.state];
  if (weight !== 0) return weight > 0 ? b : a;
  return b.at > a.at ? b : a;
}

/** The CI verdict on the head, the gate's and Copilot's own checks left out. */
export function ciVerdict(checks: readonly Check[], cfg: Config): Ci {
  const latest = new Map<string, Check>();
  for (const c of checks) {
    if (excluded(c, cfg)) continue;
    const key = `${c.workflowId ?? c.workflow}\u0000${c.name}`;
    latest.set(key, speaking(latest.get(key), c));
  }
  const kept = [...latest.values()].filter((c) => c.state !== 'ignored');
  const failing = kept.filter((c) => c.state === 'failure' || c.state === 'cancelled').map((c) => c.name);
  const running = kept.filter((c) => c.state === 'pending');
  const pending = running.map((c) => c.name);
  for (const name of cfg.requiredChecks) {
    if (!kept.some((c) => c.name === name)) pending.push(name);
  }
  if (kept.length === 0 && cfg.requiredChecks.length === 0) pending.push('aucun check');
  const state = failing.length > 0 ? 'red' : pending.length > 0 ? 'pending' : 'green';
  return { state, failing, pending, statusPending: running.some((c) => c.workflow === '') };
}

function minutesSince(iso: string, now: Date): number {
  return (now.getTime() - Date.parse(iso)) / 60_000;
}

/** Who reviewed some version of the pull request: Copilot first, else whoever stood in for it. */
function reviewedBefore(s: Snapshot): Exclude<Reviewer, 'local'> | null {
  return s.copilotReviews.length > 0 ? 'copilot' : s.codexReview ? 'codex' : s.lovableReview ? 'lovable' : null;
}

/**
 * The head goes without Copilot's review: Codex is asked, whichever version it is, unless it failed on it
 * (decide()). Where it did, the pull request's first review takes a failure status until a local review is
 * confirmed (decide()), and a later push keeps the review its earlier versions had: the status stays a success,
 * a note saying which version went unread and why.
 */
export function withoutReview(s: Snapshot, reason: Unreviewed, codex: CodexFailure | null): Review {
  return reviewedBefore(s) ? { kind: 'unreviewed', reason, codex, later: true } : { kind: 'unreviewed', reason, codex };
}

/** Who reviewed this very head, if anyone. */
function reviewerOf(s: Snapshot): Exclude<Reviewer, 'local'> | null {
  if (s.copilotReviews.some((r) => r.commit === s.head)) return 'copilot';
  if (s.codexReview?.commit === s.head) return 'codex';
  return s.lovableReview?.commit === s.head ? 'lovable' : null;
}

/**
 * Where the head stands with its review. Copilot reviews every pushed version once (owner's rule, 2026-12-16):
 * a review is due while the head has none of its own, those answering threads included. Codex stands in for it.
 */
export function reviewState(s: Snapshot, cfg: Config, now: Date): Review {
  const by = reviewerOf(s);
  if (by) return { kind: 'done', by };
  // Returned above: a request still queued on a head already reviewed — a duplicate — holds nothing.
  const noted = s.note?.head === s.head ? s.note : null;
  const asked = s.codexRequest;
  const failure = asked ? (asked.failure ?? (minutesSince(asked.askedAt, now) >= CODEX_TIMEOUT_MIN ? 'timeout' : null)) : (noted?.codex ?? null);
  // Codex asked and not answered yet stands whatever else the pull request says — Copilot still queued past
  // its timeout, or a note.
  if (asked && !failure) return { kind: 'codex-asked', reason: asked.reason };
  if (s.copilotQueued) {
    const since = s.copilotRequestedAt ?? s.labeledAt;
    if (since && minutesSince(since, now) >= COPILOT_TIMEOUT_MIN) return withoutReview(s, 'timeout', failure);
    return { kind: 'waiting' };
  }
  // A later version's timeout holds while a request is stuck in the queue: once none is, this head is asked.
  const reason = noted?.reason ?? asked?.reason;
  if (reason && !(reason === 'timeout' && reviewedBefore(s))) return withoutReview(s, reason, failure);
  // The ruleset asks for the first review only, when the pull request leaves draft: later pushes are the gate's.
  if (cfg.firstReview === 'ruleset' && !reviewedBefore(s)) {
    if (!s.labeledAt || minutesSince(s.labeledAt, now) < RULESET_GRACE_MIN) return { kind: 'grace' };
  }
  return failure ? { kind: 'due', codex: failure } : { kind: 'due' };
}

/** The gate asks Copilot only when a review is due, no thread is open and the CI is not red. */
export function wantsRequest(s: Snapshot, ci: Ci, review: Review): boolean {
  return s.open && review.kind === 'due' && s.unresolvedThreads === 0 && ci.state !== 'red';
}

function clip(text: string): string {
  return text.length <= DESCRIPTION_MAX ? text : `${text.slice(0, DESCRIPTION_MAX - 1)}…`;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * What to do with the pull request. `quota` is read only when a request is wanted; `null` means unknown, and an
 * unknown quota never stops a request. A head Copilot cannot review goes to Codex, whichever version of the pull
 * request it is, and Copilot's paid overage is not spent.
 */
export function decide(s: Snapshot, ci: Ci, review: Review, quota: Quota | null): Plan {
  const nothing = { label: null, draft: null, request: false, askCodex: null, note: null, awaiting: false, review } as const;
  if (!s.open) return { kind: 'closed', ...nothing, status: null };
  if (s.draft && !s.labeled) {
    return {
      kind: 'work-draft',
      ...nothing,
      status: { state: 'pending', description: 'Brouillon de travail — passer la PR en prête pour la confier à la porte' },
    };
  }

  let r = review;
  let request = false;
  if (wantsRequest(s, ci, r)) {
    // A later version's timeout no longer holds once nothing is queued, but Codex's failure on this head still
    // stands: it is not asked again.
    const failed = r.kind === 'due' ? (r.codex ?? null) : null;
    if (quota?.exhausted) r = withoutReview(s, 'quota', failed);
    else if (quota?.overage) r = withoutReview(s, 'overage', failed);
    else {
      request = true;
      r = { kind: 'waiting' };
    }
  }
  // Codex has not tried this head yet: it reviews instead of the pull request opening unreviewed.
  if (r.kind === 'unreviewed' && r.codex === null) r = { kind: 'codex', reason: r.reason };
  // Neither could review this head, and a local review of this very head was confirmed. Only here, once both
  // had their turn: a confirmation never spares the head a review Copilot or Codex can still write.
  if (r.kind === 'unreviewed' && s.localReview) r = { kind: 'done', by: 'local', missed: r.reason, codex: r.codex };
  // A later version neither could review keeps the review an earlier one had.
  const before = reviewedBefore(s);
  if (r.kind === 'unreviewed' && before) r = { kind: 'done', by: before, missed: r.reason, codex: r.codex };
  const missed =
    r.kind === 'unreviewed'
      ? { reason: r.reason, codex: r.codex, later: false }
      : r.kind === 'done' && r.missed
        ? { reason: r.missed, codex: r.codex ?? null, later: before !== null }
        : null;
  const note =
    missed && (s.note?.head !== s.head || s.note.reason !== missed.reason || s.note.codex !== missed.codex || s.note.later !== missed.later) ? missed : null;

  if (ci.state === 'green' && s.unresolvedThreads === 0 && (r.kind === 'done' || r.kind === 'unreviewed')) {
    return {
      kind: 'open',
      label: s.labeled ? 'remove' : null,
      draft: s.draft ? 'to-ready' : null,
      request: false,
      askCodex: null,
      note,
      awaiting: false,
      review: r,
      // A head nobody reviewed is ready all the same — the gate never waits on Copilot for ever — but its
      // status says no until a local review of it is confirmed: before that, where branch protection requires
      // the status, only an administrator's override merges it.
      status:
        r.kind === 'unreviewed'
          ? {
              state: 'failure',
              description: clip(`NON relue par Copilot : ${REASONS[r.reason]}${r.codex ? ` · ni par Codex : ${CODEX_REASONS[r.codex]}` : ''}`),
            }
          : r.missed && r.by === 'local'
            ? { state: 'success', description: clip(`Prête — CI verte, aucun fil ouvert · relue en local par Claude (${REASONS[r.missed]})`) }
            : r.missed || r.by === 'local'
              ? {
                  state: 'success',
                  // Both reasons would pass the 140 characters: the note names them.
                  description: 'Prête — CI verte, aucun fil ouvert · relue sur une version précédente, celle-ci ni par Copilot ni par Codex',
                }
              : {
                  state: 'success',
                  description: `Prête — CI verte, relue par ${NAMES[r.by]}${r.by === 'copilot' ? '' : ' à la place de Copilot'}, aucun fil ouvert`,
                },
    };
  }

  const parts: string[] = [];
  let authorMustAct = false;
  if (ci.state === 'red') {
    authorMustAct = true;
    parts.push(`CI rouge : ${ci.failing.join(', ')}`);
  }
  if (s.unresolvedThreads > 0) {
    authorMustAct = true;
    parts.push(`${plural(s.unresolvedThreads, 'fil ouvert', 'fils ouverts')} à traiter`);
  }
  if (r.kind === 'waiting') parts.push(request ? 'revue Copilot demandée' : 'Copilot relit');
  if (r.kind === 'grace') parts.push('attend la revue Copilot du ruleset');
  if (r.kind === 'unreviewed') parts.push(`sans revue Copilot (${REASONS[r.reason]})`);
  // Asked in this very run when nothing is for the author to fix first.
  const askCodex = r.kind === 'codex' && !authorMustAct ? r.reason : null;
  if (r.kind === 'codex') parts.push(askCodex ? `Codex relit (${REASONS[r.reason]})` : `relecture Codex à venir (${REASONS[r.reason]})`);
  if (r.kind === 'codex-asked') parts.push(`Codex relit (${REASONS[r.reason]})`);
  if (ci.state === 'pending') parts.push(`CI en cours : ${ci.pending.join(', ')}`);
  return {
    kind: 'hold',
    label: s.labeled ? null : 'add',
    draft: s.draft ? null : 'to-draft',
    request,
    askCodex,
    note,
    review: r,
    awaiting:
      r.kind === 'waiting' ||
      r.kind === 'grace' ||
      r.kind === 'codex-asked' ||
      askCodex !== null ||
      (ci.state === 'pending' && ci.statusPending),
    status: { state: authorMustAct ? 'failure' : 'pending', description: clip(`Gardée en brouillon — ${parts.join(' · ')}`) },
  };
}
