import { anchor, annotate, comparePaths, numbered, pack, reviewable, weight, type Annotated, type FileDiff, type Unit } from './diff.ts';
import type { Api } from './github.ts';
import { ASKED_MARK, COPILOT_LOGIN, LIST_CUT, LOVABLE_MARK, UNREAD_HEADING, unreadItem, type LovableFailure } from './model.ts';
import { ASK_LABEL } from './reviewer.ts';
import {
  COMPARE_SCHEMA,
  COMPARE_SYSTEM,
  comparePrompt,
  CROSS_SYSTEM,
  crossPrompt,
  FACTS_PER_PART,
  FINDER_SYSTEM,
  finderPrompt,
  FINDINGS_FACTS_SCHEMA,
  FINDINGS_SCHEMA,
  VERDICTS_SCHEMA,
  VERIFIER_SYSTEM,
  verifierPrompt,
  type CandidateText,
  type ChunkText,
  type PullRequestText,
  type Severity,
} from './prompts.ts';
import { RelayError, type Effort, type JsonAnswer, type Relay, type RelayFailure } from './relay.ts';

/**
 * The review the gate has the Lovable relay write when Copilot cannot: the most a relay call allows,
 * many times over. Every changed file is read in chunks that fit one call, with its whole content when it
 * fits; each chunk first by one model (every chunk has its first reader before any gets a second), then by
 * the other family and a third model while time remains; the diff as a whole once more
 * for what only shows across files (each file's start only, past its size limit), and the parts compared on
 * what each defines, assumes or promises; and every candidate is checked against the code by a verifier
 * before it becomes a thread — an important one time left unjudged still gets its thread, said
 * unverified. What a model cites is anchored on a line GitHub accepts, or goes into the review's body.
 */

export interface ModelSpec {
  id: string;
  label: string;
  /** Efforts tried in turn: a call that times out at one is asked again at the next. */
  ladder: readonly Effort[];
  /** The calls whose timeouts move where this ladder starts: the model's, when unset. */
  lane?: string;
}

/**
 * The models, measured through the relay on 2026-11-19 on the same 2,400-token file: GPT-6.1 terra
 * thought 2,200 tokens at `high` in 40 s, GPT-6.1 sol 2,000 in 60 s, GPT-6 astra 2,200 in 78 s;
 * Gemini 4 argon answered in 9 to 11 s at `medium` or `low` and never within the relay's 126 s at
 * `high`; Gemini 3.8 Flash, the relay's default elsewhere, timed out on that review at every effort.
 */
export const DEEP: ModelSpec = { id: 'openai/gpt-6.2-astra', label: 'GPT-6.2 astra', ladder: ['high', 'medium', 'low'] };
export const SECOND: ModelSpec = { id: 'openai/gpt-6.2-sol', label: 'GPT-6.2 sol', ladder: ['high', 'medium', 'low'] };
export const WIDE: ModelSpec = { id: 'google/gemini-4-argon', label: 'Gemini 4 argon', ladder: ['medium', null] };
/**
 * The deep model on the calls over the whole pull request (the cross-file pass, the comparison of the parts'
 * notes), from medium and in a lane of their own. Measured 2026-12-21 on garmlink #279: at high, 4 calls of 4
 * timed out (19,000 to 36,000 tokens: the cross-file pass in two runs, the two comparisons), medium answered
 * in 12 to 24 s; and their timeouts, counted with the chunks', took high away from every chunk of the depth.
 */
export const WHOLE: ModelSpec = { ...DEEP, ladder: ['medium', 'low'], lane: 'whole' };

export interface Limits {
  /** Characters of diff and content in one chunk. */
  chunk: number;
  /** Characters of diff the cross-file pass reads. */
  cross: number;
  /** Relay calls at once: Lovable's terms ask for moderate, personal rates. */
  concurrency: number;
  /**
   * The time a phase allows each round of `concurrency` calls, to size its budget to the work: the second
   * opinions get `ceil(calls / concurrency)` of these from the end of the first readers, the verification as
   * much from the end of the search — never less than `find` and `verify` from the start of the review.
   */
  call: number;
  /** From the start of the review: the least time the second opinions and the verification each get. */
  find: number;
  verify: number;
  /**
   * From the start of the review: no call at all starts past this. The first readers have no time of their
   * own: like every search call they start before `ceiling - reserve`, and obey the relay's health (`sick`,
   * `passes`): a chunk no model read is a gap in the review, a second opinion is not. The Actions job sets it
   * under its own timeout; the reviewer app, outside Actions, keeps the default.
   */
  ceiling: number;
  /**
   * Before the ceiling, the time kept for the verification: no search call starts past `ceiling - reserve`, so
   * that a search the relay made slow still leaves its candidates the time to be judged.
   */
  reserve: number;
  /** Passes of the first readers over the chunks still unread, a pause between two, `pause` times its rank. */
  passes: number;
  pause: number;
  /**
   * A pass of the first readers starts no other chunk once this many in a row came back unread: the relay is
   * failing. The chunks already under way still end, so such a pass tries up to `sick + concurrency - 1`.
   */
  sick: number;
  /** Threads one review opens at most; the rest goes into its body. */
  threads: number;
  /** Candidates one verification call judges. */
  batch: number;
}

export const LIMITS: Limits = {
  chunk: 36_000,
  cross: 90_000,
  concurrency: 3,
  call: 90_000,
  find: 10 * 60_000,
  verify: 12 * 60_000,
  ceiling: 3 * 60 * 60_000,
  reserve: 15 * 60_000,
  passes: 3,
  pause: 60_000,
  sick: 6,
  threads: 25,
  batch: 10,
};

/** The repository's instructions to reviewers and agents, read at the head, each cut to this size. */
const GUIDANCE_FILES = ['.github/copilot-instructions.md', 'AGENTS.md', 'CLAUDE.md'];
const GUIDANCE_MAX = 12_000;
/** A file longer than this goes without its content. */
const CONTENT_MAX = 150_000;
/** `GET /pulls/{n}/files` lists 3,000 files at most, 100 a page. */
const FILE_PAGES = 30;

export type LovableOutcome =
  /**
   * The review is posted; `threads` of its findings opened a thread each. `read` and `unread` count the files
   * it read and the files no model could read (listed in its body under UNREAD_HEADING).
   */
  | { kind: 'reviewed'; threads: number; line: string; read: number; unread: number }
  /**
   * No review: the relay could not give one. When it stopped halfway (no credit, token refused), what it
   * had found may be posted for information, without counting as the review: `threads` it opened.
   */
  | { kind: 'failed'; failure: LovableFailure; threads: number; line: string }
  /** The head moved while the gate read it: nothing is posted, the run for the new head reviews it. */
  | { kind: 'moved' }
  /**
   * Copilot reviewed while the relay worked: nothing is posted (the relay is the stand-in, never the second
   * reader). `commit`: the head the relay read when one of its reviews names it, else the version the last
   * one names (empty when REST gives none).
   */
  | { kind: 'copilot'; commit: string };

interface Finding {
  path: string;
  line: number;
  severity: Severity;
  category: string;
  title: string;
  explanation: string;
  fix: string;
}

/** A place in the diff: a file and a new-file line. */
interface Place {
  path: string;
  line: number;
}

