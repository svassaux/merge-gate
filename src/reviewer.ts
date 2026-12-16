import { ASKED_MARK, COPILOT_LOGIN, LABEL, LOVABLE_MARK, unreadPaths, type Quota } from './model.ts';

export const RELAY_LABEL = 'relay-review';

export interface PrFacts {
  head: string;
  draft: boolean;
  labels: readonly string[];
  /** `commit`: the head the review was written on, when GitHub says it. */
  reviews: readonly { login: string; body: string; commit?: string | null }[];
  failedOnHead: boolean;
  finalizedAt: Date | null;
  copilotRequestedAt: Date | null;
}

export interface Rules {
  appLogin: string;
  trustedRelayAuthors: string[];
  neverRequestedMin: number;
  requestedSilenceMin: number;
}

/**
 * Someone asked for a Lovable review on the pull request: added the relay label, or mentioned the app in
 * a comment. The gate hands a pull request over with that same label, so a label is not always a person.
 */
export interface Request {
  by: string;
  via: 'label' | 'mention';
}

export type Decision = { review: true; why: string; askedBy?: string; only?: string[] } | { review: false; reason: string };

/**
 * The label a person adds to a pull request to ask the app for a review. Distinct from RELAY_LABEL, the
 * gate's hand-over (added with the owner's token, so its sender cannot tell the gate from a person); the
 * app takes it off once it has the request, so adding it again asks again.
 */
export const ASK_LABEL = 'lovable-review';

const WEBHOOK_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/;

/**
 * Whether a comment asks the app for a review: it mentions `@<slug>` in its own words — not in a quoted
 * paragraph, a fenced or indented code block, a code span or an HTML comment, and not as part of an address
 * or a longer name.
 */
export function mentionsApp(body: string, slug: string): boolean {
  if (!slug) return false;
  const name = slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^\\w@/.-])@${name}(?![\\w-])`, 'i').test(inlineProse(blockProse(body)));
}

const LIST_ITEM = /^( *(?:[-*+]|\d{1,9}[.)]))( {1,4}|$)/;
/** What ends a quote's lazy lines besides a blank line: a list item, heading, thematic break, fence or HTML comment. */
const NOT_LAZY = /^ {0,3}(?:#{1,6}(?:\s|$)|([-*_])(?: *\1){2,} *$|`{3,}|~{3,}|<!--)/;

/**
 * The comment's lines that GitHub renders as paragraphs, list items or headings, Markdown's block rules
 * followed closely enough for a mention: fenced code, indented code (after a blank line, outside a list),
 * block quotes with their lazy continuation lines, and HTML comment blocks are left out. A line left out
 * becomes a blank one, so no code span runs across it.
 */
