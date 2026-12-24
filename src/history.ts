import { changedLines } from './diff.ts';
import { canWrite, listAll, readFile, type Api, type FileText } from './github.ts';
import { ASKED_MARK, COPILOT_LOGIN, leftOf, LOVABLE_MARK, oneLine, shares } from './model.ts';

/**
 * What a review from the second version of a pull request on knows of the ones before it: the version last
 * reviewed, the lines changed since, and what its threads already discussed. Without it each version was read
 * as if new: on email-revenge #3 (2026-12-23) six versions opened 62 threads, and about half of the threads
 * opened after a pull request's first review, on the five pull requests measured, sat on code the review
 * before had already read.
 */

export const COPILOT_NAMES: readonly string[] = [COPILOT_LOGIN, `${COPILOT_LOGIN}[bot]`, 'Copilot'];

/** Copilot also answers a request it could not serve (its credits, an error) with a review, which read nothing: its first sentence says so. */
const COPILOT_READ_NOTHING = /^\s*Copilot\b[^.\n]*\b(?:unable to review|wasn['’]t able to review)\b/i;

/** Whether a Copilot review left a file unread: it names them under "Files not reviewed (1)", as `* **path**: reason`, the path as code or not. Any file may be one when it names fewer than it counts. */
function copilotSkipped(body: string): (path: string) => boolean {
  const [list, count] = /^(?:<\w+>|[^\w\n])*Files not reviewed(?: \((\d+)\))?[\s\S]*?(?=<\/details>|$(?![\s\S]))/m.exec(body) ?? [];
  if (list === undefined) return () => false;
  const paths = new Set([...list.matchAll(/^[*-] \*\*(.+?)\*\*:/gm)].map((m) => m[1] as string));
  return (path) => paths.has(path) || paths.has(`\`${path}\``) || paths.size < Number(count ?? 1);
}

/** The full mark of a review of ours, asked or standing in: an interrupted one carries none. */
const MARKED = new RegExp(`^(?:${LOVABLE_MARK}|${ASKED_MARK}) head=([0-9a-f]{40}) -->`);

/** Whether what an account writes on the pull request counts. */
export type Trust = (type: string | undefined, association: string | undefined, login: string | undefined) => Promise<boolean>;

/**
 * Those who may write to the repository, asked once each: its owner, the apps installed on it, and the members
 * and collaborators who do not only read; one GitHub does not answer for does not count. Only theirs is a
 * review that carries our mark, and on a public repository, where anyone may answer a thread "by design",
 * only their answers count.
 */
export function writersOf(gh: Api): Trust {
  const asked = new Map<string, Promise<boolean>>();
  return async (type, association, login) => {
    if (type === 'Bot' || association === 'OWNER') return true;
    if (!login || (association !== 'MEMBER' && association !== 'COLLABORATOR')) return false;
    const writes = asked.get(login) ?? canWrite(gh, login).catch(() => false);
    asked.set(login, writes);
    return writes;
  };
}

/** Whose answers count on a private repository: everyone there was let in. */
export const everyone: Trust = async () => true;

const why = (error: unknown) => (error instanceof Error ? error.message : String(error));

export interface PreviousVersion {
  head: string;
  /** When its first review was posted, as GitHub dates it; null when it does not say. */
  at: string | null;
  /** Whether that version's reviews all left this file unread, or left a finding on it without a verdict, a thread, or its name in that thread. */
  left: (path: string) => boolean;
}

interface ListedReview {
  body?: string | null;
  commit_id?: string | null;
  state?: string;
  submitted_at?: string | null;
  author_association?: string;
  user?: { login?: string; type?: string } | null;
}

/**
 * The version of the pull request reviewed last before `head`, by Copilot or by the relay; null on a first
 * review, and when GitHub does not give the reviews. Every file counts as left when GitHub gives their list in
 * part, or when a review of ours does not say what it left: one an older gate wrote.
 */
export async function previousVersion(gh: Api, number: number, head: string, writes: Trust, log: (line: string) => void): Promise<PreviousVersion | null> {
  let list: { items: ListedReview[]; missing: string | null };
  try {
    list = await listAll<ListedReview>(gh, gh.repoPath(`/pulls/${number}/reviews`));
  } catch (error) {
    log(`Lovable : revues précédentes illisibles (${why(error)}), cette version est relue comme une première`);
    return null;
  }
  /** Oldest first, as GitHub lists them. */
  const versions: { head: string; at: string | null; body: string; copilot: boolean }[] = [];
  for (const r of list.items) {
    const body = r.body ?? '';
    if (COPILOT_NAMES.includes(r.user?.login ?? '')) {
      if (r.commit_id && r.state !== 'DISMISSED' && r.state !== 'PENDING' && !COPILOT_READ_NOTHING.test(body)) versions.push({ head: r.commit_id, at: r.submitted_at ?? null, body, copilot: true });
      continue;
    }
    const marked = MARKED.exec(body)?.[1];
    if (marked && marked === r.commit_id && (await writes(r.user?.type, r.author_association, r.user?.login))) versions.push({ head: marked, at: r.submitted_at ?? null, body, copilot: false });
  }
  const last = versions.filter((v) => v.head !== head).at(-1);
  if (list.missing !== null) log(`Lovable : revues précédentes lues en partie (${list.missing}), ${last ? 'chaque fichier est pris comme nouveau' : 'cette version est relue comme une première'}`);
  if (!last) return null;
  const reviews = versions.filter((v) => v.head === last.head);
  const at = reviews[0]?.at ?? null;
  const leftBy = reviews.filter((v) => v.copilot).map((v) => copilotSkipped(v.body));
  const ours = reviews.filter((v) => !v.copilot).map((v) => leftOf(v.body));
  /** What the last of them left unread is what all of them did: a continuation reads what the one before left. */
  const unread = ours.at(-1)?.unread;
  const unsettled = ours.map((o) => o?.unsettled);
  if (list.missing !== null || unsettled.some((paths) => !paths)) return { head: last.head, at, left: () => true };
  if (unread) leftBy.push((path) => unread.includes(path));
  const open = new Set(unsettled.flatMap((paths) => paths ?? []));
  return { head: last.head, at, left: (path) => open.has(path) || leftBy.every((leaves) => leaves(path)) };
}

/** The lines of a file changed since the previous version; `all` when that version did not hold it, or left it unread. */
export type Since = ReadonlySet<number> | 'all';

/**
 * What changed in a file since the previous version, from its two contents rather than GitHub's comparison of
 * the two commits: a version is usually an amended commit pushed over the last, and that comparison starts from
 * their common ancestor, the whole pull request. What cannot be compared counts as changed: a file that version
 * left, or no longer serves, one that is a symbolic link or not UTF-8 at either. The two contents do not say
 * what the earlier diff showed: code a change of base alone brings into the diff counts as read.
 */
export async function changedSince(gh: Api, previous: PreviousVersion, path: string, now: FileText | null, log: (line: string) => void): Promise<Since> {
  if (!now?.exact || previous.left(path)) return 'all';
  try {
    const before = await readFile(gh, path, previous.head);
    if (!before?.exact) return 'all';
    const lines = changedLines(before.text, now.text);
    // A file emptied has no line left to stand for what was removed.
    return lines.size === 0 && before.text !== now.text ? 'all' : lines;
  } catch (error) {
    log(`Lovable : ${oneLine(path)} sans comparaison avec la version précédente (${why(error)}), pris comme nouveau`);
    return 'all';
  }
}

/** The most a review takes before it is posted: it read the pull request that long before its date, at the earliest. */
const REVIEW_MS = 3 * 3_600_000;

/**
 * Whether the pull request changed base since the version reviewed at `at`: its diff may then hold files that review
 * was never shown, the same at both versions. True when GitHub does not say.
 */
export async function retargeted(gh: Api, number: number, at: string | null, log: (line: string) => void): Promise<boolean> {
  try {
    const { items, missing } = await listAll<{ event?: string; created_at?: string }>(gh, gh.repoPath(`/issues/${number}/events`));
    if (missing !== null) throw new Error(missing);
    const from = at === null ? -Infinity : Date.parse(at) - REVIEW_MS;
    return items.some((e) => (e.event === 'base_ref_changed' || e.event === 'automatic_base_change_succeeded') && !(Date.parse(e.created_at ?? '') < from));
  } catch (error) {
    log(`Lovable : changements de branche de base illisibles (${why(error)}), les fichiers inchangés sont relus aussi`);
    return true;
  }
}

/** How far from a changed line a finding still counts as on it: models cite the statement or its neighbour. */
export const NEAR = 3;

export function isNew(since: Since, line: number): boolean {
  if (since === 'all') return true;
  for (let n = line - NEAR; n <= line + NEAR; n++) if (since.has(n)) return true;
  return false;
}

/** Whether a text names a file as our comments do: between two backticks, alone or with its line or lines. One backtick too many before it changes nothing. */
export const names = (text: string, path: string): boolean =>
  text.split('`').slice(1, -1).some((code) => code === path || code.replace(/:\d+(?:[-–]\d+)?$/, '') === path);

/** Whether a thread sends its reader to a file: it sits on it, or names it. By file, as lines move from one version to the next. */
export const shows = (d: Discussion, path: string): boolean => d.path === path || d.said.some((s) => names(s.text, path));

/** Characters the changed lines of one file take at most in a sheet. */
const RANGES_MAX = 400;

/** The changed lines of a file as the models read them: `12-40, 55`; a long list merges its nearest ranges, never leaving a changed line out. */
function rangesOf(since: Since): string {
  if (since === 'all') return 'all of it';
  const lines = [...since].sort((a, b) => a - b);
  for (let gap = 1; ; gap *= 2) {
    const ranges: [number, number][] = [];
    for (const n of lines) {
      const last = ranges.at(-1);
      if (last && n - last[1] <= gap) last[1] = n;
      else ranges.push([n, n]);
    }
    const text = ranges.map(([from, to]) => (from === to ? `${from}` : `${from}-${to}`)).join(', ') || 'none';
    if (text.length <= RANGES_MAX) return text;
  }
}

/** Characters kept, in a list too long, for the line that says what is left out. */
const TRAILER = 160;

/** `path: its changed lines` for each file, within `max` characters: the files changed in part first, the untouched ones last; one line says what is left out. */
export function changedSheet(files: readonly (readonly [string, Since])[], max: number): string[] {
  const order = ([, since]: readonly [string, Since]) => (since === 'all' ? 1 : since.size === 0 ? 2 : 0);
  const sorted = [...files].sort((a, b) => order(a) - order(b));
  const lines = sorted.map(([path, since]) => `${oneLine(path)}: ${rangesOf(since)}`);
  if (lines.reduce((n, l) => n + l.length + 1, 0) <= max) return lines;
  let kept = 0;
  for (let size = 0; kept < lines.length; kept++) {
    size += (lines[kept] as string).length + 1;
    if (size > max - TRAILER) break;
  }
  const changed = sorted.slice(kept).filter((f) => order(f) < 2).length;
  const out = lines.length - kept;
  return [...lines.slice(0, kept), changed > 0 ? `(and ${out} more files, ${changed} of them changed: take a file missing from this list as changed)` : `(and ${out} more files, unchanged)`];
}

/** A thread of the pull request, whoever opened it, with its last answers. */
export interface Discussion {
  n: number;
  path: string;
  /** Its line in this version; null when the code it was opened on is gone, or is code the pull request removes. */
  line: number | null;
  /** The line it was opened on, in the version of the time, or in the code before the pull request. */
  oldLine: number | null;
  resolved: boolean;
  url: string;
  /** Its opening, then the last answers that count. */
  said: { by: string; text: string }[];
  /** Whether only strangers wrote in it: the models read what it raises, but it settles nothing and holds back no thread. */
  stranger: boolean;
}

const COMMENT = 'id url body authorAssociation author{__typename login}';
const LATEST = `pageInfo{hasPreviousPage startCursor} nodes{${COMMENT}}`;
const DISCUSSIONS_QUERY = `query($owner:String!,$name:String!,$number:Int!,$after:String){
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      reviewThreads(first:100,after:$after){
        pageInfo{hasNextPage endCursor}
        nodes{id isResolved path line originalLine diffSide opening:comments(first:1){nodes{${COMMENT}}} latest:comments(last:100){${LATEST}}}
      }
    }
  }
}`;
const OLDER_QUERY = `query($id:ID!,$before:String!){
  node(id:$id){... on PullRequestReviewThread{latest:comments(last:100,before:$before){${LATEST}}}}
}`;

interface RawComment {
  id: string;
  url: string;
  body: string;
  authorAssociation?: string;
  author: { __typename?: string; login: string } | null;
}

interface Latest {
  pageInfo: { hasPreviousPage: boolean; startCursor: string | null };
  nodes: (RawComment | null)[];
}

export interface RawThread {
  id: string;
  isResolved: boolean;
  path: string;
  line: number | null;
  originalLine: number | null;
  /** `LEFT`: its lines are those of the code before the pull request. */
  diffSide: 'LEFT' | 'RIGHT';
  opening: { nodes: (RawComment | null)[] };
  latest: Latest;
}

interface DiscussionsAnswer {
  repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: (RawThread | null)[] } } | null } | null;
}

