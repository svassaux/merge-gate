import { HttpError, type Api, type Response } from './github.ts';
import { ASKED_MARK, COPILOT_LOGIN, LABEL, LOVABLE_MARK, unreadList, type LovableFailure, type Quota } from './model.ts';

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
  /** A continuation of the app's review on this head already failed, in this process: the sweep does not try again. */
  stalledOnHead?: boolean;
}

/**
 * A review and its continuations on one head, at most: each continuation reads the files the review before it
 * listed unread (a file split across chunks is read whole again). Unasked, the app's reviews of the head are
 * counted; asked, the rounds of the request. A continuation that reads no chunk fails, so this bounds the work.
 */
export const MAX_REVIEWS_ON_HEAD = 4;

/** How long a continuation waits after the review it continues: the relay that failed on those files gets a rest. */
export const CONTINUE_AFTER_MS = 2 * 60_000;

/**
 * Reviews at once across the service: each runs three relay calls at once, and Lovable's terms ask for
 * moderate, personal rates. A review waits for a slot; the sweep does not wait for the review.
 */
export const REVIEWS_AT_ONCE = 2;

/** A count of slots: `take` waits for a free one, and gives back the function that frees it (once). */
export class Slots {
  #free: number;
  readonly #waiting: (() => void)[] = [];

  constructor(count: number) {
    this.#free = count;
  }

  /** Every slot is taken: a `take` now waits for one to be freed. */
  get full(): boolean {
    return this.#free === 0;
  }

