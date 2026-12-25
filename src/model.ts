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
 * Opens the body of a review the gate had the Lovable relay write: one per version the relay read, plus the
 * continuations of one that left files unread (same head); the gate counts the head's.
 */
export const LOVABLE_MARK = '<!-- merge-gate:lovable-review';
/**
 * The mark of a review a person asked the reviewer app for. Never LOVABLE_MARK: the gate reads that one as the
 * review of the head it read, in Copilot's place, and an asked review is an extra reading that replaces nothing.
 */
export const ASKED_MARK = '<!-- merge-gate:lovable-asked';
/** Marks the app's comment recording a relay failure on a head. */
export const APP_FAILED_MARK = '<!-- lovable-reviewer:failed';
/** The failure note of an asked review: never APP_FAILED_MARK, which the gate reads as the stand-in's failure. */
export const ASKED_FAILED_MARK = '<!-- lovable-reviewer:asked-failed';
/**
 * Opens the comment by which Claude confirms it reviewed a head locally: it lifts the failure of a head neither
 * Copilot nor the relay could review (owner's rule, 2026-12-25). Counted only from the gate token's owner.
 */
export const LOCAL_MARK = '<!-- merge-gate:local-review';
/** Around the block the gate keeps at the top of a pull request's description while no bot reviewed its head. */
export const HEADER_OPEN = '<!-- merge-gate:header -->';
export const HEADER_CLOSE = '<!-- /merge-gate:header -->';
/** The heading of the list of files no model read, which `unreadPaths` finds a review's unread files by. */
export const UNREAD_HEADING = '#### Non relus';

/**
 * The files a review of ours left unread, read back from its body: the list under UNREAD_HEADING, up to the
 * first line that is not one of its items (a list cut for GitHub's size limit ends on such a line).
 */
export function unreadPaths(body: string): string[] {
  return unreadList(body).paths;
}

/**
 * The same list, and whether it was cut: the review lists its unread files in path order, so the files the
 * cut left out all sort after the last one listed.
 */
export function unreadList(body: string): { paths: string[]; cut: boolean } {
  const lines = body.split('\n');
  const at = lines.findIndex((l) => l.startsWith(UNREAD_HEADING));
  const paths: string[] = [];
  for (const line of at < 0 ? [] : lines.slice(at + 1)) {
    const item = /^- `(.+)`$/s.exec(line)?.[1] ?? quoted(line);
    if (item === undefined) return { paths, cut: line.startsWith(`${LIST_CUT} `) };
    paths.push(item);
  }
  return { paths, cut: false };
}

/** What a review of ours leaves to the review of the next version. A list is null when its files are too many to name: any file may be one of them. */
export interface Left {
  /** The files no model read, and those whose diff GitHub did not give. */
  unread: readonly string[] | null;
  /**
   * The files of a finding that got no thread for want of a verdict, of a line in the diff, of room under the cap, or
   * of GitHub's agreement, and those a thread left open does not name though its defect is in what changed there.
   */
  unsettled: readonly string[] | null;
}

const LEFT_OPEN = '<!-- merge-gate:left ';
/** Characters each of the two lists takes at most. */
const LEFT_MAX = 4_000;

/**
 * `left` as a line no reader sees, the second of a review's body, right under its mark. It is read there and
 * nowhere else, so nothing a finding or a path holds passes for it.
 */
