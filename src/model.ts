/** The label a pull request carries while the gate holds it: finalized, kept in draft until it may open. */
export const LABEL = 'merge-gate';
/** The one commit status the gate publishes on a pull request's head. */
export const CONTEXT = 'merge-gate';

export const COPILOT_LOGIN = 'copilot-pull-request-reviewer';
/**
 * The review efforts the request endpoint offers, as it spells them: its 422 for an unknown one listed
 * `adaptive, lite, balanced, max` on 2026-11-19. GitHub's own averages: $0.25 a review with Lite, $1.50
 * with Balanced, $10 with Max.
 */
export const REVIEW_EFFORTS = ['lite', 'balanced', 'max', 'adaptive'] as const;
export type ReviewEffort = (typeof REVIEW_EFFORTS)[number];
/** Each Copilot review runs as an Actions run of this dynamic workflow. */
export const COPILOT_WORKFLOW = 'Copilot';

/** Marks the comment that records a head going without a Copilot review. */
export const NOTE_MARK = '<!-- merge-gate:unreviewed';
/**
 * Opens the body of a review the Lovable relay wrote in Copilot's place, until 2026-12-25. None is written any
 * more: those already posted still stand for the version they read.
 */
export const LOVABLE_MARK = '<!-- merge-gate:lovable-review';
/** The app that posted those reviews, beside the gate token's owner. */
export const LOVABLE_LOGIN = 'lovable-reviewer';

/** The GitHub App of Codex, which reviews on the ChatGPT subscription of whoever asks it. GraphQL omits `[bot]`. */
export const CODEX_LOGIN = 'chatgpt-codex-connector';
/** What asks Codex for a review, in a comment of someone whose ChatGPT account is linked to GitHub. */
export const CODEX_ASK = '@codex review';
/** In the gate's own request, after CODEX_ASK: the head it asks for, and why Copilot does not review it. */
export const CODEX_ASK_MARK = '<!-- merge-gate:codex-asked';
/**
 * Opens the comment by which Claude confirms it reviewed a head locally: it lifts the failure of a head neither
 * Copilot nor Codex could review (owner's rule, 2026-12-25). Counted only from the gate token's owner.
 */
export const LOCAL_MARK = '<!-- merge-gate:local-review';
/** Around the block the gate keeps at the top of a pull request's description while no bot reviewed its head. */
export const HEADER_OPEN = '<!-- merge-gate:header -->';
export const HEADER_CLOSE = '<!-- /merge-gate:header -->';
/** One repository variable per pull request waiting on Copilot, on Codex or on a deployment's status; the scheduled sweep runs only while one exists. */
export const AWAIT_PREFIX = 'MERGE_GATE_AWAIT_';

/** A review queued this long without being submitted will not come: the gate opens without it, its status in failure. */
export const COPILOT_TIMEOUT_MIN = 20;
/** Codex silent this long after the gate asked it will not answer: the gate opens without it. It took 1 to 3 minutes on 2026-12-25. */
export const CODEX_TIMEOUT_MIN = 20;
/** With `first-review: ruleset`, how long the ruleset gets to request the first review itself. */
export const RULESET_GRACE_MIN = 5;
/** How long a request gets to show up in the review queue before the gate calls it ignored. */
export const REGISTER_WAIT_S = 20;

/**
 * `cancelled`: a run stopped before its end — a failure on its own, nothing once a non-cancelled run of the check exists.
 * `ignored`: says nothing about the code — a stale run, a deployment a second one superseded, or any job of a cancelled workflow
 *   run that a later run of that workflow replaced.
 */
export type CheckState = 'success' | 'failure' | 'pending' | 'ignored' | 'cancelled';

export interface Check {
  /** Workflow of an Actions check run; empty for a commit status or another app's check. */
  workflow: string;
  /** Tells apart two workflow files of the same name; absent when the rollup does not give it. */
  workflowId?: number;
  name: string;
  state: CheckState;
  /** Orders several runs of the same check: the latest one speaks. */
  at: string;
}

export interface CopilotReview {
  commit: string;
  submittedAt: string;
  /** Inline comments, i.e. the threads this review opened. */
  comments: number;
}

/**
 * Why Copilot does not review this head. `overage`: its included entitlement is spent and what remains is
 * the paid overage, which the gate leaves alone: Codex reviews instead.
 */
export type Unreviewed = 'quota' | 'overage' | 'refused' | 'ignored' | 'timeout';

/**
 * Why Codex gave no review either: the subscription's limit reached, Codex not set up for the repository or the
 * account that asks, an error on its side, or no answer in CODEX_TIMEOUT_MIN.
 */
export type CodexFailure = 'limit' | 'refused' | 'error' | 'timeout';

/** The gate's request to Codex on the current head, and what came of it when no review did. */
export interface CodexRequest {
  reason: Unreviewed;
  askedAt: string;
  /** What Codex answered instead of a review; null while it has not answered. */
  failure: Exclude<CodexFailure, 'timeout'> | null;
}

export interface Note {
  id: string;
  head: string;
  reason: Unreviewed;
  /** Set once Codex failed on this head: the gate opens the pull request without asking it again. */
  codex: CodexFailure | null;
  /**
   * A later push's note (`later=1`): earlier versions were reviewed, and neither Copilot nor Codex could review
   * this one: the status is a success.
   */
  later: boolean;
}

export interface Snapshot {
  id: string;
  number: number;
  open: boolean;
  draft: boolean;
  head: string;
  labeled: boolean;
  /** Latest time the gate's label was added: when the pull request was handed to the gate. */
  labeledAt: string | null;
  copilotQueued: boolean;
  copilotRequestedAt: string | null;
  /** Oldest first. */
  copilotReviews: CopilotReview[];
  /**
   * Codex's review, standing for Copilot's on the head it read: this head's, else the newest. `commit` is only the
   * start of the hash when Codex found nothing on an earlier head: its comment then names no more.
   */
  codexReview: { commit: string; submittedAt: string } | null;
  codexRequest: CodexRequest | null;
  /** A review the Lovable relay wrote before Codex took its place: this head's, else the newest. */
  lovableReview: { commit: string; submittedAt: string } | null;
  /** The comment confirming a local review of this very head; null when there is none. */
  localReview: { url: string } | null;
  /** The pull request's description, the gate's header included. */
  body: string;
  unresolvedThreads: number;
  checks: Check[];
  /** The gate's own status on the head, with when it was written: GitHub keeps the last one. */
  gateStatus: { state: string; description: string; at: string | null } | null;
  note: Note | null;
}

export interface Config {
  firstReview: 'gate' | 'ruleset';
  /** Named on every request the gate makes: a request that names none pays the account's default. */
  copilotEffort: ReviewEffort;
  requiredChecks: readonly string[];
  ignoreChecks: readonly string[];
  /** Name of the workflow running the gate, whose own checks never count. */
  ownWorkflow: string;
}

export interface Quota {
  exhausted: boolean;
  /**
   * The included entitlement is spent and only the paid overage is left: Copilot still answers, and each
   * review is billed. False when `exhausted`.
   */
  overage: boolean;
  /** Of the included entitlement. Negative past it, which is not the same as out of credits. */
  remaining: number | null;
  /**
   * Of the overage allowance GitHub keeps billing against once the entitlement is spent. `null` when
   * no overage is permitted, and when the answer permits one without sizing it. Negative when the
   * counter has gone past the cap, which token-based billing (`true` on the 2026-10-03 payload)
   * would allow — a single review costing more than the room that was left. Never observed.
   */
  overageRemaining: number | null;
  resetAt: string | null;
}
