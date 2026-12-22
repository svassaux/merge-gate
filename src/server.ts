import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { AppAuth } from './app-auth.ts';
import { GitHub, HttpError, type Api } from './github.ts';
import { APP_FAILED_MARK, ASKED_FAILED_MARK, COPILOT_LOGIN, LABEL, type LovableFailure, type Quota } from './model.ts';
import { LovableRelay } from './relay.ts';
import { reviewWithLovable } from './review.ts';
import {
  ASK_LABEL,
  askedBy,
  followUp,
  handedOver,
  inSlot,
  Installation,
  RELAY_LABEL,
  REVIEWS_AT_ONCE,
  shouldReview,
  Slots,
  waitingAsk,
  type Asked,
  type Decision,
  type Ended,
  type PrFacts,
  type Rules,
  type WebhookPayload,
  rulesLabels,
  handedHead,
  queueHandOver,
  type PullRef,
} from './reviewer.ts';
import { readQuota } from './snapshot.ts';
import { resolvedThreadWake, wakeGate } from './wake.ts';

function required(name: string): string {
  const value = process.env[name];
  if (!value?.trim()) {
    console.error(`Missing required environment variable: ${name}`);
    process.exit(1);
  }
  return value;
}

function setting(name: string, fallback: number, minimum: number): number {
  const value = process.env[name] === undefined ? fallback : Number(process.env[name]);
  if (!Number.isFinite(value) || value < minimum) {
    console.error(`Invalid environment variable: ${name}`);
    process.exit(1);
  }
  return value;
}

const auth = new AppAuth(required('APP_ID'), required('APP_PRIVATE_KEY'));
const secret = required('WEBHOOK_SECRET');
const relayUrl = required('LOVABLE_RELAY_URL');
const relayToken = required('LOVABLE_RELAY_TOKEN');
const repos = [...new Set(required('REPOS').split(',').map((r) => r.trim().toLowerCase()))];
if (repos.some((r) => !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(r))) {
  console.error('Invalid REPOS: expected a comma-separated owner/name allowlist');
  process.exit(1);
}
const port = setting('PORT', 8080, 1);
if (!Number.isInteger(port) || port > 65535) {
  console.error('Invalid PORT: expected an integer from 1 to 65535');
  process.exit(1);
}
const sweepMs = setting('SWEEP_MIN', 5, 0.001) * 60_000;
const neverRequestedMin = setting('NEVER_REQUESTED_MIN', 60, 0);
const requestedSilenceMin = setting('REQUESTED_SILENCE_MIN', 20, 0);
const trustedRelayAuthors = (process.env['TRUSTED_RELAY_AUTHORS'] ?? 'svassaux').split(',').map((login) => login.trim()).filter(Boolean);
const quotaToken = process.env['COPILOT_QUOTA_TOKEN'];
const inFlight = new Set<string>();
const pendingWakes = new Set<Promise<void>>();
// A person's request (already checked: they can write) that arrived while the same pull request was in
// flight — a sweep reading it, say — or whose head moved during its review, or a continuation due meanwhile:
// run once that work ends. One per pull request: two requests of one head are one review, and a continuation
// never takes a person's request's place (waitingAsk).
const pendingAsks = new Map<string, Asked>();
/**
 * A hand-over that came while its pull request was in flight: considered once that ends (after a waiting request),
 * or it would be lost — the gate hands the head over again only once its "Lovable relit" status has lapsed.
 */
const pendingHandOvers = new Map<string, PullRef & { heads: Set<string> }>();
const unpostedFailures = new Map<string, LovableFailure>();
// Per pull request, the head whose continuation failed, asked or not: the sweep does not try it every five minutes.
// A new head replaces it; the sweep forgets a pull request no longer open. In memory only: a restart (a
// deploy) tries once more, and a person can always ask.
const stalledHeads = new Map<string, string>();
// Relay reviews at once, the service's whole: the sweep starts one for each pull request that needs it.
const reviewSlots = new Slots(REVIEWS_AT_ONCE);
let quota: Quota | null = null;
let sweeping = false;
let stopping = false;