/** The answers kept of a thread, its last ones. */
const ANSWERS = 3;
/** The pages of a hundred comments read of one thread at most, from its end, until they hold that many: those of strangers do not count, and may be posted to push the others away. */
const COMMENT_PAGES = 10;

/** A comment's words on one line, without its footer and its hidden marks. */
const plain = (body: string) =>
  body
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<sub>[\s\S]*?<\/sub>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * The pull request's threads, oldest first, without the answers of strangers. Throws when GitHub does not give them
 * all; a thread whose older comments it does not give keeps the answers read, which the log says.
 */
export async function discussionsOf(gh: Api, number: number, trust: Trust, log: (line: string) => void): Promise<Discussion[]> {
  const out: Discussion[] = [];
  let after: string | null = null;
  for (;;) {
    const data: DiscussionsAnswer = await gh.graphql<DiscussionsAnswer>(DISCUSSIONS_QUERY, { owner: gh.owner, name: gh.repo, number, after });
    const threads = data.repository?.pullRequest?.reviewThreads;
    if (!threads) throw new Error('fils de la PR illisibles');
    for (const t of threads.nodes) {
      const first = t?.opening.nodes[0];
      if (!t || !first) continue;
      const counts = (c: RawComment) => trust(c.author?.__typename, c.authorAssociation, c.author?.login);
      const answers: RawComment[] = [];
      for (let latest: Latest | undefined = t.latest, page = 1; latest; page++) {
        const counted: RawComment[] = [];
        for (const c of latest.nodes) if (c && c.id !== first.id && (await counts(c))) counted.push(c);
        answers.unshift(...counted);
        const { hasPreviousPage, startCursor }: Latest['pageInfo'] = latest.pageInfo;
        if (answers.length >= ANSWERS || !hasPreviousPage || !startCursor || page === COMMENT_PAGES) break;
        try {
          latest = (await gh.graphql<{ node: { latest?: Latest } | null }>(OLDER_QUERY, { id: t.id, before: startCursor })).node?.latest;
          if (!latest) throw new Error('page absente');
        } catch (error) {
          log(`Lovable : anciens commentaires de ${first.url} illisibles (${why(error)}), une réponse ancienne peut manquer`);
          break;
        }
      }
      const outside = !(await counts(first));
      const said = (c: RawComment) => ({ by: c.author?.login ?? 'ghost', text: plain(c.body) });
      const opening = said(first);
      out.push({
        n: out.length + 1,
        path: t.path,
        line: t.diffSide === 'LEFT' ? null : t.line,
        oldLine: t.originalLine,
        resolved: t.isResolved,
        url: first.url,
        said: [outside ? { ...opening, by: `${opening.by} (from outside)` } : opening, ...answers.slice(-ANSWERS).map(said)],
        stranger: outside && answers.length === 0,
      });
    }
    const { hasNextPage, endCursor } = threads.pageInfo;
    if (!hasNextPage) return out;
    if (!endCursor || endCursor === after) throw new Error('fils de la PR : curseur absent ou répété');
    after = endCursor;
  }
}