interface Candidate extends Finding {
  id: number;
  by: string;
  /** The other side, when the finding is a disagreement between two places. */
  other?: Place;
}

export interface Final extends Finding {
  by: string;
  verified: boolean;
  other?: Place;
}

/** What a part defines, assumes or promises that another part must agree with, as its first reader noted it. */
interface Note {
  /** 1-based, as the models see it. */
  part: number;
  key: string;
  path: string;
  line: number;
  fact: string;
}

interface Reviewed {
  path: string;
  ann: Annotated;
}

interface Gathered {
  text: PullRequestText;
  reviewed: Reviewed[];
  units: Unit[];
  skipped: string[];
}

/** A text file at `ref`, or null: absent, binary, or over the contents API's 1 MB. */
export async function readText(gh: Api, path: string, ref: string): Promise<string | null> {
  const encoded = path.split('/').map(encodeURIComponent).join('/');
  const res = await gh.rest<{ type?: string; encoding?: string; content?: string } | null>('GET', gh.repoPath(`/contents/${encoded}?ref=${ref}`));
  if (res.status !== 200 || res.data?.type !== 'file' || res.data.encoding !== 'base64' || !res.data.content) return null;
  const text = Buffer.from(res.data.content, 'base64').toString('utf8');
  return text.includes('\u0000') ? null : text;
}

/** Runs `work` over `items`, `n` at a time. */
async function each<T>(items: readonly T[], n: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++] as T;
      await work(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
}

async function gather(gh: Api, number: number, head: string): Promise<Gathered | null> {
  const pr = await gh.rest<{ title?: string; body?: string | null; head?: { sha?: string }; changed_files?: number } | null>(
    'GET',
    gh.repoPath(`/pulls/${number}`),
  );
  if (pr.status !== 200 || pr.data?.head?.sha !== head) return null;
  const files: FileDiff[] = [];
  for (let page = 1; page <= FILE_PAGES; page++) {
    const res = await gh.rest<{ filename: string; status: string; patch?: string }[]>(
      'GET',
      gh.repoPath(`/pulls/${number}/files?per_page=100&page=${page}`),
    );
    // An outage or a rate limit throws in the client; a list GitHub will not give (a 422) is no review of
    // an empty pull request either: the relay's failure, said in the note.
    if (res.status !== 200 || !Array.isArray(res.data)) throw new Error(`fichiers de la PR refusés par GitHub (${res.status})`);
    const listed = res.data;
    files.push(...listed.map((f) => ({ path: f.filename, status: f.status, patch: f.patch ?? null })));
    if (listed.length < 100) break;
  }
  // GitHub lists 3,000 files at most, answering 200 all the same: the files past them would be neither
  // read nor named as unread, under a mark that says the pull request was reviewed.
  const expected = pr.data?.changed_files;
  if (typeof expected === 'number' && files.length < expected) throw new Error(`liste des fichiers incomplète (${files.length} sur ${expected})`);
  const kept = files.filter(reviewable);
  const skipped = files.filter((f) => !reviewable(f)).map((f) => f.path);
  const contents = new Map<string, string | null>();
  await each(kept, 6, async (f) => {
    const text = await readText(gh, f.path, head);
    contents.set(f.path, text !== null && text.length <= CONTENT_MAX ? numbered(text) : null);
  });
  const guidance: string[] = [];
  for (const path of GUIDANCE_FILES) {
    const text = await readText(gh, path, head);
    if (text?.trim()) guidance.push(`--- ${path}${text.length > GUIDANCE_MAX ? ' (cut)' : ''} ---\n${text.slice(0, GUIDANCE_MAX)}`);
  }
  const reviewed = kept.map((f) => ({ path: f.path, ann: annotate(f.patch ?? '') }));
  return {
    text: {
      repository: `${gh.owner}/${gh.repo}`,
      title: pr.data.title ?? '',
      description: pr.data.body ?? '',
      guidance: guidance.join('\n\n'),
      unshown: files.filter((f) => !reviewable(f)).map((f) => `${f.path} (${f.status})`),
    },
    reviewed,
    units: reviewed.map((r) => ({ path: r.path, diff: r.ann.text, content: contents.get(r.path) ?? null })),
    skipped,
  };
}

/** The new-file lines a unit's diff shows, read back from its annotation. */
function unitLines(u: Unit): Set<number> {
  return new Set([...u.diff.matchAll(/^ *(\d+) [+ ] /gm)].map((m) => Number(m[1])));
}

const SEVERITIES: readonly Severity[] = ['high', 'medium', 'low'];
const RANK: Record<Severity, number> = { high: 0, medium: 1, low: 2 };