export function leftLine(left: Left): string {
  const json = (value: unknown) => JSON.stringify(value).replace(/[<>\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  const list = (paths: Left['unread']) => {
    const text = json(paths);
    return text.length <= LEFT_MAX ? text : 'null';
  };
  return `${LEFT_OPEN}{"unread":${list(left.unread)},"unsettled":${list(left.unsettled)}} -->`;
}

/** What `leftLine` wrote in a review's body; null when it holds no such line, as a review of an older gate. */
export function leftOf(body: string): Left | null {
  const line = body.split(/\r?\n/, 2)[1] ?? '';
  if (!line.startsWith(LEFT_OPEN) || !line.endsWith(' -->')) return null;
  const isList = (value: unknown) => value === null || (Array.isArray(value) && value.every((path) => typeof path === 'string'));
  try {
    const left = JSON.parse(line.slice(LEFT_OPEN.length, -' -->'.length)) as Left | null;
    return left && isList(left.unread) && isList(left.unsettled) ? left : null;
  } catch {
    return null;
  }
}

/** Git allows a line break in a path: written as it is, it would break its item in two. */
const LINE_BREAK = /[\n\r\u2028\u2029]/;

/** How much of `total` each size gets, `most` at most: what the small ones leave goes to the others. */
export function shares(sizes: readonly number[], total: number, most: number): number[] {
  const out = sizes.map(() => 0);
  let left = total;
  const shortest = [...sizes.keys()].sort((a, b) => (sizes[a] as number) - (sizes[b] as number));
  for (const [k, i] of shortest.entries()) {
    const room = Math.min(sizes[i] as number, most, Math.floor(left / (shortest.length - k)));
    out[i] = room;
    left -= room;
  }
  return out;
}

/** A path on one line whatever it holds: as it is, or as a JSON string, its line breaks escaped. */
export const oneLine = (path: string): string =>
  LINE_BREAK.test(path) ? JSON.stringify(path).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029') : path;

/**
 * One item of the list under UNREAD_HEADING: the path between backticks, as it is; one holding a line break
 * as a JSON string, its breaks escaped, which no path between backticks reads as.
 */
export function unreadItem(path: string): string {
  return LINE_BREAK.test(path) ? `- ${oneLine(path)}` : `- \`${path}\``;
}

/** The path of an item `unreadItem` wrote as a JSON string, or undefined when the line is not one. */
function quoted(line: string): string | undefined {
  const json = /^- (".*")$/s.exec(line)?.[1];
  if (json === undefined) return undefined;
  try {
    const path: unknown = JSON.parse(json);
    return typeof path === 'string' ? path : undefined;
  } catch {
    return undefined;
  }
}

/** How a list cut for GitHub's size limit ends: this, then how many items it left out. */
export const LIST_CUT = '- … et';

/** One repository variable per pull request waiting on Copilot; the scheduled sweep runs only while one exists. */
export const AWAIT_PREFIX = 'MERGE_GATE_AWAIT_';

/** A review queued this long without being submitted will not come: the gate opens without it, its status in failure. */
export const COPILOT_TIMEOUT_MIN = 20;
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
 * the paid overage, which the gate leaves alone where the Lovable relay can review instead.
 */
export type Unreviewed = 'quota' | 'overage' | 'refused' | 'ignored' | 'timeout';

/** Why the Lovable relay gave no review either: no credit left (402), token refused, or no answer at all. */
export type LovableFailure = 'credits' | 'token' | 'unavailable';

export interface Note {
  id: string;
  head: string;
  reason: Unreviewed;
  /** Set once the relay failed on this head: the gate opens the pull request without asking it again. */
  lovable: LovableFailure | null;
  /**
   * A later push's note (`later=1`): earlier versions were reviewed, and neither Copilot nor the relay (its
   * failure in `lovable`; null where none is installed, and in a note written before the relay reviewed later
   * versions, which hands the head to the relay now) could review this one: the status is a success.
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
  /** The review the gate had the Lovable relay write, standing for Copilot's on the head it read: this head's, else the newest. */
  lovableReview: { commit: string; submittedAt: string } | null;
  /** The comment confirming a local review of this very head; null when there is none. */
  localReview: { url: string } | null;
  /** The pull request's description, the gate's header included. */
  body: string;
  /** The app's last relay failure on this head. */
  appFailure: LovableFailure | null;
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
  /** The Lovable relay is configured: it reviews when Copilot cannot, and Copilot's paid overage is left alone. */
  lovable: boolean;
  /**
   * The GitHub App that posts the relay's review in Copilot's place (its slug, e.g. lovable-reviewer),
   * outside GitHub Actions. Empty: the gate has the relay review itself, posted as the gate token's owner.
   */
  reviewerApp: string;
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