/** `text` within `max` characters, its middle left out: an answer often ends on its decision. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const tail = Math.floor(max / 3);
  return `${text.slice(0, max - tail - 3)} … ${text.slice(-tail)}`;
}

/**
 * The discussions one call gets, within `max` characters: those on its files first, then the newest, those only
 * strangers wrote in after all the others. Half the room gives those on its files in full; the rest get theirs
 * in short, so that as many as possible are known at all. `shown`: their numbers, the only ones its answer may name.
 */
export function discussionSheet(all: readonly Discussion[], paths: ReadonlySet<string>, max: number): { text: string; shown: Set<number> } {
  const here = (d: Discussion) => (paths.has(d.path) ? 0 : 1) + (d.stranger ? 2 : 0);
  const lines: string[] = [];
  const shown = new Set<number>();
  let size = 0;
  const place = (d: Discussion) => (d.line !== null ? `:${d.line}` : d.oldLine !== null ? ` (line ${d.oldLine} of an older version)` : '');
  const written = (d: Discussion, openingMax: number, answersMax: number, answerMax: number) => {
    const answers = d.said.slice(1);
    const rooms = shares(answers.map((a) => a.text.length), answersMax, answerMax);
    return [
      `[${d.n}] ${oneLine(d.path)}${place(d)} · ${d.resolved ? 'resolved' : 'open'}${d.said.length === 1 ? ' · no answer' : ''}`,
      `  ${d.said[0]?.by}: ${clip(d.said[0]?.text ?? '', openingMax)}`,
      ...answers.map((a, i) => `  ${a.by}: ${clip(a.text, rooms[i] as number)}`),
    ].join('\n');
  };
  for (const d of [...all].sort((a, b) => here(a) - here(b) || b.n - a.n)) {
    const full = written(d, 400, 350 * ANSWERS, 350);
    const text = here(d) === 0 && size + full.length < max / 2 ? full : written(d, 130, 240, 180);
    if (size + text.length + 1 > max) continue;
    lines.push(text);
    shown.add(d.n);
    size += text.length + 1;
  }
  return { text: lines.join('\n'), shown };
}