/** A model's finding, or null when it lacks what a thread needs. */
function asFinding(raw: unknown): Finding | null {
  const f = raw as Partial<Record<keyof Finding, unknown>> | null;
  if (!f || typeof f.path !== 'string' || typeof f.title !== 'string' || typeof f.explanation !== 'string') return null;
  const line = Number(f.line);
  if (!Number.isInteger(line) || line < 1 || !f.title.trim()) return null;
  return {
    path: f.path.trim().replace(/^\.?\//, ''),
    line,
    severity: SEVERITIES.includes(f.severity as Severity) ? (f.severity as Severity) : 'medium',
    category: typeof f.category === 'string' ? f.category : '',
    title: f.title.trim(),
    explanation: f.explanation.trim(),
    fix: typeof f.fix === 'string' ? f.fix.trim() : '',
  };
}

interface Tally {
  calls: number;
  ok: number;
  failures: Partial<Record<RelayFailure, number>>;
  prompt: number;
  completion: number;
  reasoning: number;
  /** Model as the gateway named it → effort it answered at. */
  answered: Map<string, Set<string>>;
}

/** The calls of one review: the effort ladder, the shared stop on no credit or a refused token, the tally. */
class Session {
  readonly tally: Tally = { calls: 0, ok: 0, failures: {}, prompt: 0, completion: 0, reasoning: 0, answered: new Map() };
  fatal: RelayError | null = null;
  readonly #relay: Relay;
  readonly #clock: () => number;
  readonly #log: (line: string) => void;
  readonly #concurrency: number;
  /** Per lane of calls (a model's, unless its spec names another), the rung they start at: lowered after two timeouts at one rung. */
  readonly #start = new Map<string, number>();
  readonly #timeouts = new Map<string, number>();

  constructor(relay: Relay, clock: () => number, log: (line: string) => void, concurrency: number) {
    this.#relay = relay;
    this.#clock = clock;
    this.#log = log;
    this.#concurrency = concurrency;
  }

  /** One answer from `spec`, down its effort ladder; null when every rung failed or time ran out. */
  async ask<T>(spec: ModelSpec, task: string, system: string, user: string, schema: object, deadline: number): Promise<JsonAnswer<T> | null> {
    const lane = spec.lane ?? spec.id;
    for (let rung = this.#start.get(lane) ?? 0; rung < spec.ladder.length; rung++) {
      if (this.fatal || this.#clock() >= deadline) return null;
      const effort = spec.ladder[rung] ?? null;
      this.tally.calls++;
      try {
        const a = await this.#relay.json<T>({ model: spec.id, effort, system, user, schema });
        this.tally.ok++;
        this.tally.prompt += a.usage.prompt;
        this.tally.completion += a.usage.completion;
        this.tally.reasoning += a.usage.reasoning;
        const efforts = this.tally.answered.get(a.model) ?? new Set();
        efforts.add(effort ?? 'défaut');
        this.tally.answered.set(a.model, efforts);
        this.#log(`  ${task} · ${spec.label} ${effort ?? 'défaut'} → ${Math.round(a.ms / 1000)} s, ${a.usage.prompt} → ${a.usage.completion} jetons`);
        return a;
      } catch (err) {
        const e = err instanceof RelayError ? err : new RelayError('error', 0, err instanceof Error ? err.message : String(err));
        this.tally.failures[e.kind] = (this.tally.failures[e.kind] ?? 0) + 1;
        this.#log(`  ${task} · ${spec.label} ${effort ?? 'défaut'} → ${e.kind} (${e.message})`);
        if (e.kind === 'credits' || e.kind === 'token') {
          this.fatal = e;
          return null;
        }
        if (e.kind === 'rate') return null;
        if (e.kind === 'timeout') {
          const key = `${lane}#${rung}`;
          const n = (this.#timeouts.get(key) ?? 0) + 1;
          this.#timeouts.set(key, n);
          if (n >= 2 && (this.#start.get(lane) ?? 0) <= rung) this.#start.set(lane, rung + 1);
        }
      }
    }
    return null;
  }

  /** Every model starts at the top of its ladder again: after a pause, or for another kind of call, the relay may answer as before. */
  fresh(): void {
    this.#start.clear();
    this.#timeouts.clear();
  }

  /**
   * Runs the tasks in order, a few at a time; none starts past `deadline`, after a fatal answer, or once
   * `stop` says so. Returns how many did their work: a task that finds nothing left to do answers 'skipped'.
   */
  async run(tasks: (() => Promise<unknown>)[], deadline: number, stop: () => boolean = () => false): Promise<number> {
    let started = 0;
    await each(tasks, this.#concurrency, async (task) => {
      if (this.fatal || stop() || this.#clock() >= deadline) return;
      if ((await task()) !== 'skipped') started++;
    });
    return started;
  }
}

/** Every page of a REST list (`path` already holds a query), 30 pages at most; `complete` false when a page failed or the 30 were full. */
async function listAll<T>(gh: Api, path: string): Promise<{ items: T[]; complete: boolean }> {
  const items: T[] = [];
  for (let page = 1; page <= 30; page++) {
    const r = await gh.rest<T[] | null>('GET', `${path}&page=${page}`);
    if (r.status !== 200) return { items, complete: false };
    const list = r.data ?? [];
    items.push(...list);
    if (list.length < 100) return { items, complete: true };
  }
  return { items, complete: false };
}

/**
 * `path:line` of each thread our reviews of `head` opened, asked or standing in: their mark names the head.
 * A list GitHub serves in part leaves the lines it did not serve open to a second thread, said in the log:
 * a thread twice is better than findings kept off their lines.
 */
async function threadedLines(gh: Api, number: number, head: string, log: (line: string) => void): Promise<Set<string>> {
  const marks = [LOVABLE_MARK, ASKED_MARK].map((mark) => `${mark} head=${head} `);
  const ours = new Set<number>();
  const reviews = await listAll<{ id?: number; body?: string | null }>(gh, gh.repoPath(`/pulls/${number}/reviews?per_page=100`));
  for (const r of reviews.items) {
    if (typeof r.id === 'number' && marks.some((m) => (r.body ?? '').startsWith(m))) ours.add(r.id);
  }
  const lines = new Set<string>();
  const comments = ours.size === 0 ? { items: [], complete: true } : await listAll<{ pull_request_review_id?: number | null; path?: string; line?: number | null }>(gh, gh.repoPath(`/pulls/${number}/comments?per_page=100`));
  for (const c of comments.items) {
    if (typeof c.pull_request_review_id === 'number' && ours.has(c.pull_request_review_id) && c.path && typeof c.line === 'number') lines.add(`${c.path}:${c.line}`);
  }
  if (!reviews.complete || !comments.complete) log('Lovable : fils déjà ouverts lus en partie (GitHub), une ligne déjà commentée peut en recevoir un second');
  return lines;
}

const SEVERITY_LABEL: Record<Severity, string> = { high: 'importante', medium: 'moyenne', low: 'mineure' };

/** GitHub refuses (422) a review whose body or comment passes 65,536 characters: each part is cut well below. */
const COMMENT_MAX = 8_000;
const ITEM_MAX = 1_500;
const LIST_MAX = 15_000;
/** A comment on the pull request holds 65,536 characters too: the findings a review's body cannot hold go into comments of this size. */
const FOLLOW_MAX = 60_000;

const cut = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/** The items that fit in `max` characters, then one line saying how many were cut. */
function fit(items: string[], max: number): string[] {
  const kept: string[] = [];
  let size = 0;
  for (const [i, item] of items.entries()) {
    if (size + item.length + 1 > max) {
      kept.push(`${LIST_CUT} ${items.length - i} de plus, coupée(s) : GitHub limite la taille d’une revue.`);
      break;
    }
    kept.push(item);
    size += item.length + 1;
  }
  return kept;
}

/** Findings the review's body cannot hold, under the heading of the list they come from: posted after it, in comments of their own. */
interface Rest {
  heading: string;
  items: string[];
}

/** The findings that fit in `max` characters, then one line saying the others follow the review; the others go into `rest`. */
function spill(heading: string, items: string[], max: number, rest: Rest[]): string[] {
  const kept: string[] = [];
  let size = 0;
  for (const [i, item] of items.entries()) {
    if (size + item.length + 1 > max) {
      kept.push(`- … et ${items.length - i} de plus, postées en commentaire à la suite de cette revue, si GitHub les accepte : il limite la taille d’une revue.`);
      rest.push({ heading, items: items.slice(i) });
      break;
    }
    kept.push(item);
    size += item.length + 1;
  }
  return kept;
}

/**
 * The comments that carry a review's `rest`, each under `FOLLOW_MAX` characters, a list's heading repeated
 * where a comment starts in it. A mention in a finding is defused (a zero-width space after the `@`), where GitHub
 * would read one: after a non-word character, outside a code span, as `mentionsApp` reads them. A comment the script
 * posts with a person's token that names the reviewer app would ask it for a review, and any other would notify
 * whoever it names; an address or a code span is left as it is.
 */
function followUps(head: string, rest: readonly Rest[]): string[] {
  const opening = (n: number) => '### Relecture Lovable, suite' + (n > 1 ? ' (' + n + ')' : '') + '\nRemarques de la revue de `' + head.slice(0, 7) + '` ci-dessus que GitHub ne la laisse pas contenir.';
  const comments: string[] = [];
  let lines: string[] = [];
  let size = 0;
  for (const { heading, items } of rest) {
    let started = false;
    for (const raw of items) {
      const item = raw.replace(/(`+)[\s\S]*?\1|(^|[^\w@/.-])@(?=[A-Za-z0-9])/g, (match, ticks: string | undefined, before: string) => (ticks ? match : `${before}@\u200b`));
      if (lines.length > 0 && size + item.length + 1 + (started ? 0 : heading.length + 2) > FOLLOW_MAX) {
        comments.push(lines.join('\n'));
        lines = [];
        started = false;
      }
      if (lines.length === 0) {
        lines = [opening(comments.length + 1)];
        size = lines[0]!.length;
      }
      for (const l of started ? [item] : ['', heading, item]) {
        lines.push(l);
        size += l.length + 1;
      }
      started = true;
    }
  }
  if (lines.length > 0) comments.push(lines.join('\n'));
  return comments;
}

/** Post a review's follow-up comments in order. Best effort: the review is posted, a comment that fails stops the rest. Returns how many were posted. */
async function follow(gh: Api, number: number, comments: readonly string[], log: (line: string) => void): Promise<number> {
  for (const [i, body] of comments.entries()) {
    try {
      const res = await gh.rest('POST', gh.repoPath(`/issues/${number}/comments`), { body });
      if (res.status !== 200 && res.status !== 201) throw new Error(`POST /issues/${number}/comments: ${res.status}`);
    } catch (error) {
      log(`Lovable : commentaire de suite ${i + 1}/${comments.length} refusé (${error instanceof Error ? error.message : String(error)}), les remarques qu’il portait et les suivantes ne sont pas publiées`);
      return i;
    }
  }
  return comments.length;
}

function commentBody(f: Final): string {
  return cut(
    [
      `**${f.title}** · ${SEVERITY_LABEL[f.severity]}${f.verified ? '' : ' · non vérifiée (temps ou relais épuisé avant la vérification)'}`,
      '',
      f.explanation,
      ...(f.other ? ['', `**Autre côté** : \`${f.other.path}:${f.other.line}\``] : []),
      ...(f.fix ? ['', `**Correctif proposé** : ${f.fix}`] : []),
      '',
      `<sub>Relecture Lovable · ${f.by}${f.category ? ` · ${f.category}` : ''}</sub>`,
    ].join('\n'),
    COMMENT_MAX,
  );
}

const listItem = (f: Final) =>
  cut(
    `- \`${f.path}:${f.line}\`${f.other ? ` (et \`${f.other.path}:${f.other.line}\`)` : ''} — **${f.title}** (${SEVERITY_LABEL[f.severity]}${f.verified ? '' : ', non vérifiée'}). ${f.explanation}${f.fix ? ` *Correctif proposé :* ${f.fix}` : ''}`,
    ITEM_MAX,
  );

type Thread = Final & { onAdded: boolean };

/**
 * Post the review. GitHub refuses the whole review (422) when one comment's line does not resolve in
 * the diff: the comments on context lines then go into the body, then all of them. Returns how many
 * threads the posted review opened, and the findings its body could not hold.
 */
async function post(gh: Api, number: number, head: string, threads: Thread[], body: (inBody: Final[]) => { text: string; rest: Rest[] }): Promise<{ threads: number; rest: Rest[] }> {
  const strict = threads.filter((t) => t.onAdded);
  const attempts = [threads, ...(strict.length < threads.length ? [strict] : []), ...(threads.length > 0 ? [[]] : [])];
  for (const posted of attempts) {
    const { text, rest } = body(threads.filter((t) => !posted.includes(t)));
    const res = await gh.rest('POST', gh.repoPath(`/pulls/${number}/reviews`), {
      commit_id: head,
      event: 'COMMENT',
      body: text,
      comments: posted.map((t) => ({ path: t.path, line: t.line, side: 'RIGHT', body: commentBody(t) })),
    });
    if (res.status === 200 || res.status === 201) return { threads: posted.length, rest };
    if (res.status !== 422) throw new Error(`POST /pulls/${number}/reviews: ${res.status}`);
  }
  throw new Error(`POST /pulls/${number}/reviews: 422`);
}

/** The other side a comparer gave a finding, when it names one. */
function placeOf(raw: unknown): Place | undefined {
  const o = raw as { other_path?: unknown; other_line?: unknown } | null;
  const line = Number(o?.other_line);
  if (!o || typeof o.other_path !== 'string' || !o.other_path.trim() || !Number.isInteger(line) || line < 1) return undefined;
  return { path: o.other_path.trim().replace(/^\.?\//, ''), line };
}

/** The facts a first reader noted on its part: those on a file of the part, each cut short, `FACTS_PER_PART` at most. */
function asNotes(raw: unknown, part: number, paths: ReadonlySet<string>): Note[] {
  if (!Array.isArray(raw)) return [];
  const notes: Note[] = [];
  for (const item of raw) {
    const f = item as Partial<Record<keyof Note, unknown>> | null;
    const line = Number(f?.line);
    if (!f || typeof f.key !== 'string' || typeof f.fact !== 'string' || typeof f.path !== 'string' || !Number.isInteger(line) || line < 1) continue;
    const path = f.path.trim().replace(/^\.?\//, '');
    const key = f.key.replace(/\s+/g, ' ').trim();
    const fact = f.fact.replace(/\s+/g, ' ').trim();
    if (!paths.has(path) || !key || !fact) continue;
    notes.push({ part, key: cut(key, 120), path, line, fact: cut(fact, 240) });
    if (notes.length === FACTS_PER_PART) break;
  }
  return notes;
}

/**
 * The notes in calls of at most `max` characters, sorted by what they are about so that the notes on one
 * thing sit side by side: a call breaks between two subjects, inside one only when it alone is too long.
 */
function sheets(notes: readonly Note[], max: number): string[][] {
  const sorted = [...notes].sort((a, b) => comparePaths(a.key, b.key) || a.part - b.part || comparePaths(a.path, b.path) || a.line - b.line);
  const subjects: string[][] = [];
  let subject: string | null = null;
  for (const n of sorted) {
    if (n.key.toLowerCase() !== subject) {
      subjects.push([]);
      subject = n.key.toLowerCase();
    }
    subjects.at(-1)?.push(`[part ${n.part}] ${n.key} · ${n.path}:${n.line} — ${n.fact}`);
  }
  const out: string[][] = [];
  let size = 0;
  for (const lines of subjects) {
    const whole = lines.reduce((n, l) => n + l.length + 1, 0);
    if (out.length === 0 || (size > 0 && size + whole > max)) {
      out.push([]);
      size = 0;
    }
    for (const l of lines) {
      if (size > 0 && size + l.length + 1 > max) {
        out.push([]);
        size = 0;
      }
      out.at(-1)?.push(l);
      size += l.length + 1;
    }
  }
  return out;
}

export interface ReviewInput {
  number: number;
  head: string;
  /** Why Copilot did not review, as the gate words it; or why the review was asked, when `askedBy` is set. */
  why: string;
  /**
   * Who asked for this review on the pull request (a comment mentioning the reviewer app, or its ask label).
   * An asked review carries ASKED_MARK, which the gate does not count as the pull request's review, and is
   * written even over Copilot's: only an unasked one gives way when Copilot reviewed meanwhile.
   */
  askedBy?: string;
  /**
   * The continuation of a review that left files unread: only these paths are read, and the whole-diff pass
   * is not run again (the first review did it). What the first review found stays its own threads.
   */
  only?: readonly string[];
  /**
   * With `only`: the review before listed its unread files in path order and its list was cut for GitHub's
   * size limit, after this path. Every file sorting after it is read too, the ones it had read included.
   */
  after?: string;
}

export interface ReviewOptions {
  clock?: () => number;
  /** Waits between two passes of the first readers; a test moves its clock instead. */
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  limits?: Partial<Limits>;
  /**
   * Every finding the review kept, and every one left unjudged, before the head is checked again and before
   * anything is cut to fit GitHub's limits: the script that runs a review by hand saves them all.
   */
  report?: (found: { kept: Final[]; unjudged: Final[] }) => void;
}

const seconds = (ms: number) => `${Math.round(ms / 1000)} s`;

/** Has the relay review the pull request's head, and posts that review. */
export async function reviewWithLovable(gh: Api, relay: Relay, input: ReviewInput, opts: ReviewOptions = {}): Promise<LovableOutcome> {
  const clock = opts.clock ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const log = opts.log ?? (() => undefined);
  const limits = { ...LIMITS, ...opts.limits };
  const t0 = clock();
  const ceiling = t0 + limits.ceiling;
  /** No search call starts past this: the rest, up to the ceiling, is the verification's. */
  const searchEnd = ceiling - limits.reserve;
  /** A phase's deadline: a round of `limits.call` per `concurrency` calls from `from`, at least `least` from the start, never past `cap`. */
  const budget = (from: number, calls: number, least: number, cap: number) =>
    Math.min(cap, Math.max(t0 + least, from + Math.ceil(calls / limits.concurrency) * limits.call));
  const g = await gather(gh, input.number, input.head);
  if (!g) return { kind: 'moved' };

  // A continuation reads the files an earlier review left unread and nothing else; the models still see the
  // names of all the pull request's files.
  const scope = input.only ? new Set(input.only) : null;
  const after = input.after;
  const inScope = (path: string) => !scope || scope.has(path) || (after !== undefined && comparePaths(path, after) > 0);
  const targets = g.reviewed.filter((r) => inScope(r.path));
  const chunks = pack(g.units.filter((u) => inScope(u.path)), limits.chunk);
  const allFiles = g.reviewed.map((r) => r.path);
  const chunkTexts: ChunkText[] = chunks.map((units, i) => ({ part: `part ${i + 1} of ${chunks.length}`, allFiles, files: units }));
  const session = new Session(relay, clock, log, limits.concurrency);
  const cross = !scope && g.reviewed.length > 1;
  // The parts are compared on what each defines, assumes or promises: its first reader notes it with its
  // findings. Two parts of one file split for its size are parts all the same.
  const compare = !scope && chunks.length > 1;
  const notes = new Map<number, Note[]>();
  log(`Lovable : ${targets.length} fichier(s) en ${chunks.length} lot(s), ${g.skipped.length} ignoré(s)${scope ? ' (suite : les fichiers non relus)' : ''}`);

  // Search. Coverage first: every chunk gets a first reader before any gets a second (2026-12-14, garmlink
  // #237: 41 chunks each read by two families in turn, the six minutes ran out on the sixteenth and the
  // files of the other twenty-five were never read). The first readers answer to no clock but the search's end
  // (2026-12-21, garmlink #279: 94 chunks, a fixed time read 18 of 170 files): a pass stops only when the
  // relay fails on `sick` chunks in a row, and the chunks still unread get another pass after a pause, while
  // a pass reads something new. Then depth, in a time sized to the chunks: the deep family on each chunk it
  // has not read, the diff as a whole once (each file's start, past its limit), the parts' notes compared, then
  // the third reader while time remains.
  const candidates: Candidate[] = [];
  let finders = 0;
  /** The chunks at least one model read: the files of any other go into the review as not read. */
  const read = new Set<number>();
  /** The chunks the deep family read, so that the depth pass does not ask it twice. */
  const deepRead = new Set<number>();
  /** A search call; true when it answered a list of findings. */
  const find = (spec: ModelSpec, task: string, system: string, user: string, chunk: number | null, deadline: number, schema: object = FINDINGS_SCHEMA) => async (): Promise<boolean> => {
    const a = await session.ask<{ findings?: unknown[]; facts?: unknown } | null>(spec, task, system, user, schema, deadline);
    // Only a list of findings is a search done, an empty one included: an answer off the schema read nothing.
    const found = a?.value?.findings;
    if (!Array.isArray(found)) {
      if (a) log(`  ${task} : réponse hors schéma, comptée comme un échec`);
      return false;
    }
    finders++;
    if (chunk !== null) {
      read.add(chunk);
      if (spec.id === DEEP.id) deepRead.add(chunk);
      const facts = a?.value?.facts;
      if (schema === FINDINGS_FACTS_SCHEMA && Array.isArray(facts) && !notes.has(chunk)) notes.set(chunk, asNotes(facts, chunk + 1, new Set(chunks[chunk]?.map((u) => u.path))));
    }
    for (const raw of found) {
      const f = asFinding(raw);
      const other = placeOf(raw);
      const between = other && (other.path !== f?.path || other.line !== f?.line) ? { other } : {};
      if (f) candidates.push({ ...f, id: candidates.length + 1, by: spec.label, ...between });
    }
    return true;
  };
  /** Chunks in a row the first readers left unread, in the current pass. */
  let misses = 0;
  /** How many passes tried each chunk: a pass the relay stopped short tries first the chunks no pass reached. */
  const tries = chunkTexts.map(() => 0);
  /** The fast family on a chunk, the deep one in its place when that fails: a chunk with no reader is a gap. */
  const cover = (c: ChunkText, i: number) => async () => {
    if (read.has(i)) return 'skipped';
    tries[i] = (tries[i] ?? 0) + 1;
    const user = finderPrompt(g.text, c, compare);
    const schema = compare ? FINDINGS_FACTS_SCHEMA : FINDINGS_SCHEMA;
    await find(WIDE, `lot ${i + 1}`, FINDER_SYSTEM, user, i, searchEnd, schema)();
    if (!read.has(i)) await find(DEEP, `lot ${i + 1}`, FINDER_SYSTEM, user, i, searchEnd, schema)();
    misses = read.has(i) ? 0 : misses + 1;
  };
  let passes = 0;
  for (let pass = 1; pass <= limits.passes && chunks.length > 0; pass++) {
    const before = read.size;
    if (pass > 1) {
      const wait = limits.pause * (pass - 1);
      if (read.size === chunks.length || session.fatal || clock() + wait >= searchEnd) break;
      log(`Lovable : ${chunks.length - read.size} lot(s) sans lecteur, nouvelle passe dans ${seconds(wait)}`);
      await sleep(wait);
      // Two timeouts on a rung lower a model's start for the rest of the pass, and a burst of them leaves it
      // no rung: the pause is there for the relay to recover, so the next pass starts every model at the top.
      session.fresh();
    }
    passes = pass;
    misses = 0;
    const order = chunkTexts.map((c, i) => ({ c, i })).filter(({ i }) => !read.has(i));
    order.sort((a, b) => (tries[a.i] ?? 0) - (tries[b.i] ?? 0));
    await session.run(order.map(({ c, i }) => cover(c, i)), searchEnd, () => misses >= limits.sick);
    // A later pass that reads nothing new means the relay is down, not slow: the next would not either.
    if (pass > 1 && read.size === before) break;
  }
  /** Whether the search's time, rather than the relay, ended the first readers. */
  const timeUp = clock() >= searchEnd;

  const noted = [...notes.values()].flat();
  const notedParts = new Set(noted.map((n) => n.part)).size;
  const comparing = notedParts > 1 ? sheets(noted, limits.cross) : [];
  if (comparing.length > 0) {
    log(`Lovable : ${noted.length} note(s) de ${notedParts} lot(s) à comparer en ${comparing.length} appel(s), ${read.size - notes.size} lot(s) lu(s) sans fiche lisible`);
  }
  /** The comparison calls that answered. */
  let compared = 0;
  // The deep family's calls set the time: the third reader gets what is left of it.
  const depthBy = budget(clock(), (cross ? 1 : 0) + comparing.length + chunks.length - deepRead.size, limits.find, searchEnd);
  const depth: (() => Promise<unknown>)[] = [];
  /** How much of the diff the cross-file pass shows, when its size limit cut it: said in the body. */
  let crossCut: { percent: number; per: number } | null = null;
  /** Whether the cross-file pass answered: the body says so when it did not. */
  let crossAnswered = false;
  if (cross) {
    const per = Math.floor(limits.cross / g.reviewed.length);
    const cutDiffs = g.reviewed.some((r) => r.ann.text.length > per);
    if (cutDiffs) {
      const total = g.reviewed.reduce((n, r) => n + r.ann.text.length, 0);
      const shown = g.reviewed.reduce((n, r) => n + Math.min(r.ann.text.length, per), 0);
      crossCut = { percent: Math.max(1, Math.floor((100 * shown) / total)), per };
    }
    const diffs = g.reviewed.map((r) => ({ path: r.path, diff: r.ann.text.length > per ? `${r.ann.text.slice(0, per)}\n[… cut]` : r.ann.text }));
    const call = find(WHOLE, 'transversal', CROSS_SYSTEM, crossPrompt(g.text, diffs, cutDiffs), null, depthBy);
    depth.push(async () => {
      crossAnswered = await call();
    });
  }
  comparing.forEach((sheet, k) => {
    const which = comparing.length > 1 ? `call ${k + 1} of ${comparing.length}` : '';
    const call = find(WHOLE, `comparaison ${k + 1}/${comparing.length}`, COMPARE_SYSTEM, comparePrompt(g.text, sheet, which), null, depthBy, COMPARE_SCHEMA);
    depth.push(async () => {
      if (await call()) compared++;
    });
  });
  chunkTexts.forEach((c, i) =>
    depth.push(async () => {
      if (deepRead.has(i)) return 'skipped';
      await find(DEEP, `lot ${i + 1}`, FINDER_SYSTEM, finderPrompt(g.text, c), i, depthBy)();
    }),
  );
  chunkTexts.forEach((c, i) => depth.push(find(SECOND, `lot ${i + 1}`, FINDER_SYSTEM, finderPrompt(g.text, c), i, depthBy)));
  // A relay that read no chunk at all is down: the second opinions would fail the same way.
  const searched = read.size > 0 ? await session.run(depth, depthBy) : 0;

  if (chunks.length > 0 && finders === 0) {
    const failure: LovableFailure = session.fatal?.kind === 'credits' ? 'credits' : session.fatal?.kind === 'token' ? 'token' : 'unavailable';
    return { kind: 'failed', failure, threads: 0, line: `relecture Lovable impossible (${failure}) après ${session.tally.calls} appel(s), ${seconds(clock() - t0)}` };
  }

  // Verification: every candidate against the code of its chunk, by the deep model, else the other
  // family. A model may cite a file outside the chunk it read: it is judged with the chunk that holds it. A
  // disagreement between two chunks is judged with the code of its two sides, apart from its chunks' other
  // candidates: a chunk's reader and the comparer may then both report one defect.
  const lines = chunks.map((units) => units.map((u) => ({ path: u.path, lines: unitLines(u) })));
  const chunkOf = (p: Place) => {
    const exact = lines.findIndex((us) => us.some((u) => u.path === p.path && u.lines.has(p.line)));
    return exact >= 0 ? exact : lines.findIndex((us) => us.some((u) => u.path === p.path));
  };
  const byChunk = new Map<number, Candidate[]>();
  /** Disagreements whose two sides sit in two chunks: judged with the code of both. */
  const between: Candidate[] = [];
  let strays = 0;
  for (const found of candidates) {
    let c = found;
    let i = chunkOf(c);
    let j = c.other ? chunkOf(c.other) : -1;
    // A disagreement anchored outside the diff read is anchored on its other side; a side outside it is
    // no longer named, as no code of it goes to the verifier.
    if (i < 0 && c.other && j >= 0) {
      c = { ...c, path: c.other.path, line: c.other.line, other: { path: found.path, line: found.line } };
      [i, j] = [j, i];
    }
    if (c.other && j < 0) {
      const { other: _, ...anchored } = c;
      c = anchored;
    }
    if (i < 0) strays++;
    else if (j >= 0 && j !== i) between.push(c);
    else byChunk.set(i, [...(byChunk.get(i) ?? []), c]);
  }
  const finals: Final[] = [];
  const unverified: Candidate[] = [];
  let rejected = 0;
  const batches: { text: ChunkText; task: string; list: Candidate[]; judged: boolean }[] = [];
  for (const [i, list] of [...byChunk.entries()].sort((a, b) => a[0] - b[0])) {
    // Sorted by place, so that duplicates of one defect land in the same batch and the verifier merges them.
    const sorted = list.sort((a, b) => comparePaths(a.path, b.path) || a.line - b.line);
    for (let k = 0; k < sorted.length; k += limits.batch) {
      batches.push({ text: chunkTexts[i] as ChunkText, task: `vérif. lot ${i + 1}`, list: sorted.slice(k, k + limits.batch), judged: false });
    }
  }
  // A disagreement is judged with the code of its two sides: the unit of each, as many candidates to a call
  // as fit in two chunks.
  const unitAt = (p: Place): Unit | undefined => {
    const units = chunks[chunkOf(p)] ?? [];
    return units.find((u) => u.path === p.path && unitLines(u).has(p.line)) ?? units.find((u) => u.path === p.path);
  };
  const pairs: { units: Unit[]; list: Candidate[] }[] = [];
  for (const c of between.sort((a, b) => comparePaths(a.path, b.path) || a.line - b.line)) {
    const need = [unitAt(c), c.other && unitAt(c.other)].filter((u): u is Unit => u !== undefined);
    const last = pairs.at(-1);
    const union = [...new Set([...(last?.units ?? []), ...need])];
    if (last && last.list.length < limits.batch && union.reduce((n, u) => n + weight(u), 0) <= 2 * limits.chunk) {
      last.units = union;
      last.list.push(c);
    } else pairs.push({ units: need, list: [c] });
  }
  for (const p of pairs) {
    const files = [...p.units].sort((a, b) => comparePaths(a.path, b.path));
    batches.push({ text: { part: 'the two places each candidate puts side by side', allFiles, files }, task: 'vérif. entre lots', list: p.list, judged: false });
  }
  // Two rounds of calls for each batch, from the end of the search: a long search leaves the verification its
  // own time, and a batch the deep model fails on, or answers off the schema, still has the time to ask the
  // other family.
  const verifyBy = budget(clock(), 2 * batches.length, limits.verify, ceiling);
  // Another kind of call: the rungs the search's timeouts took off are tried again.
  session.fresh();
  const verify = (b: (typeof batches)[number]) => async () => {
    const texts: CandidateText[] = b.list.map(({ by: _, other, ...c }) => (other ? { ...c, other: `${other.path}:${other.line}` } : c));
    const user = verifierPrompt(g.text, b.text, texts);
    const deadline = verifyBy;
    const task = b.task;
    // An answer off the schema judged nothing: the other family is asked, as after a failed call.
    const listed = (spec: ModelSpec) =>
      session.ask<{ verdicts?: unknown[] } | null>(spec, task, VERIFIER_SYSTEM, user, VERDICTS_SCHEMA, deadline).then((a) => {
        const list = a?.value?.verdicts;
        return Array.isArray(list) ? list : null;
      });
    const list = (await listed(DEEP)) ?? (await listed(WIDE));
    if (!list) return;
    b.judged = true;
    const verdicts = new Map<number, unknown>();
    for (const v of list) {
      const id = Number((v as { id?: unknown } | null)?.id);
      if (Number.isInteger(id)) verdicts.set(id, v);
    }
    // The verifier sees the names of every file but the code of these only: a line it gives in another file
    // is a guess, and the finding stays where its finder put it, in a file of this call.
    const shown = new Set(b.text.files.map((u) => u.path));
    for (const c of b.list) {
      const v = verdicts.get(c.id) as { keep?: unknown } | undefined;
      const kept = v?.keep === true ? asFinding(v) : null;
      const f = kept && !shown.has(kept.path) ? { ...kept, path: c.path, line: c.line } : kept;
      if (f) finals.push({ ...f, by: c.by, verified: true, ...(c.other ? { other: c.other } : {}) });
      // Only a verdict that says no rejects: a candidate the verifier passed over, judged without a yes or
      // a no, or kept without the fields a thread needs, stands unverified in its finder's words.
      else if (v?.keep === false) rejected++;
      else unverified.push(c);
    }
  };
  await session.run(batches.map(verify), verifyBy);
  for (const b of batches) if (!b.judged) unverified.push(...b.list);
  if (strays > 0) log(`  ${strays} candidate(s) sur un fichier hors du diff relu, écartée(s)`);

  // A review the relay stopped halfway (no credit, token refused) is not the pull request's review: what
  // it found is posted for information, without the mark the gate counts reviews by.
  const interrupted: LovableFailure | null = session.fatal ? (session.fatal.kind === 'credits' ? 'credits' : 'token') : null;
  if (interrupted && finals.length + unverified.length === 0) {
    return { kind: 'failed', failure: interrupted, threads: 0, line: `relecture Lovable interrompue (${interrupted}), rien de trouvé avant, ${session.tally.calls} appel(s), ${seconds(clock() - t0)}` };
  }

  // Anchoring: a line GitHub accepts, else the body. One thread per line, the most severe; minor ones in
  // the body. An important finding the verifier never judged still gets its thread, said unverified.
  const ann = new Map(g.reviewed.map((r) => [r.path, r.ann]));
  // A continuation reads again some of what a review of this head read (a file split across chunks is read
  // whole, a cut list has every file after its cut read): a line our reviews of the head already hold a
  // thread on gets none again, its finding goes to the body.
  const threaded = scope ? await threadedLines(gh, input.number, input.head, log) : new Set<string>();
  const placed = new Map<string, Thread>();
  const inBody: Final[] = [];
  const asFinal = ({ id: _, ...c }: Candidate): Final => ({ ...c, verified: false });
  opts.report?.({ kept: finals, unjudged: unverified.map(asFinal) });
  const unverifiedHigh = unverified.filter((c) => c.severity === 'high').map(asFinal);
  for (const f of [...finals, ...unverifiedHigh].sort((a, b) => RANK[a.severity] - RANK[b.severity])) {
    const a = ann.get(f.path);
    const at = a ? anchor(f.line, a) : null;
    if (!a || at === null || f.severity === 'low') {
      inBody.push(f);
      continue;
    }
    const key = `${f.path}:${at}`;
    if (!placed.has(key) && !threaded.has(key)) placed.set(key, { ...f, line: at, onAdded: a.added.has(at) });
    else inBody.push(f);
  }
  const threads = [...placed.values()].sort((a, b) => RANK[a.severity] - RANK[b.severity] || comparePaths(a.path, b.path) || a.line - b.line);
  inBody.push(...threads.splice(limits.threads));
  const notVerified = unverified.filter((c) => c.severity === 'medium').map(asFinal);
  const unread = [...new Set(chunks.flatMap((units, i) => (read.has(i) ? [] : units.map((u) => u.path))))];

  const tally = session.tally;
  const answered = [...tally.answered.entries()].map(([m, e]) => `${m} (${[...e].join(', ')})`).join(', ');
  const failures = Object.entries(tally.failures).map(([k, n]) => `${k} ${n}`).join(', ');
  const skipped = g.skipped.slice(0, 12).map((p) => `\`${p}\``).join(', ') + (g.skipped.length > 12 ? '…' : '');
  const body = (refused: Final[]) => {
    const offThread = [...refused, ...inBody];
    const rest: Rest[] = [];
    const offHeading = '#### Hors fil (mineures, sans ligne du diff, sur une ligne déjà commentée, au-delà du plafond de fils, ou refusées par GitHub)';
    const unverifiedHeading = '#### Non vérifiées (temps ou relais épuisé avant la vérification, ou laissées sans verdict par le vérificateur)';
    const text = [
      ...(interrupted
        ? [
            '### Relecture Lovable interrompue',
            `${input.askedBy ? `Relecture demandée sur cette PR par ${input.askedBy}` : scope ? 'Copilot n’a pas relu cette PR' : `Copilot n’a pas relu cette PR (${input.why})`}, et le relais Lovable s’est arrêté en cours de relecture (${interrupted === 'credits' ? 'crédits Lovable épuisés' : 'jeton refusé'}) : voici ce qu’il avait trouvé, pour information. Cette relecture ne compte pas comme la revue de la PR.`,
          ]
        : [
            `${input.askedBy ? ASKED_MARK : LOVABLE_MARK} head=${input.head} -->`,
            '### Relecture Lovable',
            input.askedBy
              ? `Relecture demandée sur cette PR par ${input.askedBy}, faite par le relais Lovable, payé en crédits Lovable. Elle s’ajoute à la revue de la PR, elle ne la remplace pas.`
              : // An unasked continuation's reason is the service's own, in English: the review it continues gave Copilot's.
                `Copilot n’a pas relu cette PR${scope ? '' : ` (${input.why})`} : la porte de fusion l’a fait relire par le relais Lovable, payé en crédits Lovable.`,
          ]),
      ...(scope
        ? [
            '',
            `**Suite d’une relecture précédente** : seuls les ${targets.length} fichier(s) qu’elle n’avait pas relus${after !== undefined ? ' (et, sa liste coupée, tous ceux qui la suivaient)' : ''} sont lus ici ; ses remarques restent dans ses propres fils, et une ligne qu’elle a déjà commentée n’en reçoit pas un second.${input.askedBy ? '' : ' La porte de fusion a pu compter la relecture de cette version avant cette suite : ces fils s’ajoutent à la PR comme ceux de n’importe qui, sans relancer la porte (`gh workflow run merge-gate.yml -f pr=<numéro>` la relance).'}`,
          ]
        : []),
      '',
      targets.length === 0
        ? scope
          ? 'Rien à relire : aucun des fichiers non relus ne figure plus dans le diff relisible de cette PR.'
          : `Rien à relire : ${g.skipped.length} fichier(s), aucun avec un diff écrit à la main (verrous, build, binaires, fichiers supprimés, ou diff trop gros pour que GitHub le montre).`
        : `**${threads.length - refused.length} remarque(s) en fil** sur \`${input.head.slice(0, 7)}\` · ${finals.length} retenue(s) et ${rejected} écartée(s) à la vérification, ${unverified.length} non vérifiée(s), sur ${candidates.length} candidate(s).`,
      ...(unread.length > 0
        ? [
            '',
            // The items follow the heading with no blank line between: `unreadPaths` reads them back from here.
            interrupted
              ? `${UNREAD_HEADING} (relais arrêté avant leur lecture)`
              : `${UNREAD_HEADING} (le relais n’a pas pu les lire en ${passes} passe(s)${timeUp ? ', ou le temps de la recherche est épuisé' : ''} ; une suite de cette relecture relit seulement ceux-là — l’app \`lovable-reviewer\` la lance d’elle-même là où elle est installée, et on peut la demander : commentaire \`@lovable-reviewer\` ou étiquette \`${ASK_LABEL}\`${input.askedBy ? '' : ' ; la relecture compte quand même comme la revue de la PR'})`,
            ...fit(unread.map(unreadItem), LIST_MAX),
          ]
        : []),
      ...(offThread.length > 0 ? ['', offHeading, ...spill(offHeading, offThread.map(listItem), LIST_MAX, rest)] : []),
      ...(notVerified.length > 0 ? ['', unverifiedHeading, ...spill(unverifiedHeading, notVerified.map(listItem), LIST_MAX, rest)] : []),
      '',
      '<details><summary>Comment cette relecture a été faite</summary>',
      '',
      `- ${targets.length - unread.length} fichier(s) relu(s) sur ${targets.length}, en ${chunks.length} lot(s), avec leur contenu entier quand il tient dans un appel${g.skipped.length > 0 ? ` ; ${g.skipped.length} ignoré(s) : ${skipped}` : ''}.`,
      `- Recherche : d’abord chaque lot par ${WIDE.label} (${DEEP.label} s’il échoue), pour qu’aucun fichier ne reste sans lecteur — ${read.size} lot(s) lu(s) sur ${chunks.length}, en ${passes} passe(s) ; puis ${DEEP.label} sur chaque lot${cross ? `, une passe transversale ${crossCut ? `sur le début de chaque fichier seulement (${crossCut.percent} % du diff, ${crossCut.per} caractères au plus par fichier : sa taille est bornée)` : 'sur le diff entier'}${crossAnswered ? '' : ' (restée sans réponse)'}` : ''}${comparing.length > 0 ? `, une comparaison entre lots de ce que chacun définit, suppose ou promet (${noted.length} note(s) de ${notedParts} lot(s), ${compared} appel(s) réussi(s) sur ${comparing.length})` : ''} et, tant que le temps le permet, ${SECOND.label} — ${searched} recherche(s) de plus faite(s) sur ${depth.length}${scope ? ' ; une suite ne refait pas de passe transversale' : ''}.`,
      `- Vérification de chaque candidate contre le code par ${DEEP.label} (${WIDE.label} en secours)${pairs.length > 0 ? ', celles qui opposent deux lots avec le code des deux côtés' : ''}.`,
      `- ${tally.ok} appel(s) réussi(s) sur ${tally.calls}${failures ? ` (échecs : ${failures})` : ''} · ${tally.prompt} jetons lus, ${tally.completion} écrits dont ${tally.reasoning} de raisonnement · ${seconds(clock() - t0)}.`,
      `- Modèles qui ont répondu : ${answered || 'aucun'}.`,
      '',
      '</details>',
    ].join('\n');
    return { text, rest };
  };
  // Minutes went by: a review of a head the pull request has left would count for the new one.
  const now = await gh.rest<{ head?: { sha?: string } } | null>('GET', gh.repoPath(`/pulls/${input.number}`));
  if (now.status !== 200 || now.data?.head?.sha !== input.head) {
    log(`Lovable : la tête a bougé pendant la relecture (ou la PR est introuvable), rien n’est posté`);
    return { kind: 'moved' };
  }
  // Unasked, both callers relay only a pull request Copilot never reviewed, on any head: a Copilot review
  // seen now arrived during the relay. Whether one names this head tells the gate if the head is reviewed.
  // Every page: the newest review is on the last. A review a person asked for is theirs to have.
  const copilotNames = [COPILOT_LOGIN, `${COPILOT_LOGIN}[bot]`, 'Copilot'];
  let seen = false;
  let ofHead = false;
  let last = '';
  for (let page = 1; !input.askedBy; page++) {
    const batch = await gh.rest<{ user?: { login?: string } | null; state?: string; commit_id?: string }[] | null>('GET', gh.repoPath(`/pulls/${input.number}/reviews?per_page=100&page=${page}`));
    if (batch.status !== 200) break;
    const list = batch.data ?? [];
    for (const r of list) {
      if (!copilotNames.includes(r.user?.login ?? '') || r.state === 'DISMISSED' || r.state === 'PENDING') continue;
      seen = true;
      last = r.commit_id ?? '';
      if (last === input.head) ofHead = true;
    }
    if (list.length < 100) break;
  }
  if (seen) {
    log(`Lovable : Copilot a relu ${ofHead ? 'cette version' : 'une version antérieure'} de la PR pendant la relecture, rien n’est posté`);
    return { kind: 'copilot', commit: ofHead ? input.head : last };
  }
  const { threads: posted, rest } = await post(gh, input.number, input.head, threads, body);
  const followed = followUps(input.head, rest);
  const sent = await follow(gh, input.number, followed, log);
  const facts = `${posted} fil(s)${followed.length > 0 ? `, ${sent}/${followed.length} commentaire(s) de suite` : ''}, ${finals.length}/${candidates.length} candidate(s) retenue(s)${unread.length > 0 ? `, ${unread.length} fichier(s) non relu(s)` : ''}, ${tally.ok}/${tally.calls} appels, ${tally.prompt} → ${tally.completion} jetons, ${seconds(clock() - t0)}`;
  if (interrupted) return { kind: 'failed', failure: interrupted, threads: posted, line: `relecture Lovable interrompue (${interrupted}), postée pour information : ${facts}` };
  return { kind: 'reviewed', threads: posted, line: `relue par Lovable : ${facts}`, read: targets.length - unread.length, unread: unread.length };
}
