import { anchor, annotate, comparePaths, numbered, pack, reviewable, weight, type Annotated, type FileDiff, type Unit } from './diff.ts';
import { withHeader } from './header.ts';
import { each, listAll, readFile, readText, type Api } from './github.ts';
import { COPILOT_NAMES, changedSheet, changedSince, discussionSheet, everyone, isNew, names, NEAR, pastOf, previousVersion, shows, writersOf, type Past, type Since } from './history.ts';
import { ASKED_MARK, leftLine, LIST_CUT, LOVABLE_MARK, shares, UNREAD_HEADING, unreadItem, type LovableFailure } from './model.ts';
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
  GROUP_SYSTEM,
  groupPrompt,
  GROUPS_SCHEMA,
  VERDICTS_LATER_SCHEMA,
  VERDICTS_SCHEMA,
  VERIFIER_LATER_SYSTEM,
  VERIFIER_SYSTEM,
  verifierPrompt,
  type CandidateText,
  type ChunkText,
  type EarlierText,
  type PullRequestText,
  type Severity,
} from './prompts.ts';
import { RelayError, type Effort, type JsonAnswer, type Relay, type RelayFailure } from './relay.ts';

/**
 * The review the gate has the Lovable relay write when Copilot cannot: the most a relay call allows,
 * many times over. Every changed file is read in chunks that fit one call, with its whole content when it
 * fits; each chunk first by one model (every chunk has its first reader before any gets a second), then by
 * the other family; the diff as a whole once more
 * for what only shows across files (each file's start only, past its size limit), and the parts compared on
 * what each defines, assumes or promises; and every candidate is checked against the code by a verifier
 * before it becomes a thread, the dearest model for the important ones alone — an important one time left
 * unjudged still gets its thread, said
 * unverified. What a model cites is anchored on a line GitHub accepts, or goes into the review's body.
 *
 * From the second reviewed version of a pull request on, the review reads only the files changed since the one
 * before, or that it left (`history.ts`), and knows what was said: the
 * models read what was already discussed and which lines changed; a thread opens on the changed lines, or for an
 * important defect no thread raised yet (one closed without an answer that counts raised nothing), the rest goes
 * into the body; and one defect seen from several places
 * gets one thread, or none when a thread still open raises it. A first review does none of this. Each review
 * leaves to the next, in a line of its body no reader sees, the files it did not read or settle (`leftLine`).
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
 *
 * DEEP verifies the important candidates and does nothing else (2026-12-24: searching and verifying everything,
 * it took about 78 % of the 3,400 credits reviews cost in two days).
 */
export const DEEP: ModelSpec = { id: 'openai/gpt-6.2-astra', label: 'GPT-6.2 astra', ladder: ['high', 'medium', 'low'] };
export const SECOND: ModelSpec = { id: 'openai/gpt-6.2-sol', label: 'GPT-6.2 sol', ladder: ['high', 'medium', 'low'] };
export const WIDE: ModelSpec = { id: 'google/gemini-4-argon', label: 'Gemini 4 argon', ladder: ['medium', null] };
/**
 * The calls over everything the review reads (the cross-file pass, the comparison of the parts' notes, the
 * grouping), from medium and in a lane of their own. Measured 2026-12-21 on garmlink #279, with the deep model: at high, 4 calls of 4
 * timed out (19,000 to 36,000 tokens: the cross-file pass in two runs, the two comparisons), medium answered
 * in 12 to 24 s; and their timeouts, counted with the chunks', took high away from every chunk of the depth.
 */
export const WHOLE: ModelSpec = { ...SECOND, ladder: ['medium', 'low'], lane: 'whole' };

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
/** Characters of earlier discussions a search call gets, and a verification call, which judges against them. */
const SEARCH_SHEET = 6_000;
const VERIFY_SHEET = 16_000;
/** Characters of the list of lines changed since the version before, in any call. */
const CHANGED_SHEET = 8_000;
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

const keyOf = (p: Place) => `${p.path}:${p.line}`;

/** A place with what was found there; the other side of a finding has no words of its own. `verified`, in a thread that speaks for several findings: whether its verdict was given there, when it was not on its own line, or nobody judged the finding there. */
type Named = Place & { title?: string; verified?: boolean };

interface Candidate extends Finding {
  id: number;
  by: string;
  /** The other side, when the finding is a disagreement between two places. */
  other?: Place;
  /** What its duplicates left it (`Final`). */
  known?: string;
  open?: string;
  also?: Named[];
}

export interface Final extends Finding {
  by: string;
  verified: boolean;
  other?: Place;
  /** The resolved thread that already raised it, whose answer did not settle it. */
  known?: string;
  /** The thread still open that already raises it. */
  open?: string;
  /** The other places of the same defect, which this one speaks for: its duplicates, and what was grouped with it. */
  also?: Named[];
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
  /** What the reviews of the versions before leave to this one; null on a first review. */
  past: Past | null;
  reviewed: Reviewed[];
  units: Unit[];
  skipped: string[];
  /** Among them, the files to read whose diff GitHub did not give. */
  unshown: string[];
}