/** What the reviews before this one leave to it. */
export interface Past {
  /** The version reviewed last. */
  head: string;
  /** Per file, what changed since; a file absent from it is new. */
  since: ReadonlyMap<string, Since>;
  /** Whether it changed base since: a file that did not change may never have been shown to that review. */
  retargeted: boolean;
  discussions: readonly Discussion[];
}

/**
 * What the reviews up to `previous` leave to this one, `since` holding what changed in each file it reads.
 * Threads GitHub does not give are said in the log and left out.
 */
export async function pastOf(gh: Api, number: number, previous: PreviousVersion, since: ReadonlyMap<string, Since>, trust: Trust, log: (line: string) => void): Promise<Past> {
  const { head } = previous;
  let discussions: Discussion[] = [];
  try {
    discussions = await discussionsOf(gh, number, trust, log);
  } catch (error) {
    log(`Lovable : fils de la PR illisibles (${why(error)}), un point déjà discuté peut revenir`);
  }
  const whole = [...since.values()].filter((s) => s === 'all').length;
  const changed = [...since.values()].filter((s) => s !== 'all' && s.size > 0).length;
  log(`Lovable : version précédente ${head.slice(0, 7)}, ${changed} fichier(s) changé(s) depuis et ${whole} pris comme nouveau(x) sur ${since.size}, ${discussions.length} fil(s) déjà discuté(s)`);
  return { head, since, retargeted: await retargeted(gh, number, previous.at, log), discussions };
}
