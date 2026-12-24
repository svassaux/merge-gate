/**
 * What the Lovable review reads of a pull request, cut to the size of one relay call. Pure: the
 * review engine (review.ts) fetches, this file shapes.
 */

/** One changed file, as `GET /pulls/{n}/files` lists it. */
export interface FileDiff {
  path: string;
  /** `added`, `modified`, `renamed`, `removed`, `copied`, `changed`, `unchanged`. */
  status: string;
  /** Absent for a binary file, and for a diff GitHub deems too large to show. */
  patch: string | null;
}

/** Lock files and build output: machine-written, and what a reviewer skips too. */
const LOCK_FILES = new Set([
  'pnpm-lock.yaml',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'bun.lockb',
  'composer.lock',
  'Cargo.lock',
  'poetry.lock',
  'Pipfile.lock',
  'uv.lock',
  'Gemfile.lock',
  'go.sum',
]);
/**
 * Build output and installed dependencies at any depth (a package of a monorepo included), and test
 * snapshots. Not `build/`: as often a folder of hand-written scripts and configuration as one of output.
 */
const GENERATED_DIR = /(?:^|\/)(?:dist|vendor|node_modules|\.next|coverage|__snapshots__)\//;
const GENERATED_EXT = /\.(?:min\.js|min\.css|map|snap|svg|png|jpe?g|gif|webp|ico|pdf|woff2?|ttf|otf|eot|mp3|mp4|zip|gz)$/i;

/** Whether the review reads this file: a text diff a person wrote, still present at the head. */
export function reviewable(f: FileDiff): boolean {
  if (!f.patch || f.status === 'removed') return false;
  const name = f.path.slice(f.path.lastIndexOf('/') + 1);
  return !LOCK_FILES.has(name) && !GENERATED_DIR.test(f.path) && !GENERATED_EXT.test(f.path);
}

export interface Annotated {
  /** The hunks, each kept line prefixed by its line number in the new file. */
  text: string;
  /** New-file lines GitHub accepts a review comment on (`side: RIGHT`): the hunks' added and context lines. */
  commentable: Set<number>;
  /** The added lines alone. */
  added: Set<number>;
}

const HUNK = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/**
 * A unified patch with the new file's line numbers written in, so a model cites the line a comment
 * goes on instead of counting: `    12 + added`, `    13   context`, `       - removed`.
 */
export function annotate(patch: string): Annotated {
  const out: string[] = [];
  const commentable = new Set<number>();
  const added = new Set<number>();
  let next = 0;
  for (const line of patch.split('\n')) {
    const hunk = HUNK.exec(line);
    if (hunk) {
      next = Number(hunk[1]);
      out.push(line);
      continue;
    }
    // `\ No newline at end of file`, and the empty string a trailing newline leaves.
    if (line === '' || line.startsWith('\\')) continue;
    const code = line.slice(1);
    if (line[0] === '-') {
      out.push(`${' '.repeat(6)} - ${code}`);
      continue;
    }
    commentable.add(next);
    if (line[0] === '+') added.add(next);
    out.push(`${String(next).padStart(6)} ${line[0] === '+' ? '+' : ' '} ${code}`);
    next++;
  }
  return { text: out.join('\n'), commentable, added };
}

/** A file's content with its line numbers, the way the annotated diff cites them. */
export function numbered(content: string): string {
  const lines = content.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines.map((line, i) => `${String(i + 1).padStart(6)}| ${line}`).join('\n');
}

/** One file as a review call sees it: its annotated diff, and its whole content when it fits. */
export interface Unit {
  path: string;
  diff: string;
  /** Numbered content at the head, or null when it did not fit or could not be read. */
  content: string | null;
  /** Set when the diff was cut: which part of the file's diff this unit holds. */
  part?: string;
}

/** What a unit weighs in a call, in characters. */
export const weight = (u: Unit) => u.path.length + u.diff.length + (u.content?.length ?? 0) + 64;

const CONTINUED = '[… the hunk goes on from the previous part]';

/**
 * A hunk over `budget` characters, split at its lines into pieces that fit: every line keeps its
 * number, so nothing of a long new file is lost. Only a single line longer than a call is cut.
 */