function blockProse(body: string): string {
  const kept: string[] = [];
  let fence: { char: string; length: number } | null = null;
  let comment = false;
  let code = false;
  let quote = false;
  // The column where the last list item's text starts, while in a list: code inside an item sits 4 past it.
  let list: number | null = null;
  let blank = true;
  for (const raw of body.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.replace(/\t/g, '    ');
    if (fence) {
      const close = /^ *(`{3,}|~{3,})\s*$/.exec(line)?.[1];
      if (close && close[0] === fence.char && close.length >= fence.length) fence = null;
      kept.push('');
      blank = true;
      continue;
    }
    if (comment) {
      const end = line.indexOf('-->');
      comment = end < 0;
      kept.push(comment ? '' : line.slice(end + 3));
      blank = comment;
      continue;
    }
    if (!line.trim()) {
      kept.push('');
      quote = false;
      blank = true;
      continue;
    }
    const indent = /^ */.exec(line)![0].length;
    const marker = LIST_ITEM.exec(line);
    // A blank line then a line set less deep than the item's text ends the list.
    if (blank && !marker && list !== null && indent < list) list = null;
    if (indent >= (list ?? 0) + 4 && (code || blank)) {
      code = true;
      kept.push('');
      blank = false;
      continue;
    }
    code = false;
    // A fence or a quote may open on a list item's first line, after its marker.
    const inner = marker ? line.slice(marker[0].length) : line;
    const opener = indent <= 3 || list !== null ? /^ *(?:(`{3,})[^`]*|(~{3,}).*)$/.exec(inner) : null;
    if (opener) {
      const run = (opener[1] ?? opener[2])!;
      fence = { char: run[0]!, length: run.length };
      quote = false;
      kept.push('');
      blank = true;
      continue;
    }
    if (/^ *>/.test(inner) || (quote && !marker && !blank && !NOT_LAZY.test(line))) {
      // A quoted line, or a lazy line that continues the quoted paragraph.
      quote = true;
      kept.push('');
      blank = false;
      continue;
    }
    quote = false;
    if (marker && (indent <= 3 || list !== null)) list = marker[1]!.length + Math.max(marker[2]!.length, 1);
    if (/^ {0,3}<!--/.test(line)) {
      const end = line.indexOf('-->', line.indexOf('<!--') + 4);
      comment = end < 0;
      kept.push(comment ? '' : line.slice(end + 3));
      blank = comment;
      continue;
    }
    kept.push(line);
    blank = false;
  }
  return kept.join('\n');
}

/** The text without its code spans (a run of backticks closed by a run of the same length, within a paragraph) and HTML comments, the leftmost first. */
function inlineProse(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text.startsWith('<!--', i)) {
      const end = text.indexOf('-->', i + 4);
      i = end < 0 ? text.length : end + 3;
      out += ' ';
      continue;
    }
    if (text[i] === '`') {
      let run = 1;
      while (text[i + run] === '`') run++;
      const paragraphEnd = text.indexOf('\n\n', i);
      const limit = paragraphEnd < 0 ? text.length : paragraphEnd;
      const runs = /`+/g;
      runs.lastIndex = i + run;
      let close = -1;
      for (let m = runs.exec(text); m && m.index < limit; m = runs.exec(text)) {
        if (m[0].length === run) {
          close = m.index;
          break;
        }
      }
      if (close >= 0) {
        i = close + run;
        out += ' ';
      } else {
        out += text.slice(i, i + run);
        i += run;
      }
      continue;
    }
    out += text[i];
    i++;
  }
  return out;
}

export interface WebhookPayload {
  action?: string;
  label?: { name?: string };
  sender?: { login?: string; type?: string };
  repository?: { name?: string; owner?: { login?: string } };
  pull_request?: { number?: number };
  number?: number;
  issue?: { number?: number; pull_request?: unknown };
  comment?: { id?: number; body?: string; user?: { login?: string; type?: string } };
}

export interface PullRef {
  owner: string;
  repo: string;
  number: number;
}

export interface Asked extends PullRef {
  request: Request;
  /** The comment that asked, for the app's 👀 on it. */
  commentId?: number;
  /** Set when the request waited for work on the same pull request: that work may already answer it. */
  queued?: boolean;
}

const pullRef = (payload: WebhookPayload, number: number | undefined): PullRef | null => {
  const owner = payload.repository?.owner?.login ?? '';
  const repo = payload.repository?.name ?? '';
  if (!owner || !repo || typeof number !== 'number' || !Number.isSafeInteger(number) || number <= 0) return null;
  return { owner, repo, number };
};

/** The pull request the gate handed over, when a webhook says it added RELAY_LABEL: reviewed by the rules. */
export function handedOver(event: string, payload: WebhookPayload): PullRef | null {
  if (event !== 'pull_request' || payload.action !== 'labeled' || payload.label?.name !== RELAY_LABEL) return null;
  return pullRef(payload, payload.pull_request?.number ?? payload.number);
}

/**
 * The review request a webhook carries, if any: ASK_LABEL added to a pull request, or a new comment on a
 * pull request that mentions the app. Whether its author may ask is checked apart, against GitHub.
 */
export function askedBy(event: string, payload: WebhookPayload, slug: string): Asked | null {
  if (event === 'pull_request' && payload.action === 'labeled' && payload.label?.name === ASK_LABEL) {
    const ref = pullRef(payload, payload.pull_request?.number ?? payload.number);
    const by = payload.sender?.login ?? '';
    return ref && WEBHOOK_LOGIN.test(by) ? { ...ref, request: { by, via: 'label' } } : null;
  }
  if (event === 'issue_comment' && payload.action === 'created' && payload.issue?.pull_request) {
    const comment = payload.comment;
    if (!comment || comment.user?.type === 'Bot' || !mentionsApp(comment.body ?? '', slug)) return null;
    const ref = pullRef(payload, payload.issue.number);
    const by = comment.user?.login ?? '';
    if (!ref || !WEBHOOK_LOGIN.test(by)) return null;
    return { ...ref, request: { by, via: 'mention' }, ...(typeof comment.id === 'number' ? { commentId: comment.id } : {}) };
  }
  return null;
}

const byTheApp = (r: PrFacts['reviews'][number], rules: Rules) =>
  (r.login === rules.appLogin || rules.trustedRelayAuthors.includes(r.login)) && r.body.startsWith(LOVABLE_MARK);

/**
 * Whether the app reviews the pull request now. Unasked, it stands in for Copilot only: once a pull request,
 * never over Copilot's review, never twice on a head the relay failed on, and only once the pull request is
 * finalized. Asked by a person, it reviews the head whatever Copilot did, draft included, unless the app
 * already reviewed that very head (asked or standing in) and read every file of it; an asked review counts for
 * none of the rules above. A head whose latest review of the app left files unread is asked again to read
 * those files only (`only`): the continuation of that review, never a second pass over what it read.
 */
export function shouldReview(pr: PrFacts, now: Date, rules: Rules, quota: Quota | null, request?: Request): Decision {
  if (!request) return byRules(pr, now, rules, quota);
  const onHead = (r: PrFacts['reviews'][number]) =>
    (r.login === rules.appLogin || rules.trustedRelayAuthors.includes(r.login)) &&
    (r.body.startsWith(LOVABLE_MARK) || r.body.startsWith(ASKED_MARK)) &&
    r.commit === pr.head;
  // GitHub lists a pull request's reviews oldest first: the last one on this head says what is still unread.
  const latest = pr.reviews.filter(onHead).at(-1);
  if (!latest) return { review: true, why: `asked on the pull request by ${request.by}`, askedBy: request.by };
  const unread = unreadPaths(latest.body);
  if (unread.length === 0) return { review: false, reason: 'already reviewed by the app on this head' };
  return { review: true, why: `asked again on the pull request by ${request.by}: ${unread.length} file(s) were left unread`, askedBy: request.by, only: unread };
}

function byRules(pr: PrFacts, now: Date, rules: Rules, quota: Quota | null): Decision {
  if (pr.reviews.some((r) => byTheApp(r, rules))) {
    return { review: false, reason: 'already reviewed by the app' };
  }
  if (pr.reviews.some((r) => [COPILOT_LOGIN, `${COPILOT_LOGIN}[bot]`, 'Copilot'].includes(r.login))) {
    return { review: false, reason: 'Copilot already reviewed' };
  }
  if (pr.failedOnHead) return { review: false, reason: 'the relay already failed on this head' };
  if (pr.draft && !pr.labels.includes(LABEL)) return { review: false, reason: 'waiting for the pull request to be finalized' };
  if (pr.labels.includes(RELAY_LABEL)) {
    return { review: true, why: 'the merge gate handed the review over (Copilot could not review)' };
  }
  if (pr.copilotRequestedAt) {
    const elapsed = (now.getTime() - pr.copilotRequestedAt.getTime()) / 60_000;
    if (elapsed >= rules.requestedSilenceMin) {
      return { review: true, why: `Copilot stayed silent ${Math.floor(elapsed)} min after being asked` };
    }
    return { review: false, reason: `waiting for Copilot to answer (${rules.requestedSilenceMin} min silence allowance)` };
  }
  // Asked and still inside its silence allowance, Copilot is answered, not replaced: its included reviews
  // may be spent and it still reviews (2026-12-11: both reviewed the same head). Spent quota hands over only
  // when nobody asked Copilot or when it stayed silent.
  if (quota && (quota.exhausted || quota.overage)) {
    return {
      review: true,
      why: quota.exhausted ? "Copilot's included reviews are spent" : "Copilot's included reviews are spent; only the paid overage is left",
    };
  }
  if (pr.finalizedAt) {
    const elapsed = (now.getTime() - pr.finalizedAt.getTime()) / 60_000;
    if (elapsed >= rules.neverRequestedMin) {
      return { review: true, why: `nobody asked Copilot ${Math.floor(elapsed)} min after the pull request was finalized (GitHub Actions is probably not running)` };
    }
    return { review: false, reason: `waiting for Copilot to be requested (${rules.neverRequestedMin} min after finalization)` };
  }
  return { review: false, reason: 'waiting for a finalization time or a Copilot request' };
}