function logLine(key: string, message: string): void {
  console.log(`${new Date().toISOString()} ${key} ${message.replace(/[\r\n]+/g, ' ')}`);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function allowed(owner: string, repo: string): boolean {
  return repos.includes(`${owner}/${repo}`.toLowerCase());
}

async function get<T>(gh: Api, path: string): Promise<T> {
  const response = await gh.rest<T>('GET', path);
  if (response.status < 200 || response.status >= 300) throw new Error(`GET ${path}: ${response.status}`);
  return response.data;
}

async function pages<T>(gh: Api, path: string): Promise<T[]> {
  const items: T[] = [];
  for (let page = 1; ; page++) {
    const batch = await get<T[]>(gh, `${path}&page=${page}`);
    if (!Array.isArray(batch)) throw new Error(`GET ${path}: expected an array`);
    items.push(...batch);
    if (batch.length < 100) return items;
  }
}

async function postFailure(gh: Api, number: number, head: string, failure: LovableFailure, log: (message: string) => void, key: string): Promise<void> {
  try {
    const path = gh.repoPath(`/issues/${number}/comments`);
    const response = await gh.rest('POST', path, {
      body: `${APP_FAILED_MARK} head=${head} failure=${failure} -->\n\nLa relecture Lovable a échoué sur cette version (${failure}) : la porte de fusion ouvre la PR sans relecture.`,
    });
    if (response.status < 200 || response.status >= 300) throw new Error(`POST ${path}: ${response.status}`);
    unpostedFailures.delete(key);
  } catch (error) {
    unpostedFailures.set(key, failure);
    log(`failure comment error: ${errorText(error)}`);
  }
}

/** Says on the pull request that an asked review failed. Best effort: nothing but the asker reads it. */
async function postAskedFailure(gh: Api, number: number, head: string, failure: LovableFailure, by: string, partial: boolean, log: (message: string) => void): Promise<void> {
  const posted = partial ? 'ce qu’elle avait trouvé avant l’arrêt est posté pour information' : 'rien n’est posté';
  await say(gh, number, `${ASKED_FAILED_MARK} head=${head} failure=${failure} -->\n\nLa relecture Lovable demandée par ${by} n’a pas abouti sur cette version (${failure}) : ${posted} ; la demander de nouveau la relance.`, log);
}

interface PullRequest {
  number: number;
  state: string;
  draft: boolean;
  created_at: string;
  labels: { name: string }[];
  head: { sha: string };
}

interface Review {
  user: { login: string } | null;
  body: string | null;
  commit_id?: string | null;
}

interface TimelineEvent {
  event: string;
  created_at?: string;
  label?: { name: string };
  requested_reviewer?: { login: string };
}

function latest(events: TimelineEvent[]): Date | null {
  const times = events.map((e) => Date.parse(e.created_at ?? '')).filter(Number.isFinite);
  return times.length ? new Date(Math.max(...times)) : null;
}

const MAX_BODY = 5 * 1024 * 1024;

/** A comment on the pull request. Best effort: what the app does next does not depend on it. */
async function say(gh: Api, number: number, body: string, log: (message: string) => void): Promise<void> {
  try {
    const response = await gh.rest('POST', gh.repoPath(`/issues/${number}/comments`), { body });
    if (response.status < 200 || response.status >= 300) throw new Error(`comment: ${response.status}`);
  } catch (error) {
    log(`comment error: ${errorText(error)}`);
  }
}

/** Acknowledges a request the moment it is taken: 👀 on the comment that asked, or the ask label taken off. */
async function acknowledge(gh: Api, asked: Asked, log: (message: string) => void): Promise<void> {
  try {
    const response =
      asked.request.via === 'label'
        ? await gh.rest('DELETE', gh.repoPath(`/issues/${asked.number}/labels/${encodeURIComponent(ASK_LABEL)}`))
        : asked.commentId !== undefined
          ? await gh.rest('POST', gh.repoPath(`/issues/comments/${asked.commentId}/reactions`), { content: 'eyes' })
          : null;
    if (response && (response.status < 200 || response.status >= 300) && response.status !== 404) throw new Error(`acknowledge: ${response.status}`);
  } catch (error) {
    log(`acknowledge error: ${errorText(error)}`);
  }
}

/**
 * Takes the gate's hand-over label off once the hand-over of `head` is answered (reviewed, or nothing to
 * review), so that the pull request no longer shows a review handed over. Only tidiness: the decision rests on
 * the head each hand-over's webhook names, never on the label (rulesLabels), and the gate takes it off itself
 * before each hand-over. Kept when the pull request has moved on: it may be the new head's. Best effort.
 */
async function answerHandOver(gh: Api, number: number, head: string, log: (message: string) => void): Promise<void> {
  try {
    const now = await get<PullRequest>(gh, gh.repoPath(`/pulls/${number}`));
    if (now.head.sha !== head) return log('hand-over label kept: the pull request has moved on');
    const response = await gh.rest('DELETE', gh.repoPath(`/issues/${number}/labels/${encodeURIComponent(RELAY_LABEL)}`));
    if (response.status >= 300 && response.status !== 404) throw new Error(`hand-over label: ${response.status}`);
  } catch (error) {
    log(`hand-over label error: ${errorText(error)}`);
  }
}

/** Whether a login may ask the app for a review: it can write to the repository. */
async function canWrite(gh: Api, login: string): Promise<boolean> {
  const response = await gh.rest<{ permission?: string }>('GET', gh.repoPath(`/collaborators/${encodeURIComponent(login)}/permission`));
  return response.status === 200 && ['admin', 'maintain', 'write'].includes(response.data?.permission ?? '');
}

/** What a look at the pull request decided: review `head` as `decision` says. */
interface Look {
  head: string;
  decision: Extract<Decision, { review: true }>;
  /** The head whose hand-over this pass answers, if any (handedHead). */
  handed: string | undefined;
}

/**
 * Decides whether the app reviews the pull request now, and reviews it. `decided` is called once the decision
 * is made, before the review waits for its slot (or at the end, when there is no review): the sweep awaits
 * that, so that decisions are taken one by one while the reviews run on. A review that had to wait for its
 * slot is decided again once it has one, on the pull request as it is then.
 */
async function consider(
  owner: string,
  repo: string,
  number: number,
  force = false,
  asked?: Asked,
  decided?: () => void,
  handOver?: ReadonlySet<string>,
): Promise<void> {
  // One key per PR whatever the casing: the sweep lists repositories lowercased, a webhook names them as GitHub spells them.
  const key = `${owner}/${repo}#${number}`.toLowerCase();
  if (stopping || !allowed(owner, repo)) return decided?.();
  if (inFlight.has(key)) {
    if (asked) {
      const pending = pendingAsks.get(key);
      const kept = waitingAsk(pending, asked);
      pendingAsks.set(key, kept);
      logLine(key, kept === pending ? 'continuation dropped: a request already waits for this pull request' : 'request queued: already in flight');
    } else if (handOver !== undefined) {
      pendingHandOvers.set(key, { owner, repo, number, heads: queueHandOver(pendingHandOvers.get(key)?.heads, handOver) });
      logLine(key, 'hand-over queued: already in flight');
    } else logLine(key, 'skipped: already in flight');
    return decided?.();
  }
  inFlight.add(key);
  const log = (message: string) => logLine(key, message);
  // Its token is asked for again once old: a review may wait hours for its slot, then run past a token's hour.
  const gh = new Installation(owner, repo, () => auth.installationToken(owner, repo), (token) => new GitHub(token, owner, repo));
  let started = false;
  let release: (() => void) | undefined;
  /** Reads the pull request and decides on it; null when there is nothing to review (logged, and said to the asker). */
  const look = async (): Promise<Look | null> => {
    const pr = await get<PullRequest>(gh, gh.repoPath(`/pulls/${number}`));
    if (pr.state !== 'open') {
      stalledHeads.delete(key);
      log('skipped: pull request is not open');
      return null;
    }
    const head = pr.head.sha;
    const handed = handedHead(handOver, head);
    // The continuations of an asked review read the head it read: a pull request that moved on since is
    // reviewed when someone asks for its new head.
    if (asked?.round !== undefined && asked.head !== undefined && asked.head !== head) {
      log('skipped: continuation of a review of an earlier head');
      return null;
    }
    const headKey = `${key}@${head}`.toLowerCase();
    const pendingFailure = unpostedFailures.get(headKey);
    if (pendingFailure !== undefined) {
      await postFailure(gh, number, head, pendingFailure, log, headKey);
      if (!asked) {
        log('skipped: failure comment pending, retried');
        return null;
      }
    }
    const appLogin = await auth.appLogin();
    const reviews = await pages<Review>(gh, gh.repoPath(`/pulls/${number}/reviews?per_page=100`));
    const comments = await pages<Review>(gh, gh.repoPath(`/issues/${number}/comments?per_page=100`));
    const timeline = await pages<TimelineEvent>(gh, gh.repoPath(`/issues/${number}/timeline?per_page=100`));
    const finalizedAt = latest(timeline.filter((e) => e.event === 'ready_for_review' || (e.event === 'labeled' && e.label?.name === LABEL)));
    const facts: PrFacts = {
      head,
      draft: pr.draft,
      labels: rulesLabels(pr.labels.map((l) => l.name), head, handed, force),
      reviews: reviews.map((r) => ({ login: r.user?.login ?? '', body: r.body ?? '', commit: r.commit_id ?? null })),
      failedOnHead: comments.some((c) => c.user?.login === appLogin && (c.body ?? '').startsWith(`${APP_FAILED_MARK} head=${head} `)),
      finalizedAt: finalizedAt ?? (pr.draft ? null : new Date(pr.created_at)),
      copilotRequestedAt: latest(timeline.filter((e) => e.event === 'review_requested' && [COPILOT_LOGIN, `${COPILOT_LOGIN}[bot]`, 'Copilot'].includes(e.requested_reviewer?.login ?? ''))),
      stalledOnHead: stalledHeads.get(key) === head,
    };
    const rules: Rules = { appLogin, trustedRelayAuthors, neverRequestedMin, requestedSilenceMin };
    // A hand-over by hand bypasses timing, but still runs the safety rules first (rulesLabels).
    const decision = shouldReview(facts, new Date(), rules, quota, asked?.request);
    if (!decision.review) {
      log(`skipped: ${decision.reason}${handed !== undefined && handed !== head ? ' (handed over for an earlier head)' : ''}`);
      // Answered for the head handed over: a late hand-over of an earlier head leaves the current head's label.
      if (handed !== undefined) await answerHandOver(gh, number, handed, log);
      // A request that waited for the review of this very head is answered by that review: no second note.
      if (asked && !asked.queued) await say(gh, number, `Demande de ${asked.request.by} : Lovable a déjà relu cette version (\`${head.slice(0, 7)}\`), rien de neuf à relire.`, log);
      return null;
    }
    return { head, decision, handed };
  };
  try {
    const first = await look();
    if (!first) return;
    decided?.();
    // Every slot taken: minutes, hours even, may go by before one frees. Copilot may review the pull request,
    // its head move or it close meanwhile: it is decided again as it is then, before the relay spends.
    const slot = await inSlot(reviewSlots, first, look, () => stopping);
    if (!slot) {
      if (stopping) log('skipped: the service is stopping');
      return;
    }
    release = slot.release;
    const { head, decision, handed: handedOver } = slot.seen;
    const headKey = `${key}@${head}`.toLowerCase();
    // A continuation reads only what a review of the head left unread. Unasked, it completes a review the gate
    // already counts: its failure is no failure note. Asked or not, its failure stops the head's continuations.
    const continuation = decision.only !== undefined;
    const why = force && !continuation ? 'asked by hand' : decision.why;
    const input = {
      number,
      head,
      why,
      ...(decision.askedBy !== undefined ? { askedBy: decision.askedBy } : {}),
      ...(decision.only !== undefined ? { only: decision.only } : {}),
      ...(decision.after !== undefined ? { after: decision.after } : {}),
    };
    started = true;
    let ended: Ended;
    try {
      log(`review: ${why}`);
      const outcome = await reviewWithLovable(gh, new LovableRelay(relayUrl, relayToken, `reviewer:${repo}`), input, { log });
      log(`outcome: ${outcome.kind}${outcome.kind === 'reviewed' ? ` (${outcome.read} file(s) read, ${outcome.unread} unread)` : ''}`);
      ended = outcome;
    } catch (error) {
      ended = { kind: 'error', transient: error instanceof HttpError && error.transient };
      log(`review error: ${errorText(error)}`);
    } finally {
      release();
    }
    // A transient error keeps the label: the gate hands this head over again once its status lapses (20 min).
    if (handedOver !== undefined && !(ended.kind === 'error' && ended.transient)) await answerHandOver(gh, number, handedOver, log);
    const next = followUp(ended, head, asked, continuation);
    if (next.stall) {
      stalledHeads.set(key, head);
      log('continuation failed: the files stay listed unread on the review');
    }
    if (next.askedFailure && asked) await postAskedFailure(gh, number, head, next.askedFailure.failure, asked.request.by, next.askedFailure.partial, log);
    if (next.failure) await postFailure(gh, number, head, next.failure, log, headKey);
    if (next.again) {
      const again = next.again;
      if (again.after === 0) pendingAsks.set(key, again.asked);
      else {
        log(`continuation ${again.asked.round ?? 0} in ${Math.round(again.after / 60_000)} min: files left unread`);
        setTimeout(() => void consider(owner, repo, number, false, again.asked), again.after).unref();
      }
    }
  } catch (error) {
    log(`error: ${errorText(error)}`);
    // A request already acknowledged (👀, label taken off) that could not even start is said to its asker,
    // or it would be lost without a word; the sweep never takes a person's request back.
    if (asked && !started) {
      await say(gh, number, `Demande de ${asked.request.by} : la relecture Lovable n’a pas pu démarrer (erreur notée dans les journaux du service) ; la demander de nouveau la relance.`, log);
    }
  } finally {
    // Freed once whatever frees it: a throw between the slot and the review gives it back here.
    release?.();
    decided?.();
    inFlight.delete(key);
    const next = pendingAsks.get(key);
    pendingAsks.delete(key);
    const handed = next ? undefined : pendingHandOvers.get(key);
    if (handed) pendingHandOvers.delete(key);
    if (next) setImmediate(() => void consider(next.owner, next.repo, next.number, false, next));
    else if (handed) setImmediate(() => void consider(handed.owner, handed.repo, handed.number, false, undefined, undefined, handed.heads));
  }
}

async function sweep(): Promise<void> {
  if (sweeping || stopping) return;
  sweeping = true;
  try {
    const [quotaOwner = '', quotaRepo = ''] = repos[0]!.split('/');
    quota = quotaToken ? await readQuota(new GitHub(quotaToken, quotaOwner, quotaRepo)) : null;
    for (const repository of repos) {
      if (stopping) break;
      const [owner = '', repo = ''] = repository.split('/');
      try {
        const gh = new GitHub(await auth.installationToken(owner, repo), owner, repo);
        const pulls = await pages<PullRequest>(gh, gh.repoPath('/pulls?state=open&per_page=100'));
        const open = new Set(pulls.map((pr) => `${owner}/${repo}#${pr.number}`.toLowerCase()));
        for (const k of stalledHeads.keys()) if (k.startsWith(`${repository}#`) && !open.has(k)) stalledHeads.delete(k);
        // One decision at a time, never one review at a time: a review of a large pull request lasts long
        // enough to hold every other one back. The reviews share the service's slots (REVIEWS_AT_ONCE), each
        // pull request reviewed once at a time (inFlight).
        for (const pr of pulls) {
          if (stopping) break;
          await new Promise<void>((resolve) => void consider(owner, repo, pr.number, false, undefined, resolve));
        }
      } catch (error) {
        logLine(repository, `sweep skipped: ${errorText(error)}`);
      }
    }
  } catch (error) {
    logLine('sweep', `error: ${errorText(error)}`);
  } finally {
    sweeping = false;
  }
}

function equalSecret(actual: string, expected: string): boolean {
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function handleWebhook(raw: Buffer, event: string): Promise<void> {
  try {
    if (event === 'pull_request_review_thread') {
      const payload: unknown = JSON.parse(raw.toString('utf8'));
      const wake = resolvedThreadWake(event, payload);
      if (!wake || !allowed(wake.owner, wake.repo)) return;
      const key = `${wake.owner}/${wake.repo}#${wake.number}`;
      let token: string;
      try {
        token = await auth.installationToken(wake.owner, wake.repo);
      } catch (error) {
        if (error instanceof HttpError && !error.transient) {
          logLine(key, `wake token failed: ${errorText(error)}`);
          return;
        }
        logLine(key, `wake token error: ${errorText(error)}; retrying in 5 s`);
        await new Promise<void>((resolve) => setTimeout(resolve, 5_000));
        try {
          token = await auth.installationToken(wake.owner, wake.repo);
        } catch (error) {
          logLine(key, `wake token failed: ${errorText(error)}`);
          return;
        }
      }
      const gh = new GitHub(token, wake.owner, wake.repo);
      await wakeGate(gh, wake, (message) => logLine(key, message));
      return;
    }
    if (event !== 'pull_request' && event !== 'issue_comment') return;
    const payload = JSON.parse(raw.toString('utf8')) as WebhookPayload;
    const handed = handedOver(event, payload);
    if (handed) {
      if (allowed(handed.owner, handed.repo)) await consider(handed.owner, handed.repo, handed.number, false, undefined, undefined, new Set([handed.head]));
      return;
    }
    const owner = payload.repository?.owner?.login;
    const repo = payload.repository?.name;
    if (!owner || !repo || !allowed(owner, repo)) return;
    const asked = askedBy(event, payload, (await auth.appLogin()).replace(/\[bot\]$/, ''));
    if (!asked) return;
    const key = `${asked.owner}/${asked.repo}#${asked.number}`.toLowerCase();
    const log = (message: string) => logLine(key, message);
    const gh = new GitHub(await auth.installationToken(asked.owner, asked.repo), asked.owner, asked.repo);
    // Only someone who can write to the repository asks: anyone else gets no review, no answer, and no
    // place in the queue.
    if (!(await canWrite(gh, asked.request.by))) {
      log(`request ignored: ${asked.request.by} cannot write to the repository`);
      return;
    }
    await acknowledge(gh, asked, log);
    await consider(asked.owner, asked.repo, asked.number, false, asked);
  } catch (error) {
    logLine('webhook', `error: ${errorText(error)}`);
  }
}

const server = createServer((req, res) => {
  void (async () => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200).end('ok');
      return;
    }
    if (req.method === 'POST' && url.pathname === '/review') {
      if (!equalSecret(String(req.headers.authorization ?? ''), `Bearer ${secret}`)) {
        res.writeHead(401).end('unauthorized');
        return;
      }
      const repository = url.searchParams.get('repo') ?? '';
      const numberText = url.searchParams.get('number') ?? '';
      const number = Number(numberText);
      const [owner = '', repo = ''] = repository.split('/');
      if (!repos.includes(repository.toLowerCase()) || !/^[1-9]\d*$/.test(numberText) || !Number.isSafeInteger(number)) {
        res.writeHead(400).end('expected an allowlisted repo=owner/name and positive number');
        return;
      }
      res.writeHead(202).end('accepted');
      setImmediate(() => { void consider(owner, repo, number, true); });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/webhook') {
      const event = String(req.headers['x-github-event'] ?? '');
      // The body is buffered before its signature can be checked: cap it so an unsigned flood cannot exhaust memory (GitHub caps payloads at 25 MB; a pull request event is far smaller).
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buf.length;
        if (size > MAX_BODY) {
          res.writeHead(413).end('payload too large');
          req.destroy();
          return;
        }
        chunks.push(buf);
      }
      const raw = Buffer.concat(chunks);
      const expected = `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;
      if (!equalSecret(String(req.headers['x-hub-signature-256'] ?? ''), expected)) {
        res.writeHead(401).end('unauthorized');
        return;
      }
      res.writeHead(event === 'ping' ? 200 : 202).end(event === 'ping' ? 'ok' : 'accepted');
      if (event === 'pull_request_review_thread') {
        // Track before the deferred handler starts: shutdown waits for an accepted wake, up to its 10 s bound.
        const pending = new Promise<void>((resolve) => {
          setImmediate(() => { resolve(handleWebhook(raw, event)); });
        });
        pendingWakes.add(pending);
        try {
          await pending;
        } finally {
          pendingWakes.delete(pending);
        }
      } else setImmediate(() => { void handleWebhook(raw, event); });
      return;
    }
    res.writeHead(404).end('not found');
  })().catch((error: unknown) => {
    logLine('http', `error: ${errorText(error)}`);
    if (!res.headersSent) res.writeHead(400);
    res.end();
  });
});

server.on('error', (error) => {
  logLine('server', `error: ${errorText(error)}`);
});
server.listen(port, () => logLine('server', `listening on ${port}`));
const firstSweep = setTimeout(() => { void sweep(); }, 30_000);
const sweepTimer = setInterval(() => { void sweep(); }, sweepMs);

process.once('SIGTERM', () => {
  stopping = true;
  clearTimeout(firstSweep);
  clearInterval(sweepTimer);
  server.close(() => {
    void Promise.allSettled([...pendingWakes]).then(() => process.exit(0));
  });
  // Bound shutdown if an incoming connection or a pending wake never finishes.
  setTimeout(() => {
    server.closeAllConnections();
    process.exit(0);
  }, 10_000).unref();
});