  async take(): Promise<() => void> {
    if (this.#free > 0) this.#free--;
    else await new Promise<void>((resolve) => this.#waiting.push(resolve));
    let freed = false;
    return () => {
      if (freed) return;
      freed = true;
      const next = this.#waiting.shift();
      if (next) next();
      else this.#free++;
    };
  }
}

/**
 * A slot for a review `first` decided. When every slot was taken, the wait may have lasted hours (Copilot
 * reviewed meanwhile, the head moved, the pull request closed): the review is decided again (`look`) on the
 * pull request as it is then, and goes by that decision. Null when it no longer reviews, or when the service
 * is `stopping`: the slot is given back then, and when that second look throws.
 */
export async function inSlot<T>(slots: Slots, first: T, look: () => Promise<T | null>, stopping: () => boolean): Promise<{ seen: T; release: () => void } | null> {
  const waited = slots.full;
  const release = await slots.take();
  try {
    const seen = stopping() ? null : waited ? await look() : first;
    if (seen === null) release();
    return seen === null ? null : { seen, release };
  } catch (error) {
    release();
    throw error;
  }
}

/**
 * How long the service uses an installation token before asking for one again. AppAuth hands out a token with
 * 30 minutes of its hour left at least: used 20, it still has 10 for the request and its retries.
 */
export const TOKEN_USE_MS = 20 * 60_000;

/**
 * The installation's GitHub client for one pull request's work, its token asked for again before a request once
 * it was asked for TOKEN_USE_MS ago: a review may wait hours for its slot, then run up to its ceiling, and still
 * reads the head and posts with a token that lives. `token` asks AppAuth (a cached token, or a new one); `client`
 * makes the client that sends with it.
 */
export class Installation implements Api {
  readonly owner: string;
  readonly repo: string;
  readonly #token: () => Promise<string>;
  readonly #client: (token: string) => Api;
  readonly #clock: () => number;
  #current: { api: Api; at: number } | null = null;
  /** The ask in flight: requests that find the token too old meanwhile wait for it, rather than ask again. */
  #asking: Promise<Api> | null = null;

  constructor(owner: string, repo: string, token: () => Promise<string>, client: (token: string) => Api, clock: () => number = Date.now) {
    this.owner = owner;
    this.repo = repo;
    this.#token = token;
    this.#client = client;
    this.#clock = clock;
  }

  repoPath(path: string): string {
    return `/repos/${this.owner}/${this.repo}${path}`;
  }

  async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    return (await this.#api()).graphql<T>(query, variables);
  }

  async rest<T = unknown>(method: string, path: string, body?: unknown): Promise<Response<T>> {
    return (await this.#api()).rest<T>(method, path, body);
  }

  #api(): Promise<Api> {
    const current = this.#current;
    if (current && this.#clock() - current.at < TOKEN_USE_MS) return Promise.resolve(current.api);
    if (this.#asking) return this.#asking;
    // Counted from before the ask: the token AppAuth answers with lives 30 minutes past this at least.
    const at = this.#clock();
    const asking = (async () => {
      let token: string;
      try {
        token = await this.#token();
      } catch (error) {
        // The token endpoint failing or out of reach mid-review is an outage, not a refusal of the review: thrown
        // as a passing error, the review is tried again rather than failed (a failure opens the PR unreviewed).
        if (error instanceof HttpError) throw error;
        throw new HttpError(0, `installation token: ${error instanceof Error ? error.message : String(error)}`);
      }
      return this.#client(token);
    })();
    this.#asking = asking;
    // Settled before the caller's own await resumes: a failed ask is asked again by the next request.
    asking.then(
      (api) => {
        this.#current = { api, at };
        this.#asking = null;
      },
      () => {
        this.#asking = null;
      },
    );
    return asking;
  }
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

export type Decision = { review: true; why: string; askedBy?: string; only?: string[]; after?: string } | { review: false; reason: string };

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
  pull_request?: { number?: number; head?: { sha?: string } };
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
  /** The continuations of this request so far: each reads what the review before it left unread. */
  round?: number;
  /** With `round`: the head those continuations read. Once the pull request has moved on, they stop. */
  head?: string;
}

/** How a review ended, for what follows it: its outcome, or an error it threw (`transient`: a later try may do better — the gate hands a head over again, a person asks again). */
export type Ended =
  | { kind: 'reviewed'; read: number; unread: number }
  | { kind: 'failed'; failure: LovableFailure; threads: number }
  | { kind: 'moved' }
  | { kind: 'copilot' }
  | { kind: 'error'; transient: boolean };

export interface FollowUp {
  /** The asker's request again, `after` ms from now: on the new head when the head moved, or to continue the review. */
  again?: { asked: Asked; after: number };
  /** Tell the asker their review failed; `partial`: what it found before is posted for information. */
  askedFailure?: { failure: LovableFailure; partial: boolean };
  /** The gate's failure comment (APP_FAILED_MARK): the gate opens the pull request unreviewed. */
  failure?: LovableFailure;
  /** Continue this head no more, in this process. */
  stall?: true;
}

/**
 * What the service does after a review on `head`. `continuation`: the review read only the files a review of
 * the head left unread (`only`), asked or not. An asked review is its asker's: its head moving asks the request
 * anew on the new head — not a continuation of it, which reads the head it continues and stops once that head
 * is gone —, its failure is said to them, and the files it left unread get a continuation while it read some.
 * An unasked continuation completes a review the gate already counts: its failure posts no failure comment
 * (that would open the pull request as unreviewed). A continuation that failed or threw, asked or not — the relay
 * out of credits or failing on those very files, or GitHub erroring meanwhile — stops the sweep's continuations
 * of the head until the service restarts; a person can always ask again.
 */
export function followUp(ended: Ended, head: string, asked: Asked | undefined, continuation: boolean): FollowUp {
  const stall = continuation && (ended.kind === 'failed' || ended.kind === 'error') ? { stall: true as const } : {};
  if (asked) {
    if (ended.kind === 'moved') {
      if (asked.round !== undefined) return {};
      const { round: _round, head: _head, ...request } = asked;
      return { again: { asked: { ...request, queued: false }, after: 0 } };
    }
    if (ended.kind === 'failed') return { askedFailure: { failure: ended.failure, partial: ended.threads > 0 }, ...stall };
    if (ended.kind === 'error') return { askedFailure: { failure: 'unavailable', partial: false }, ...stall };
    const round = (asked.round ?? 0) + 1;
    if (ended.kind === 'reviewed' && ended.unread > 0 && ended.read > 0 && round < MAX_REVIEWS_ON_HEAD) {
      return { again: { asked: { ...asked, queued: true, round, head }, after: CONTINUE_AFTER_MS } };
    }
    return {};
  }
  if (continuation) return stall;
  if (ended.kind === 'failed') return { failure: ended.failure };
  if (ended.kind === 'error' && !ended.transient) return { failure: 'unavailable' };
  return {};
}

/**
 * The request that waits for the work in flight on a pull request once `incoming` arrives (one per pull
 * request: two requests of one head are one review). A continuation never takes the place of a person's
 * request waiting there: that request reads what is left unread on the head anyway, or the new head if the
 * pull request moved on, where the continuation would read nothing.
 */
export function waitingAsk(pending: Asked | undefined, incoming: Asked): Asked {
  if (pending !== undefined && pending.round === undefined && incoming.round !== undefined) return pending;
  return { ...incoming, queued: true };
}

const pullRef = (payload: WebhookPayload, number: number | undefined): PullRef | null => {
  const owner = payload.repository?.owner?.login ?? '';
  const repo = payload.repository?.name ?? '';
  if (!owner || !repo || typeof number !== 'number' || !Number.isSafeInteger(number) || number <= 0) return null;
  return { owner, repo, number };
};

/**
 * The pull request and the head the gate handed over, when a webhook says it added RELAY_LABEL: that head is
 * reviewed by the rules. The gate takes the label off before adding it, so each hand-over is a new webhook.
 */
export function handedOver(event: string, payload: WebhookPayload): (PullRef & { head: string }) | null {
  if (event !== 'pull_request' || payload.action !== 'labeled' || payload.label?.name !== RELAY_LABEL) return null;
  const ref = pullRef(payload, payload.pull_request?.number ?? payload.number);
  const head = payload.pull_request?.head?.sha ?? '';
  return ref && /^[0-9a-f]{40}$/i.test(head) ? { ...ref, head } : null;
}

/**
 * The heads handed over while a review of the same pull request was in flight, kept all: a late webhook for an
 * earlier head never overwrites the hand-over of a later one.
 */
export function queueHandOver(queued: ReadonlySet<string> | undefined, heads: Iterable<string>): Set<string> {
  const next = new Set(queued);
  // Taken out and added again: the set's last head is the one handed over most recently.
  for (const head of heads) {
    next.delete(head);
    next.add(head);
  }
  return next;
}

/** The head a pass answers the hand-over of: the current head when it was handed over, else the most recently queued. */
export function handedHead(handOvers: ReadonlySet<string> | undefined, head: string): string | undefined {
  if (handOvers === undefined) return undefined;
  return handOvers.has(head) ? head : [...handOvers].at(-1);
}

/**
 * The labels the rules read: RELAY_LABEL only when a hand-over named this head (the webhook that added it, or a
 * hand-over by hand). The label on the pull request says nothing of the head it was added for — it may be left
 * from an earlier version, from a hand-over never answered, or from a gate older than the one that takes it off
 * first — so on its own it hands nothing over: the next version is reviewed only if the gate hands it over.
 */
export function rulesLabels(labels: string[], head: string, handOver: string | undefined, byHand = false): string[] {
  const rest = labels.filter((name) => name !== RELAY_LABEL);
  return byHand || handOver === head ? [...rest, RELAY_LABEL] : rest;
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

/** The app's reviews of the head, standing in or asked, oldest first as GitHub lists them: the last one says what is still unread. */
const appReviewsOnHead = (pr: PrFacts, rules: Rules) =>
  pr.reviews.filter(
    (r) =>
      (r.login === rules.appLogin || rules.trustedRelayAuthors.includes(r.login)) &&
      (r.body.startsWith(LOVABLE_MARK) || r.body.startsWith(ASKED_MARK)) &&
      r.commit === pr.head,
  );

/**
 * Whether the app reviews the pull request now. Unasked, it stands in for Copilot only: on each version the
 * merge gate hands over (RELAY_LABEL), and on its own (Copilot silent, its credits spent, never asked) for a
 * pull request's first review only; never over Copilot's review of the head, never twice on a head, never on a
 * head the relay failed on, and only once the pull request is finalized. Asked by a person, it reviews the head whatever Copilot did, draft included, unless the app
 * already reviewed that very head (asked or standing in) and read every file of it; an asked review counts for
 * none of the rules above. A head whose latest review of the app left files unread is asked again to read
 * those files only (`only`, and `after` the cut of a list cut for GitHub's size limit): the continuation of
 * that review. Unasked, a stand-in review that left files unread is continued the same way, up to
 * MAX_REVIEWS_ON_HEAD reviews, unless its author took the pull request back as a work draft.
 */
export function shouldReview(pr: PrFacts, now: Date, rules: Rules, quota: Quota | null, request?: Request): Decision {
  if (!request) return byRules(pr, now, rules, quota);
  const latest = appReviewsOnHead(pr, rules).at(-1);
  if (!latest) return { review: true, why: `asked on the pull request by ${request.by}`, askedBy: request.by };
  const unread = unreadList(latest.body);
  if (unread.paths.length === 0) return { review: false, reason: 'already reviewed by the app on this head' };
  return { review: true, why: `asked again on the pull request by ${request.by}: ${count(unread)} file(s) were left unread`, askedBy: request.by, ...scoped(unread) };
}

/** The scope of a continuation: the files listed unread, and every file after the cut of a list cut short. */
export const scoped = (unread: { paths: string[]; cut: boolean }): { only: string[]; after?: string } =>
  unread.cut && unread.paths.length > 0 ? { only: unread.paths, after: unread.paths.at(-1) as string } : { only: unread.paths };

/** How many files a list names unread: at least those it shows, when it was cut short. */
const count = (unread: { paths: string[]; cut: boolean }): string => `${unread.cut ? 'at least ' : ''}${unread.paths.length}`;

/** A review as GitHub's REST API lists it. */
interface ListedReview {
  body?: string | null;
  commit_id?: string | null;
  user?: { login?: string } | null;
}

/**
 * The files the script's `--unread` reads: the « Non relus » list of the latest marked review of `head` by the
 * app (`app`) or by whoever runs the script (the token's login, under which it posts). The whole history is
 * read, oldest first as GitHub lists it; a login or a page GitHub does not give stops it with an error, as a
 * list read without them could be an older review's, or none at all.
 */
export async function unreadOnHead(gh: Api, number: number, head: string, app: string): Promise<{ paths: string[]; cut: boolean }> {
  const user = await gh.rest<{ login?: string } | null>('GET', '/user');
  const me = user.status === 200 ? user.data?.login : undefined;
  if (!me) throw new Error(`GET /user: ${user.status}, no login: the reviews this token posted cannot be told apart`);
  const reviews: ListedReview[] = [];
  for (let page = 1; ; page++) {
    const path = gh.repoPath(`/pulls/${number}/reviews?per_page=100&page=${page}`);
    const batch = await gh.rest<ListedReview[] | null>('GET', path);
    if (batch.status !== 200 || !Array.isArray(batch.data)) throw new Error(`GET ${path}: ${batch.status}`);
    reviews.push(...batch.data);
    if (batch.data.length < 100) break;
  }
  const authors = new Set([app, me]);
  const ofTheApp = reviews.filter(
    (r) => r.commit_id === head && authors.has(r.user?.login ?? '') && [LOVABLE_MARK, ASKED_MARK].some((mark) => (r.body ?? '').startsWith(mark)),
  );
  return unreadList(ofTheApp.at(-1)?.body ?? '');
}

function byRules(pr: PrFacts, now: Date, rules: Rules, quota: Quota | null): Decision {
  const byCopilot = (r: PrFacts['reviews'][number]) => [COPILOT_LOGIN, `${COPILOT_LOGIN}[bot]`, 'Copilot'].includes(r.login);
  // Only a review GitHub places on this head counts for it: one it names no commit for read a commit since
  // pushed away, never the head (the gate counts it the same way, snapshot.ts).
  const onThisHead = (r: PrFacts['reviews'][number]) => r.commit === pr.head;
  const copilot = pr.reviews.some(byCopilot);
  const copilotOnHead = pr.reviews.some((r) => byCopilot(r) && onThisHead(r));
  const workDraft = pr.draft && !pr.labels.includes(LABEL);
  // A stand-in review of this head that left files unread (the relay failing on them pass after pass) is
  // continued on those files only, unasked: never over Copilot's review, never once a continuation failed,
  // never on a pull request its author took back as a work draft.
  // The latest review of the app on the head says what is still unread, asked or standing in.
  const onHead = appReviewsOnHead(pr, rules);
  const unread = onHead.some((r) => byTheApp(r, rules)) ? unreadList(onHead.at(-1)?.body ?? '') : { paths: [], cut: false };
  if (unread.paths.length > 0 && !copilotOnHead && !pr.stalledOnHead && !workDraft && onHead.length < MAX_REVIEWS_ON_HEAD) {
    return { review: true, why: `continuation of the app's review: ${count(unread)} file(s) left unread on this head`, ...scoped(unread) };
  }
  if (pr.reviews.some((r) => byTheApp(r, rules) && onThisHead(r))) {
    return { review: false, reason: 'already reviewed by the app on this head' };
  }
  if (copilotOnHead) {
    return { review: false, reason: 'Copilot already reviewed this head' };
  }
  if (pr.failedOnHead) return { review: false, reason: 'the relay already failed on this head' };
  if (workDraft) return { review: false, reason: 'waiting for the pull request to be finalized' };
  if (pr.labels.includes(RELAY_LABEL)) {
    return { review: true, why: 'the merge gate handed this version over (Copilot could not review it)' };
  }
  // Unhanded, the app stands in for the first review only: whether Copilot was asked for a later version, and
  // when, the gate alone knows — it hands that version over when Copilot cannot review it.
  if (copilot || pr.reviews.some((r) => byTheApp(r, rules))) {
    return { review: false, reason: 'an earlier version was reviewed: a later one is reviewed when the merge gate hands it over' };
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