/** What the review of `head` reads; `inScope` says which files it compares with the version reviewed before. */
async function gather(gh: Api, number: number, head: string, inScope: (path: string) => boolean, log: (line: string) => void): Promise<Gathered | null> {
  const pr = await gh.rest<{ title?: string; body?: string | null; head?: { sha?: string }; base?: { repo?: { private?: boolean } | null }; changed_files?: number } | null>(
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
  const unshown = files.filter((f) => !f.patch && reviewable({ ...f, patch: '@@' })).map((f) => f.path);
  const reviewed = kept.map((f) => ({ path: f.path, ann: annotate(f.patch ?? '') }));
  const writes = writersOf(gh);
  const previous = await previousVersion(gh, number, head, writes, log);
  const since = new Map<string, Since>();
  const contents = new Map<string, string | null>();
  await each(reviewed, 6, async (r) => {
    const now = await readFile(gh, r.path, head);
    contents.set(r.path, now && now.text.length <= CONTENT_MAX ? numbered(now.text) : null);
    if (previous && inScope(r.path)) since.set(r.path, await changedSince(gh, previous, r.path, now, log));
  });
  const guidance: string[] = [];
  for (const path of GUIDANCE_FILES) {
    const text = await readText(gh, path, head);
    if (text?.trim()) guidance.push(`--- ${path}${text.length > GUIDANCE_MAX ? ' (cut)' : ''} ---\n${text.slice(0, GUIDANCE_MAX)}`);
  }
  return {
    text: {
      repository: `${gh.owner}/${gh.repo}`,
      title: pr.data.title ?? '',
      // The author's words alone: what the gate wrote above them is no claim to check.
      description: withHeader(pr.data.body ?? '', ''),
      guidance: guidance.join('\n\n'),
      unshown: files.filter((f) => !reviewable(f)).map((f) => `${f.path} (${f.status})`),
    },
    past: previous && (await pastOf(gh, number, previous, since, pr.data.base?.repo?.private === true ? everyone : writes, log)),
    reviewed,
    units: reviewed.map((r) => ({ path: r.path, diff: r.ann.text, content: contents.get(r.path) ?? null })),
    skipped,
    unshown,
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

/**
 * `path:line` of each thread our reviews of `head` opened, asked or standing in: their mark names the head.
 * A list GitHub serves in part leaves the lines it did not serve open to a second thread, said in the log:
 * a thread twice is better than findings kept off their lines.
 */
async function threadedLines(gh: Api, number: number, head: string, log: (line: string) => void): Promise<Set<string>> {
  const marks = [LOVABLE_MARK, ASKED_MARK].map((mark) => `${mark} head=${head} `);
  const ours = new Set<number>();
  const reviews = await listAll<{ id?: number; body?: string | null }>(gh, gh.repoPath(`/pulls/${number}/reviews`));
  for (const r of reviews.items) {
    if (typeof r.id === 'number' && marks.some((m) => (r.body ?? '').startsWith(m))) ours.add(r.id);
  }
  const lines = new Set<string>();
  const comments = ours.size === 0 ? { items: [], missing: null } : await listAll<{ pull_request_review_id?: number | null; path?: string; line?: number | null }>(gh, gh.repoPath(`/pulls/${number}/comments`));
  for (const c of comments.items) {
    if (typeof c.pull_request_review_id === 'number' && ours.has(c.pull_request_review_id) && c.path && typeof c.line === 'number') lines.add(`${c.path}:${c.line}`);
  }
  const missing = reviews.missing ?? comments.missing;
  if (missing !== null) log(`Lovable : fils déjà ouverts lus en partie (${missing}), une ligne déjà commentée peut en recevoir un second`);
  return lines;
}

const SEVERITY_LABEL: Record<Severity, string> = { high: 'importante', medium: 'moyenne', low: 'mineure' };

/** GitHub refuses (422) a review whose body or comment passes 65,536 characters: each part is cut well below. */
const COMMENT_MAX = 8_000;
const ITEM_MAX = 1_500;
const LIST_MAX = 15_000;
/** What a review's lists take together at most: with the line that reads `leftLine` and the prose, the body stays under GitHub's limit. */
const LISTS_MAX = 45_000;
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

/** The places of one defect, as a comment or an item of the body names them, within `max` characters: all of them, else those that fit beside the count of the others, else those that fit alone. */
function placesText(places: readonly Named[], max: number): string {
  const texts = places.map(({ path, line, title, verified }) => {
    const said = [...(title ? [cut(title, 150)] : []), ...(verified === undefined ? [] : [verified ? 'vérifiée ici' : 'non vérifiée'])].join(', ');
    return `\`${path}:${line}\`${said ? ` (${said})` : ''}`;
  });
  const all = texts.join(' ; ');
  if (all.length <= max) return all;
  const others = (n: number) => `${n} autre(s) endroit(s)`;
  const counted = others(texts.length).length <= max;
  const room = counted ? max - others(texts.length).length : max + 3;
  let size = 0;
  const fitting = texts.filter((text) => size + text.length + 3 <= room && (size += text.length + 3));
  return [...fitting, ...(counted ? [others(texts.length - fitting.length)] : [])].join(' ; ');
}

/**
 * The text of a finding within `max` characters, the places of its defect included when it has several: a third of it
 * at most, and no more than the rest leaves, so that naming them does not cut its fix. Those that do not fit are
 * counted, unless their count alone would cut it. A text too long without them gives only their count,
 * which the cut keeps in the items of the body, where it comes before the explanation, not in a thread.
 */
function within(max: number, f: Final, written: (places: string) => string): string {
  const alone = written('');
  if (!f.also) return cut(alone, max);
  if (alone.length > max) return cut(written(`${f.also.length} autre(s) endroit(s)`), max);
  const left = max - (written('-').length - 1);
  return written(placesText(f.also, Math.min(max / 3, left)));
}

function commentBody(f: Final): string {
  return within(COMMENT_MAX, f, (places) =>
    [
      `**${f.title}** · ${SEVERITY_LABEL[f.severity]}${f.verified ? '' : ' · non vérifiée'}`,
      '',
      f.explanation,
      ...(f.other ? ['', `**Autre côté** : \`${f.other.path}:${f.other.line}\``] : []),
      ...(f.known ? ['', `Déjà évoqué dans [ce fil](${f.known}), sans que la réponse donnée règle ce point.`] : []),
      ...(places ? ['', `**Même cause** : ${places}`] : []),
      ...(f.fix ? ['', `**Correctif proposé** : ${f.fix}`] : []),
      '',
      `<sub>Relecture Lovable · ${f.by}${f.category ? ` · ${f.category}` : ''}</sub>`,
    ].join('\n'),
  );
}

/** Links first, then places: a long text is cut at its end. */
const listItem = (f: Final) =>
  within(ITEM_MAX, f, (places) =>
    `- \`${f.path}:${f.line}\`${f.other ? ` (et \`${f.other.path}:${f.other.line}\`)` : ''} — **${f.title}** (${SEVERITY_LABEL[f.severity]}${f.verified ? '' : ', non vérifiée'}).${f.known ? ` Déjà évoqué dans [ce fil](${f.known}).` : ''}${f.open ? ` Voir [ce fil](${f.open}).` : ''}${places ? ` *Même cause :* ${places}.` : ''} ${f.explanation}${f.fix ? ` *Correctif proposé :* ${f.fix}` : ''}`,
  );

/** `urgency`: the rank it takes under the cap on threads, the more urgent of its own and that of the finding that opens it. */
type Thread = Final & { onAdded: boolean; urgency: number };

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

/** A number a model gave for something it was shown, in quotes or not; 0, which numbers nothing, for anything else: `true` or `[1]` would convert to 1. */
const numberOf = (given: unknown): number => {
  const n = typeof given === 'string' && /^\d+$/.test(given) ? Number(given) : given;
  return Number.isInteger(n) && (n as number) > 0 ? (n as number) : 0;
};

/** The findings that describe one defect, grouped in one call, each group in the order of `list`; none when it does not answer: each keeps its own thread. Two groups that share a finding are one. */
async function groupsOf(session: Session, list: readonly Final[], deadline: number): Promise<Final[][]> {
  const texts = list.map(({ path, line, severity, title, explanation, fix, other }, i) => ({ id: i + 1, path, line, severity, title, explanation, fix, ...(other ? { other: `${other.path}:${other.line}` } : {}) }));
  const a = await session.ask<{ groups?: unknown } | null>(WHOLE, 'regroupement', GROUP_SYSTEM, groupPrompt(texts), GROUPS_SCHEMA, deadline);
  const groups = a?.value?.groups;
  if (!Array.isArray(groups)) return [];
  const groupOf = new Map<number, Set<number>>();
  for (const raw of groups as unknown[]) {
    const ids = (raw as { ids?: unknown } | null)?.ids;
    const members = Array.isArray(ids) ? ids.map((id) => numberOf(id) - 1).filter((i) => i in list) : [];
    const joined = new Set(members.flatMap((i) => [i, ...(groupOf.get(i) ?? [])]));
    for (const i of joined) groupOf.set(i, joined);
  }
  return [...new Set(groupOf.values())].filter((group) => group.size > 1).map((group) => [...group].sort((x, y) => x - y).map((i) => list[i] as Final));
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
   * size limit, after this path. Every file sorting after it is read too, the ones it had read included, unless
   * unchanged since the version reviewed before.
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
  // A continuation reads the files an earlier review left unread and nothing else; the models still see the
  // names of all the pull request's files.
  const scope = input.only ? new Set(input.only) : null;
  const after = input.after;
  const inScope = (path: string) => !scope || scope.has(path) || (after !== undefined && comparePaths(path, after) > 0);
  const g = await gather(gh, input.number, input.head, inScope, log);
  if (!g) return { kind: 'moved' };
  const { past } = g;
  const allFiles = g.reviewed.map((r) => r.path);
  const sinceOf = (path: string) => past?.since.get(path) ?? 'all';
  // From the second reviewed version on, a file that did not change since the one before is not read again: that
  // review read it and settled what it found there, else `sinceOf` says `all` — unless the pull request changed base
  // since, which may bring in files it was never shown. A file a review of this very head left unread is read
  // whatever the comparison says now.
  const unchanged = new Set(allFiles.filter((path) => {
    const since = sinceOf(path);
    return past?.retargeted === false && inScope(path) && !scope?.has(path) && since !== 'all' && since.size === 0;
  }));
  const reads = (path: string) => inScope(path) && !unchanged.has(path);
  const targets = g.reviewed.filter((r) => reads(r.path));
  const chunks = pack(g.units.filter((u) => reads(u.path)), limits.chunk);
  /** What a call on `paths` is told of the versions before, with the numbers of the discussions it reads; null on a first review. */
  const earlier = (paths: ReadonlySet<string>, max: number): { text: EarlierText; shown: ReadonlySet<number> } | null => {
    if (!past) return null;
    const { text, shown } = discussionSheet(past.discussions, paths, max);
    return { text: { head: past.head.slice(0, 7), changed: changedSheet([...paths].map((path) => [path, sinceOf(path)]), CHANGED_SHEET), discussions: text }, shown };
  };
  const told = (paths: ReadonlySet<string>) => {
    const e = earlier(paths, SEARCH_SHEET);
    return e ? { earlier: e.text } : {};
  };
  const pathsOf = (units: readonly { path: string }[]) => new Set(units.map((u) => u.path));
  const chunkTexts: ChunkText[] = chunks.map((units, i) => ({ part: `part ${i + 1} of ${chunks.length}`, allFiles, unchanged: [...unchanged], files: units, ...told(pathsOf(units)) }));
  const session = new Session(relay, clock, log, limits.concurrency);
  const cross = !scope && targets.length > 1;
  // The parts are compared on what each defines, assumes or promises: its first reader notes it with its
  // findings. Two parts of one file split for its size are parts all the same.
  const compare = !scope && chunks.length > 1;
  const notes = new Map<number, Note[]>();
  log(`Lovable : ${targets.length} fichier(s) en ${chunks.length} lot(s), ${g.skipped.length} ignoré(s)${unchanged.size > 0 ? `, ${unchanged.size} inchangé(s) depuis la version précédente` : ''}${scope ? ' (suite : les fichiers non relus)' : ''}`);

  // Search. Coverage first: every chunk gets a first reader before any gets a second (2026-12-14, garmlink
  // #237: 41 chunks each read by two families in turn, the six minutes ran out on the sixteenth and the
  // files of the other twenty-five were never read). The first readers answer to no clock but the search's end
  // (2026-12-21, garmlink #279: 94 chunks, a fixed time read 18 of 170 files): a pass stops only when the
  // relay fails on `sick` chunks in a row, and the chunks still unread get another pass after a pause, while
  // a pass reads something new. Then depth, in a time sized to its calls: the diff as a whole once (each file's
  // start, past its limit), the parts' notes compared, then the other family on each chunk it has not read.
  const candidates: Candidate[] = [];
  let finders = 0;
  /** The chunks at least one model read: the files of any other go into the review as not read. */
  const read = new Set<number>();
  /** The chunks the second reader read in the first one's place, so that the depth pass does not ask it twice. */
  const secondRead = new Set<number>();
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
      if (spec.id === SECOND.id) secondRead.add(chunk);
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
  /** The fast family on a chunk, the other one in its place when that fails: a chunk with no reader is a gap. */
  const cover = (c: ChunkText, i: number) => async () => {
    if (read.has(i)) return 'skipped';
    tries[i] = (tries[i] ?? 0) + 1;
    const user = finderPrompt(g.text, c, compare);
    const schema = compare ? FINDINGS_FACTS_SCHEMA : FINDINGS_SCHEMA;
    await find(WIDE, `lot ${i + 1}`, FINDER_SYSTEM, user, i, searchEnd, schema)();
    if (!read.has(i)) await find(SECOND, `lot ${i + 1}`, FINDER_SYSTEM, user, i, searchEnd, schema)();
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
  const depthBy = budget(clock(), (cross ? 1 : 0) + comparing.length + chunks.length - secondRead.size, limits.find, searchEnd);
  const depth: (() => Promise<unknown>)[] = [];
  /** How much of the diff the cross-file pass shows, when its size limit cut it: said in the body. */
  let crossCut: { percent: number; per: number } | null = null;
  /** Whether the cross-file pass answered: the body says so when it did not. */
  let crossAnswered = false;
  if (cross) {
    const per = Math.floor(limits.cross / targets.length);
    const cutDiffs = targets.some((r) => r.ann.text.length > per);
    if (cutDiffs) {
      const total = targets.reduce((n, r) => n + r.ann.text.length, 0);
      const shown = targets.reduce((n, r) => n + Math.min(r.ann.text.length, per), 0);
      crossCut = { percent: Math.max(1, Math.floor((100 * shown) / total)), per };
    }
    const diffs = targets.map((r) => ({ path: r.path, diff: r.ann.text.length > per ? `${r.ann.text.slice(0, per)}\n[… cut]` : r.ann.text }));
    const call = find(WHOLE, 'transversal', CROSS_SYSTEM, crossPrompt(g.text, diffs, cutDiffs, told(pathsOf(targets)).earlier, [...unchanged]), null, depthBy);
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
      if (secondRead.has(i)) return 'skipped';
      await find(SECOND, `lot ${i + 1}`, FINDER_SYSTEM, finderPrompt(g.text, c), i, depthBy)();
    }),
  );
  // A relay that read no chunk at all is down: the second opinions would fail the same way.
  const searched = read.size > 0 ? await session.run(depth, depthBy) : 0;

  if (chunks.length > 0 && finders === 0) {
    const failure: LovableFailure = session.fatal?.kind === 'credits' ? 'credits' : session.fatal?.kind === 'token' ? 'token' : 'unavailable';
    return { kind: 'failed', failure, threads: 0, line: `relecture Lovable impossible (${failure}) après ${session.tally.calls} appel(s), ${seconds(clock() - t0)}` };
  }

  // Verification: every candidate against the code of its chunk, the important ones by the deep model, the others
  // by the second reader's, else the other family. A model may cite a file outside the chunk it read: it is judged with the chunk that holds it. A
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
  /** Among them, those a thread of the pull request settled. */
  let settled = 0;
  /** The findings kept, by their candidate's id; the candidates rejected as another's duplicate, by theirs, with that one's id and the thread that raises them. */
  const keptOf = new Map<number, Final>();
  const duplicates = new Map<number, { of: number; c: Candidate; seen: Pick<Final, 'open' | 'known'> }>();
  const batches: { text: ChunkText; task: string; list: Candidate[]; judged: boolean; by: ModelSpec }[] = [];
  // A disagreement is judged with the code of its two sides: the unit of each, as many candidates to a call
  // as fit in two chunks.
  const unitAt = (p: Place): Unit | undefined => {
    const units = chunks[chunkOf(p)] ?? [];
    return units.find((u) => u.path === p.path && unitLines(u).has(p.line)) ?? units.find((u) => u.path === p.path);
  };
  /** Queues the calls that judge the candidates `mine` takes, by `by`. */
  const queue = (by: ModelSpec, mine: (c: Candidate, among: readonly Candidate[]) => boolean) => {
    for (const [i, list] of [...byChunk.entries()].sort((a, b) => a[0] - b[0])) {
      // Sorted by place, so that duplicates of one defect land in the same batch and the verifier merges them.
      const sorted = list.filter((c) => mine(c, list)).sort((a, b) => comparePaths(a.path, b.path) || a.line - b.line);
      for (let k = 0; k < sorted.length; k += limits.batch) {
        batches.push({ text: chunkTexts[i] as ChunkText, task: `vérif. lot ${i + 1}`, list: sorted.slice(k, k + limits.batch), judged: false, by });
      }
    }
    const pairs: { units: Unit[]; list: Candidate[] }[] = [];
    for (const c of between.filter((b) => mine(b, between)).sort((a, b) => comparePaths(a.path, b.path) || a.line - b.line)) {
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
      batches.push({ text: { part: 'the two places each candidate puts side by side', allFiles, files }, task: 'vérif. entre lots', list: p.list, judged: false, by });
    }
  };
  // The important ones first, as time may run out. A lesser one beside an important one goes with it: two models
  // often grade one defect differently, and only a call that holds both can merge them.
  const important = (c: Candidate, among: readonly Candidate[]) =>
    c.severity === 'high' || among.some((o) => o.severity === 'high' && o.path === c.path && Math.abs(o.line - c.line) <= NEAR);
  queue(DEEP, important);
  queue(SECOND, (c, among) => !important(c, among));
  // Two rounds of calls for each batch, from the end of the search: a long search leaves the verification its
  // own time, and a batch its model fails on, or answers off the schema, still has the time to ask the
  // other family.
  const verifyBy = budget(clock(), 2 * batches.length, limits.verify, ceiling);
  // Another kind of call: the rungs the search's timeouts took off are tried again.
  session.fresh();
  const verify = (b: (typeof batches)[number]) => async () => {
    const texts: CandidateText[] = b.list.map(({ by: _, other, ...c }) => (other ? { ...c, other: `${other.path}:${other.line}` } : c));
    const before = earlier(pathsOf(b.text.files), VERIFY_SHEET);
    const user = verifierPrompt(g.text, before ? { ...b.text, earlier: before.text } : b.text, texts);
    const deadline = verifyBy;
    const task = b.task;
    // An answer off the schema judged nothing: the other family is asked, as after a failed call.
    const listed = (spec: ModelSpec) =>
      session.ask<{ verdicts?: unknown[] } | null>(spec, task, before ? VERIFIER_LATER_SYSTEM : VERIFIER_SYSTEM, user, before ? VERDICTS_LATER_SCHEMA : VERDICTS_SCHEMA, deadline).then((a) => {
        const list = a?.value?.verdicts;
        return Array.isArray(list) ? list : null;
      });
    const list = (await listed(b.by)) ?? (await listed(WIDE));
    if (!list) return;
    b.judged = true;
    const verdicts = new Map<number, unknown>();
    for (const v of list) {
      const id = numberOf((v as { id?: unknown } | null)?.id);
      if (id) verdicts.set(id, v);
    }
    // The verifier sees the names of every file but the code of these only: a line it gives in another file
    // is a guess, and the finding stays where its finder put it, in a file of this call.
    const shown = new Set(b.text.files.map((u) => u.path));
    for (const c of b.list) {
      const v = verdicts.get(c.id) as { keep?: unknown; reason?: unknown; discussion?: unknown; settled?: unknown } | undefined;
      const kept = v?.keep === true ? asFinding(v) : null;
      const f = kept && !shown.has(kept.path) ? { ...kept, path: c.path, line: c.line } : kept;
      const named = numberOf(v?.discussion);
      const raised = before?.shown.has(named) ? past?.discussions.find((d) => d.n === named) : undefined;
      const answered = raised !== undefined && raised.said.length > 1;
      // A thread resolved without an answer that counts did not deal with it: anyone may resolve their own pull
      // request's. Nor does one only strangers wrote in stand in for ours: they may have opened it to resolve it.
      const seen: Pick<Final, 'open' | 'known'> = !raised || raised.stranger ? {} : !raised.resolved ? { open: raised.url } : answered ? { known: raised.url } : {};
      const bySettling = past !== null && v?.settled === true;
      if (f) {
        const final: Final = { ...f, by: c.by, verified: true, ...(c.other ? { other: c.other } : {}), ...seen };
        finals.push(final);
        keptOf.set(c.id, final);
      }
      // Only a verdict that says no rejects: a candidate the verifier passed over, judged without a yes or
      // a no, or kept without the fields a thread needs, stands unverified in its finder's words. So does one
      // it says settled by a discussion it was not shown, or in which nobody whose word counts answered, and one
      // it does not say settled or not, when it was shown discussions.
      else if (v?.keep === false && (bySettling ? answered : !before || v.settled === false)) {
        const repeats = past && !bySettling ? /^\W*duplicate of\b(?:[^\w-]*(?:(?:candidate|finding|id)\b[^\w-]*)?(\d+)(?!\w|[.,]\d))?/i.exec(String(v.reason)) : null;
        const of = repeats ? b.list.find((o) => o.id === Number(repeats[1]))?.id : undefined;
        // Said to repeat no candidate this call was given: a number made up or none at all, which judged nothing.
        if (repeats && of === undefined) {
          unverified.push({ ...c, ...seen });
          continue;
        }
        rejected++;
        if (bySettling) settled++;
        if (of !== undefined) duplicates.set(c.id, { of, c, seen });
      } else unverified.push(c);
    }
  };
  await session.run(batches.map(verify), verifyBy);
  for (const b of batches) if (!b.judged) unverified.push(...b.list);
  // From the second version on, a duplicate leaves its places and its thread to the finding it repeats, kept or
  // left without a verdict: a thread cites them, and may open there when they are what changed.
  /** The candidate a chain of duplicates ends at, or one of those it goes round. */
  const endOf = (id: number): number => {
    for (const met = new Set<number>(); !met.has(id); id = duplicates.get(id)?.of ?? id) met.add(id);
    return id;
  };
  // One that repeats itself, or those that only repeat one another, were not judged: one of them is left unverified.
  for (const id of [...duplicates.keys()]) {
    const end = duplicates.get(endOf(id));
    if (!end) continue;
    unverified.push({ ...end.c, ...end.seen });
    duplicates.delete(end.c.id);
    rejected--;
  }
  // Nobody judged how severe the defect is where a chain ends on one left unverified: the most severe of those that
  // lead there stands for them all, so that an important finding is not lost behind a minor one.
  for (const [i, last] of unverified.entries()) {
    const [first] = [...duplicates.values()].filter((d) => endOf(d.of) === last.id).sort((a, b) => RANK[a.c.severity] - RANK[b.c.severity]);
    if (!first || RANK[first.c.severity] >= RANK[last.severity]) continue;
    unverified[i] = { ...first.c, ...first.seen };
    duplicates.delete(first.c.id);
    duplicates.set(last.id, { of: first.c.id, c: last, seen: last });
  }
  for (const { of, c, seen } of duplicates.values()) {
    const id = endOf(of);
    const kept = keptOf.get(id) ?? unverified.find((u) => u.id === id);
    // It repeats one rejected for good.
    if (!kept) continue;
    if (seen.open) kept.open ??= seen.open;
    if (seen.known) kept.known ??= seen.known;
    const known = new Set([kept, ...(kept.other ? [kept.other] : []), ...(kept.also ?? [])].map(keyOf));
    const more = [{ path: c.path, line: c.line, title: c.title }, ...(c.other ? [c.other] : [])].filter((p) => !known.has(keyOf(p)));
    if (more.length > 0) kept.also = [...(kept.also ?? []), ...more];
  }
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
  const lineOf = (p: Place): number | null => {
    const a = ann.get(p.path);
    return a ? anchor(p.line, a) : null;
  };
  /** The line a thread on `p` would go on: none past the diff, nor where a thread already sits. */
  const freeLine = (p: Place): number | null => {
    const line = lineOf(p);
    return line === null || placed.has(keyOf({ path: p.path, line })) || threaded.has(keyOf({ path: p.path, line })) ? null : line;
  };
  const onAdded = (p: Place) => ann.get(p.path)?.added.has(p.line) ?? false;
  /** Where a finding sits; from the second version on its other side and its duplicates' places too, as one of them may be what changed. */
  const placesOf = (f: Final): Named[] => (past ? [f, ...(f.other ? [f.other] : []), ...(f.also ?? [])] : [f]);
  const isNewAt = (p: Place) => !past || isNew(sinceOf(p.path), p.line);
  /**
   * The one finding code already read opens a thread for: an important defect no thread raised. One the verifier
   * did not judge was compared with no thread, so it does only where no thread sits on its file.
   */
  const missed = (f: Final) => f.severity === 'high' && !f.known && (f.verified || !past?.discussions.some((d) => d.path === f.path && !d.stranger));
  const placeable = [...finals, ...unverifiedHigh];
  /** Findings a thread still open raises: said in the body, as a second thread would ask twice. */
  const stillOpen = placeable.filter((f) => f.open);
  const toPlace = placeable.filter((f) => !f.open).sort((a, b) => RANK[a.severity] - RANK[b.severity]);
  let groups = toPlace.map((f) => [f]);
  if (past) {
    const single = toPlace.filter((f) => f.severity !== 'low');
    const list = [...single, ...stillOpen];
    const together = single.length > 0 && list.length > 1 ? await groupsOf(session, list, budget(clock(), 2 * limits.concurrency, 0, ceiling)) : [];
    const first = new Map(together.map((group) => [group[0] as Final, group]));
    const others = new Set(together.flatMap((group) => group.slice(1)));
    groups = toPlace.filter((f) => !others.has(f)).map((f) => first.get(f) ?? [f]);
  }
  let merged = 0;
  /** Findings that would have opened a thread, had another not held the line, or had the diff held it. */
  const crowded: Final[] = [];
  /** Findings on code the version before already had: said in the body, without a thread. */
  const onReadCode: Final[] = [];
  /** Those nobody verified, said in the body: the medium ones, and the important ones that opened no thread for it. */
  const notVerified = unverified.filter((c) => c.severity === 'medium').map(asFinal);
  /** Every finding nobody verified, whatever its severity, but those a thread carries. */
  const unjudged = new Set([...unverified.filter((c) => c.severity !== 'high').map(asFinal), ...unverifiedHigh]);
  for (const group of groups) {
    // A thread still open raises the defect they share: it stays the only one.
    const open = group.find((f) => f.open)?.open;
    if (open) {
      stillOpen.push(...group.filter((f) => !f.open).map((f) => ({ ...f, open })));
      for (const f of group) unjudged.delete(f);
      continue;
    }
    // Important, but a thread already raised it as such under another of its places: nothing the review before
    // missed. One that raised it as less than that did not ask for it to be settled before the merge.
    const raised = group.some((f) => f.known && f.severity === 'high');
    /** The places of a finding a thread may open at. */
    const mayOpen = (f: Final) => (missed(f) && !raised ? placesOf(f) : placesOf(f).filter(isNewAt));
    // One thread for the group, at the first of the places its members may open one: one that changed before the
    // others, and an added line first, which GitHub never refuses.
    const free = group.flatMap((f) =>
      (f.severity === 'low' ? [] : mayOpen(f)).flatMap((at) => {
        const line = freeLine(at);
        return line === null ? [] : [{ f, at, line }];
      }),
    );
    const changed = free.filter(({ at }) => isNewAt(at));
    const rank = ({ f, at, line }: (typeof free)[number]) => (onAdded({ path: at.path, line }) ? 0 : 8) + 2 * RANK[f.severity] + (f.verified ? 0 : 1);
    const [spot] = (changed.length > 0 ? changed : free).sort((a, b) => rank(a) - rank(b));
    if (spot) {
      const { f: opener, at, line } = spot;
      // The words are those of a finding the verifier judged, when the group has one: the thread then says where
      // its verdict was given, and that what was found on its own line was not judged.
      const lead = opener.verified ? opener : (group.find((f) => f.verified) ?? opener);
      const severity = group.filter((f) => f.verified).reduce((worst, f) => (RANK[f.severity] < RANK[worst] ? f.severity : worst), lead.severity);
      const known = lead.known ?? group.find((f) => f.known)?.known;
      // Opened on its other side, the thread cites the finding's own place as the other one.
      const { also: _, other: side, ...rest } = lead;
      const here = [keyOf(at), keyOf({ path: at.path, line })];
      const other = at === side ? { path: lead.path, line: lead.line } : side && here.includes(keyOf(side)) ? undefined : side;
      const also: Named[] =
        lead === opener ? [] : [...(here.includes(keyOf(lead)) ? [] : [{ path: lead.path, line: lead.line, verified: true }]), { path: opener.path, line: opener.line, title: opener.title, verified: false }];
      // The other side is cited without a title: a finding of the group that sits there is still named when it says
      // something else, or when nobody judged it, unless that side is the very place of the finding the thread speaks for.
      const namedBy = (f: Final): Named[] => [{ path: f.path, line: f.line, title: f.title }, ...(f.other ? [f.other] : []), ...(f.also ?? [])];
      for (const p of group.flatMap((f) => (lead.verified && !f.verified ? namedBy(f).map((place) => ({ ...place, verified: false })) : namedBy(f)))) {
        if (here.includes(keyOf(p)) || (other && keyOf(p) === keyOf(other) && (!p.title || (p.title === lead.title && (at === side || p.verified !== false))))) continue;
        // The finding the thread speaks for, whose words it bears.
        if (keyOf(p) === keyOf(lead) && p.title === lead.title && also.some((q) => keyOf(q) === keyOf(p))) continue;
        // Two findings that say different things of one place are both named; a place without words adds nothing there.
        const there = also.filter((q) => keyOf(q) === keyOf(p));
        if (there.some((q) => !p.title || q.title === p.title)) continue;
        const bare = there.find((q) => !q.title && q.verified === p.verified);
        if (bare) also[also.indexOf(bare)] = p;
        else also.push(p);
      }
      placed.set(keyOf({ path: at.path, line }), { ...rest, path: at.path, line, severity, urgency: Math.min(RANK[severity], RANK[opener.severity]), onAdded: onAdded({ path: at.path, line }), ...(other ? { other } : {}), ...(known ? { known } : {}), ...(also.length > 0 ? { also } : {}) });
      for (const f of group) unjudged.delete(f);
      merged += group.length - 1;
      continue;
    }
    // No thread to share: each is said in full.
    for (const f of group) {
      const places = mayOpen(f);
      if (f.severity !== 'low' && places.length > 0) crowded.push(f);
      (f.severity === 'low' || lineOf(f) === null || places.length > 0 ? inBody : f.verified ? onReadCode : notVerified).push(f);
    }
  }
  const threads = [...placed.values()].sort((a, b) => a.urgency - b.urgency || RANK[a.severity] - RANK[b.severity] || comparePaths(a.path, b.path) || a.line - b.line);
  const overCap = threads.splice(limits.threads);
  /**
   * The files where what changed has a defect a thread raises without sending its reader there: one still open, or
   * one opened here, which counts at most the places that did not fit in it.
   */
  const untold = [
    ...stillOpen.flatMap((f) => {
      const thread = past?.discussions.find((d) => d.url === f.open);
      return f.severity === 'low' || !thread ? [] : placesOf(f).filter((p) => isNewAt(p) && !shows(thread, p.path));
    }),
    ...threads.flatMap((t) => {
      const text = commentBody(t);
      return [...(t.other ? [t.other] : []), ...(t.also ?? [])].filter((p) => p.path !== t.path && isNewAt(p) && !names(text, p.path));
    }),
  ].map((p) => p.path);
  const unread = [...new Set(chunks.flatMap((units, i) => (read.has(i) ? [] : units.map((u) => u.path))))];

  const tally = session.tally;
  const answered = [...tally.answered.entries()].map(([m, e]) => `${m} (${[...e].join(', ')})`).join(', ');
  const failures = Object.entries(tally.failures).map(([k, n]) => `${k} ${n}`).join(', ');
  const skipped = g.skipped.slice(0, 12).map((p) => `\`${p}\``).join(', ') + (g.skipped.length > 12 ? '…' : '');
  const filesOf = (list: Iterable<Final>) => [...list].flatMap((f) => [f.path, ...(f.other ? [f.other.path] : []), ...(f.also ?? []).map((p) => p.path)]);
  const body = (refused: Final[]) => {
    const offThread = [...refused, ...inBody];
    const rest: Rest[] = [];
    const offHeading = '#### Hors fil (mineures, sans ligne du diff, sur une ligne déjà commentée, ou refusées par GitHub)';
    const capHeading = `#### Au-delà du plafond de fils (${limits.threads} par relecture)`;
    const readHeading = '#### Sur du code déjà relu à la version précédente (pour information, sans fil)';
    const openHeading = '#### Déjà signalées dans un fil encore ouvert';
    const unverifiedHeading = `#### Non vérifiées (temps ou relais épuisé avant la vérification, ou laissées sans verdict par le vérificateur)`;
    const listed = {
      unread: unread.map(unreadItem),
      off: offThread.map(listItem),
      cap: overCap.map(listItem),
      open: stillOpen.map(listItem),
      read: onReadCode.map(listItem),
      unverified: notVerified.map(listItem),
    };
    const room = shares(Object.values(listed).map((items) => items.reduce((n, item) => n + item.length + 1, 0)), LISTS_MAX, LIST_MAX);
    const [unreadMax, offMax, capMax, openMax, readMax, unverifiedMax] = room as [number, number, number, number, number, number];
    const text = [
      ...(interrupted
        ? [
            '### Relecture Lovable interrompue',
            `${input.askedBy ? `Relecture demandée sur cette PR par ${input.askedBy}` : scope ? 'Copilot n’a pas relu cette version de la PR' : `Copilot n’a pas relu cette version de la PR (${input.why})`}, et le relais Lovable s’est arrêté en cours de relecture (${interrupted === 'credits' ? 'crédits Lovable épuisés' : 'jeton refusé'}) : voici ce qu’il avait trouvé, pour information. Cette relecture ne compte pas comme la revue de cette version.`,
          ]
        : [
            `${input.askedBy ? ASKED_MARK : LOVABLE_MARK} head=${input.head} -->`,
            leftLine({ unread: [...new Set([...unread, ...g.unshown])], unsettled: [...new Set([...filesOf([...unjudged, ...crowded, ...overCap, ...refused]), ...untold])] }),
            '### Relecture Lovable',
            input.askedBy
              ? `Relecture demandée sur cette PR par ${input.askedBy}, faite par le relais Lovable, payé en crédits Lovable. Elle s’ajoute à la revue de la PR, elle ne la remplace pas.`
              : // An unasked continuation's reason is the service's own, in English: the review it continues gave Copilot's.
                `Copilot n’a pas relu cette version de la PR${scope ? '' : ` (${input.why})`} : la porte de fusion l’a fait relire par le relais Lovable, payé en crédits Lovable.`,
          ]),
      ...(scope
        ? [
            '',
            `**Suite d’une relecture précédente** : seuls les ${targets.length} fichier(s) qu’elle n’avait pas relus${after !== undefined ? ' (et, sa liste coupée, tous ceux qui la suivaient, sauf les inchangés depuis la version relue avant)' : ''} sont lus ici ; ses remarques restent dans ses propres fils, et une ligne qu’elle a déjà commentée n’en reçoit pas un second.${input.askedBy ? '' : ' La porte de fusion a pu compter la relecture de cette version avant cette suite : ces fils s’ajoutent à la PR comme ceux de n’importe qui, sans relancer la porte (`gh workflow run merge-gate.yml -f pr=<numéro>` la relance).'}`,
          ]
        : []),
      '',
      targets.length === 0
        ? scope
          ? 'Rien à relire : aucun des fichiers non relus ne figure plus dans le diff relisible de cette PR.'
          : past && unchanged.size > 0
            ? `Rien à relire : aucun des ${unchanged.size} fichier(s) relisibles de cette PR n’a changé depuis la version précédente (\`${past.head.slice(0, 7)}\`), déjà relue.`
          : `Rien à relire : ${g.skipped.length} fichier(s), aucun avec un diff écrit à la main (verrous, build, binaires, fichiers supprimés, ou diff trop gros pour que GitHub le montre).`
        : `**${threads.length - refused.length} remarque(s) en fil** sur \`${input.head.slice(0, 7)}\` · ${finals.length} retenue(s) et ${rejected} écartée(s) à la vérification, ${unverified.length} non vérifiée(s), sur ${candidates.length} candidate(s).`,
      ...(past && targets.length > 0
        ? [
            '',
            `Une version précédente (\`${past.head.slice(0, 7)}\`) avait été relue${unchanged.size > 0 ? ` : ${unchanged.size} fichier(s) inchangé(s) depuis ne sont pas relus ici, et un fil` : ' : un fil'} ne s’ouvre que sur du code changé depuis, ou pris comme nouveau (fichier que cette relecture n’avait pas lu, dont une remarque était restée sans fil, dont une ligne changée est touchée par le défaut d’un fil qui ne le nomme pas, ou qui ne se compare pas), ou pour un problème important qu’aucun fil n’a signalé.${settled > 0 ? ` ${settled} remarque(s) déjà réglée(s) dans un fil de la PR ne sont pas reposées.` : ''}${merged > 0 ? ` ${merged} doublon(s) regroupé(s) avec la remarque de même cause.` : ''}`,
          ]
        : []),
      ...(unread.length > 0
        ? [
            '',
            // The items follow the heading with no blank line between: `unreadPaths` reads them back from here.
            interrupted
              ? `${UNREAD_HEADING} (relais arrêté avant leur lecture)`
              : `${UNREAD_HEADING} (le relais n’a pas pu les lire en ${passes} passe(s)${timeUp ? ', ou le temps de la recherche est épuisé' : ''} ; une suite de cette relecture relit seulement ceux-là — l’app \`lovable-reviewer\` la lance d’elle-même là où elle est installée, et on peut la demander : commentaire \`@lovable-reviewer\` ou étiquette \`${ASK_LABEL}\`${input.askedBy ? '' : ' ; la relecture compte quand même comme la revue de la PR'})`,
            ...fit(listed.unread, unreadMax),
          ]
        : []),
      ...(offThread.length > 0 ? ['', offHeading, ...spill(offHeading, listed.off, offMax, rest)] : []),
      ...(overCap.length > 0 ? ['', capHeading, ...spill(capHeading, listed.cap, capMax, rest)] : []),
      ...(stillOpen.length > 0 ? ['', openHeading, ...spill(openHeading, listed.open, openMax, rest)] : []),
      ...(onReadCode.length > 0 ? ['', readHeading, ...spill(readHeading, listed.read, readMax, rest)] : []),
      ...(notVerified.length > 0 ? ['', unverifiedHeading, ...spill(unverifiedHeading, listed.unverified, unverifiedMax, rest)] : []),
      '',
      '<details><summary>Comment cette relecture a été faite</summary>',
      '',
      `- ${targets.length - unread.length} fichier(s) relu(s) sur ${targets.length}, en ${chunks.length} lot(s), avec leur contenu entier quand il tient dans un appel${g.skipped.length > 0 ? ` ; ${g.skipped.length} ignoré(s) : ${skipped}` : ''}.`,
      `- Recherche : d’abord chaque lot par ${WIDE.label} (${SECOND.label} s’il échoue), pour qu’aucun fichier ne reste sans lecteur — ${read.size} lot(s) lu(s) sur ${chunks.length}, en ${passes} passe(s) ; puis ${SECOND.label} sur chaque lot${cross ? `, une passe transversale ${crossCut ? `sur le début de chaque fichier seulement (${crossCut.percent} % du diff${unchanged.size > 0 ? ' des fichiers relus' : ''}, ${crossCut.per} caractères au plus par fichier : sa taille est bornée)` : unchanged.size > 0 ? 'sur le diff des fichiers relus' : 'sur le diff entier'}${crossAnswered ? '' : ' (restée sans réponse)'}` : ''}${comparing.length > 0 ? `, une comparaison entre lots de ce que chacun définit, suppose ou promet (${noted.length} note(s) de ${notedParts} lot(s), ${compared} appel(s) réussi(s) sur ${comparing.length})` : ''} — ${searched} recherche(s) de plus faite(s) sur ${depth.length}${scope ? ' ; une suite ne refait pas de passe transversale' : ''}.`,
      `- Vérification de chaque candidate contre le code par ${DEEP.label} pour les importantes, ${SECOND.label} pour les autres (${WIDE.label} en secours)${between.length > 0 ? ', celles qui opposent deux lots avec le code des deux côtés' : ''}.`,
      `- ${tally.ok} appel(s) réussi(s) sur ${tally.calls}${failures ? ` (échecs : ${failures})` : ''} · ${tally.prompt} jetons lus, ${tally.completion} écrits dont ${tally.reasoning} de raisonnement · ${seconds(clock() - t0)}.`,
      `- Modèles qui ont répondu : ${answered || 'aucun'}.`,
      '',
      '</details>',
    ].join('\n');
    return { text, rest };
  };
  // Unasked, both callers relay only a head Copilot has not reviewed: a Copilot review of this head seen now
  // arrived during the relay, and stands. One of an earlier head does not: this head still has no review.
  // Every page: the newest review is on the last. A review a person asked for is theirs to have.
  let ofHead = false;
  for (let page = 1; !input.askedBy && !ofHead; page++) {
    const batch = await gh.rest<{ user?: { login?: string } | null; state?: string; commit_id?: string }[] | null>('GET', gh.repoPath(`/pulls/${input.number}/reviews?per_page=100&page=${page}`));
    if (batch.status !== 200) break;
    const list = batch.data ?? [];
    for (const r of list) {
      if (!COPILOT_NAMES.includes(r.user?.login ?? '') || r.state === 'DISMISSED' || r.state === 'PENDING') continue;
      if (r.commit_id === input.head) ofHead = true;
    }
    if (list.length < 100) break;
  }
  if (ofHead) {
    log('Lovable : Copilot a relu cette version de la PR pendant la relecture, rien n’est posté');
    return { kind: 'copilot', commit: input.head };
  }
  // Minutes went by (the reviews' pages too, read just above): a review of a head the pull request has left would count for the new one.
  const now = await gh.rest<{ head?: { sha?: string } } | null>('GET', gh.repoPath(`/pulls/${input.number}`));
  if (now.status !== 200 || now.data?.head?.sha !== input.head) {
    log(`Lovable : la tête a bougé pendant la relecture (ou la PR est introuvable), rien n’est posté`);
    return { kind: 'moved' };
  }
  const { threads: posted, rest } = await post(gh, input.number, input.head, threads, body);
  const followed = followUps(input.head, rest);
  const sent = await follow(gh, input.number, followed, log);
  const facts = `${posted} fil(s)${followed.length > 0 ? `, ${sent}/${followed.length} commentaire(s) de suite` : ''}, ${finals.length}/${candidates.length} candidate(s) retenue(s)${unread.length > 0 ? `, ${unread.length} fichier(s) non relu(s)` : ''}, ${tally.ok}/${tally.calls} appels, ${tally.prompt} → ${tally.completion} jetons, ${seconds(clock() - t0)}`;
  if (interrupted) return { kind: 'failed', failure: interrupted, threads: posted, line: `relecture Lovable interrompue (${interrupted}), postée pour information : ${facts}` };
  return { kind: 'reviewed', threads: posted, line: `relue par Lovable : ${facts}`, read: targets.length - unread.length, unread: unread.length };
}