function splitHunk(hunk: string, budget: number): string[] {
  if (hunk.length <= budget) return [hunk];
  const room = budget - CONTINUED.length - 1;
  const parts: string[] = [];
  let current = '';
  for (const raw of hunk.split('\n')) {
    const line = raw.length > room ? `${raw.slice(0, room - 20)} [… line cut]` : raw;
    if (current && current.length + line.length + 1 > budget) {
      parts.push(current);
      current = CONTINUED;
    }
    current = current ? `${current}\n${line}` : line;
  }
  if (current) parts.push(current);
  return parts;
}

/** Split an annotated diff at its hunks into pieces of at most `budget` characters; a hunk alone over it at its lines. */
function splitDiff(diff: string, budget: number): string[] {
  const hunks: string[] = [];
  for (const line of diff.split('\n')) {
    if (line.startsWith('@@') || hunks.length === 0) hunks.push(line);
    else hunks[hunks.length - 1] += `\n${line}`;
  }
  const pieces: string[] = [];
  let current = '';
  for (const h of hunks.flatMap((hunk) => splitHunk(hunk, budget))) {
    if (current && current.length + h.length + 1 > budget) {
      pieces.push(current);
      current = '';
    }
    current = current ? `${current}\n${h}` : h;
  }
  if (current) pieces.push(current);
  return pieces;
}

/**
 * The order of paths in a review, and so of its list of unread files: one fixed collation, whatever the
 * locale of the process (a review written in the gate's job is continued by the reviewer app). Two paths it
 * calls equal (an é composed or decomposed, which Git tells apart) go by their code units: a list cut between
 * them would otherwise leave the second out of its continuation, neither listed nor after the cut.
 */
const PATH_ORDER = new Intl.Collator('en');
export const comparePaths = (a: string, b: string): number => PATH_ORDER.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);

/**
 * Pack the files into chunks of at most `budget` characters, one relay call each, in path order so a
 * chunk keeps neighbouring files together. A file too large with its content goes without it; a diff
 * too large on its own is split at its hunks, and a hunk too large at its lines, into several units of
 * the same file.
 */
export function pack(units: readonly Unit[], budget: number): Unit[][] {
  const fitted: Unit[] = [];
  for (const u of [...units].sort((a, b) => comparePaths(a.path, b.path))) {
    if (weight(u) <= budget) fitted.push(u);
    else if (weight({ ...u, content: null }) <= budget) fitted.push({ ...u, content: null });
    else {
      const pieces = splitDiff(u.diff, budget - u.path.length - 128);
      pieces.forEach((diff, i) => fitted.push({ path: u.path, diff, content: null, part: `${i + 1}/${pieces.length}` }));
    }
  }
  const chunks: Unit[][] = [];
  let current: Unit[] = [];
  let used = 0;
  for (const u of fitted) {
    if (current.length > 0 && used + weight(u) > budget) {
      chunks.push(current);
      current = [];
      used = 0;
    }
    current.push(u);
    used += weight(u);
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/**
 * The line a comment goes on: `line` itself when GitHub accepts a comment there, else the nearest
 * added line within `reach`, else the nearest context line within it; null when none.
 */
export function anchor(line: number, a: Pick<Annotated, 'commentable' | 'added'>, reach = 3): number | null {
  if (a.commentable.has(line)) return line;
  for (const lines of [a.added, a.commentable]) {
    for (let d = 1; d <= reach; d++) {
      if (lines.has(line - d)) return line - d;
      if (lines.has(line + d)) return line + d;
    }
  }
  return null;
}

/** How deep `changedLines` pairs the lines between two pairs: a file made to nest without end would exhaust the stack. */
const DEPTH = 50;

/**
 * How many lines right above `lines[from, to)`, a stretch the other text lacks, it may as well be missing
 * instead: those found again further down, in the same order, so that the same text is left without them.
 */
function above(lines: readonly string[], from: number, to: number): number {
  let top = from;
  for (let k = to; top > 0; top--) {
    do k--;
    while (k >= top && lines[k] !== lines[top - 1]);
    if (k < top) break;
  }
  return from - top;
}

/** The same, of the lines right below it. */
function below(lines: readonly string[], from: number, to: number): number {
  let end = to;
  for (let k = from - 1; end < lines.length; end++) {
    do k++;
    while (k < end && lines[k] !== lines[end]);
    if (k === end) break;
  }
  return end - to;
}

/**
 * The lines of `after` that `before` does not hold, 1-based. A removal leaves no line of its own: the lines
 * on both sides of the gap stand for it. Never too few: a line left out sits in both texts, in the same
 * order; where the lines repeat too much to be paired (none is unique in a stretch, or stretches nest past
 * `DEPTH`), the whole stretch counts, and lines added to a run of the same ones, or taken from it, count
 * wherever in the run they may have been, whatever else changed beside it. Of lines that changed places, some are
 * taken for the ones that moved, as any comparison must. A line holds its end: the last one changes with the final
 * newline.
 */
export function changedLines(before: string, after: string): Set<number> {
  const linesOf = (text: string) => (text === '' ? [] : text.split(/(?<=\n)/));
  const a = linesOf(before);
  const b = linesOf(after);
  const changed = new Set<number>();
  /** Compares a[a0, a1) with b[b0, b1). */
  const walk = (a0: number, a1: number, b0: number, b1: number, depth: number): void => {
    while (a0 < a1 && b0 < b1 && a[a0] === b[b0]) {
      a0++;
      b0++;
    }
    while (a0 < a1 && b0 < b1 && a[a1 - 1] === b[b1 - 1]) {
      a1--;
      b1--;
    }
    if (a0 === a1 && b0 === b1) return;
    const pairs = a0 === a1 || b0 === b1 || depth === DEPTH ? [] : uniquePairs(a, a0, a1, b, b0, b1);
    if (pairs.length === 0) {
      // The lines on both sides of what was removed stand for it, wherever it may have been; where others took
      // its place, they stand for it there.
      const beside = (moves: number) => (moves > 0 || b0 === b1 ? moves + 1 : 0);
      const up = Math.max(above(b, b0, b1), beside(above(a, a0, a1)));
      const down = Math.max(below(b, b0, b1), beside(below(a, a0, a1)));
      for (let n = Math.max(1, b0 + 1 - up); n <= Math.min(b.length, b1 + down); n++) changed.add(n);
      return;
    }
    for (const [i, j] of pairs) {
      walk(a0, i, b0, j, depth + 1);
      a0 = i + 1;
      b0 = j + 1;
    }
    walk(a0, a1, b0, b1, depth + 1);
  };
  walk(0, a.length, 0, b.length, 0);
  return changed;
}

/** The lines found once in each stretch, paired: the longest run of them that keeps the same order in both. */
function uniquePairs(a: readonly string[], a0: number, a1: number, b: readonly string[], b0: number, b1: number): [number, number][] {
  /** Where each line sits, or -1 when it sits there twice. */
  const places = (lines: readonly string[], from: number, to: number) => {
    const at = new Map<string, number>();
    for (let i = from; i < to; i++) at.set(lines[i] as string, at.has(lines[i] as string) ? -1 : i);
    return at;
  };
  const inB = places(b, b0, b1);
  const pairs: { i: number; j: number; before: number }[] = [];
  /** `runs[k]`: the pair that ends, the earliest in `b`, a run of k + 1 pairs. */
  const runs: number[] = [];
  for (const [line, i] of places(a, a0, a1)) {
    const j = inB.get(line) ?? -1;
    if (i < 0 || j < 0) continue;
    let low = 0;
    let high = runs.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if ((pairs[runs[mid] as number]?.j ?? 0) < j) low = mid + 1;
      else high = mid;
    }
    pairs.push({ i, j, before: low > 0 ? (runs[low - 1] as number) : -1 });
    runs[low] = pairs.length - 1;
  }
  const out: [number, number][] = [];
  for (let k = runs.at(-1) ?? -1; k >= 0; ) {
    const p = pairs[k] as (typeof pairs)[number];
    out.push([p.i, p.j]);
    k = p.before;
  }
  return out.reverse();
}
