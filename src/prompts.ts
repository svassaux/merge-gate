/**
 * What the Lovable review asks its models. The checklist is the one the workspace's `pr-reviewer`
 * agent was calibrated with on 622 real Copilot threads (2026-10-01), ordered by what Copilot found
 * most on these repositories, with the three defect families that cover nearly all of them.
 */

export type Severity = 'high' | 'medium' | 'low';

export const FINDING_PROPERTIES = {
  path: { type: 'string', description: 'The file, exactly as its header names it.' },
  line: { type: 'integer', description: 'The new-file line number printed left of a + or context line of that file’s diff.' },
  severity: { type: 'string', enum: ['high', 'medium', 'low'] },
  category: { type: 'string', description: 'A few words: the checklist item it falls under.' },
  title: { type: 'string', description: 'The defect in one sentence, at most 100 characters.' },
  explanation: { type: 'string', description: 'The concrete failure: which input or state, what goes wrong, why — 2 to 5 sentences.' },
  fix: { type: 'string', description: 'The fix, in one or two sentences or a short code excerpt; empty when obvious.' },
} as const;

export const FINDINGS_SCHEMA = {
  type: 'object',
  properties: {
    findings: {
      type: 'array',
      items: { type: 'object', properties: FINDING_PROPERTIES, required: Object.keys(FINDING_PROPERTIES) },
    },
  },
  required: ['findings'],
} as const;

/** At most this many facts per part: the ones likeliest to disagree with another part come first. */
export const FACTS_PER_PART = 12;

export const FACT_PROPERTIES = {
  key: { type: 'string', description: 'What the fact is about, as the code names it: a function, column, table, setting, environment variable, route, payload field, constant, message key, file or rule.' },
  path: { type: 'string', description: 'The file of this part the fact sits in, exactly as its header names it.' },
  line: { type: 'integer', description: 'The new-file line number the fact sits on.' },
  fact: { type: 'string', description: 'What this part defines, assumes or promises about it, with the exact name or value used here — one sentence, at most 200 characters.' },
} as const;

/** The first readers' answer when the review compares its parts: their findings, and the facts of their part another part must agree with. */
export const FINDINGS_FACTS_SCHEMA = {
  type: 'object',
  properties: {
    findings: FINDINGS_SCHEMA.properties.findings,
    facts: { type: 'array', items: { type: 'object', properties: FACT_PROPERTIES, required: Object.keys(FACT_PROPERTIES) } },
  },
  required: ['findings', 'facts'],
} as const;

/** A finding between two parts: anchored on one side, the other side named. */
export const COMPARE_SCHEMA = {
  type: 'object',
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          ...FINDING_PROPERTIES,
          other_path: { type: 'string', description: 'The file of the other side of the disagreement.' },
          other_line: { type: 'integer', description: 'The line of the other side, as its fact gives it.' },
        },
        required: [...Object.keys(FINDING_PROPERTIES), 'other_path', 'other_line'],
      },
    },
  },
  required: ['findings'],
} as const;

export const VERDICTS_SCHEMA = {
  type: 'object',
  properties: {
    verdicts: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'integer', description: 'The candidate’s id.' },
          keep: { type: 'boolean' },
          reason: { type: 'string', description: 'Why it is kept or rejected, citing the code — one or two sentences.' },
          ...FINDING_PROPERTIES,
        },
        required: ['id', 'keep', 'reason', ...Object.keys(FINDING_PROPERTIES)],
      },
    },
  },
  required: ['verdicts'],
} as const;

const CHECKLIST = `Checklist — ordered by what reviewers find most on these repositories. Walk every file against all of it.
1. Stale prose: every changed comment, docstring, README or doc line, log or error message, and every claim of the pull request description — does the code now do exactly that? Check every verb of a touched doc comment against the code.
2. Swallowed errors: every catch / except / .catch() / "|| true" — does it rethrow or report, or does it return normally and break the caller's retry, close or rollback contract? A catch that turns a TypeError into "empty data" hides a bug.
3. User-facing text and locales: untranslated or wrong-language strings, a hard-coded string where i18n is claimed, locale-specific regexes or word lists.
4. CI and configuration: a changed workflow, deployment config, path filter or exemption list — is the new file exercised by the job it should trigger? Does a job bypass the gate? Is a token scoped to the step that needs it?
5. Tests that cannot fail: for each new assertion, what real input turns it red? A fixture that closes the very window the test claims to judge, a vacuous every()/some() on an empty array, an assertion that holds whatever the code does.
6. Migrations and SQL: explicit casts, NOT NULL on existing rows, a reversible down(), backfills that rerun on each deploy, a migration outside the directory the config scans.
7. Concurrency on a second path: for any shared or claimed state (a row's status, an in-flight set, a lock, a ref, a transaction), every acquire and release site — release on the error path, deletion between claim and use, a second caller.
8. Contract drift: a changed signature, return type, payload or interface — does every call site and declared type still match?
9. Edge cases of each new condition: null, undefined, empty, zero, false and '' (x || fallback when x may be 0), sign, off-by-one, time zones and month rollover, state not reset on an early return, filters that silently drop rows.
10. Security: secrets or tokens reaching logs, URLs or files; trusted proxy headers; cache keys without user scoping; injection.
11. Accessibility of new UI: accessible names, alt text, keyboard focus, aria-pressed on toggles.
12. Lifecycle: effect dependency lists, cleanup on unmount, a subscription or timer never released, the error path.
13. Performance: unbounded arrays or caches, N+1 queries in a loop, work repeated per call that could be done once.
14. Business logic: trace each new branch by hand with one concrete input against what the pull request says it does — the largest single source of real defects.`;

const RULES = `Rules:
- Report real defects only: what would break, mislead, or fail in production, in CI or for the next reader. No style, formatting, naming or import-order remarks, no praise, no summary, no "consider adding logging", no speculation without a failure you can describe.
- Every finding names a concrete failure: this input or this state → this wrong result.
- Read the whole file content given before reporting: never flag what the code already handles elsewhere.
- Anchor each finding on a line of the diff: the number printed left of a "+" or context line of that file. Prefer the added line that causes the defect.
- severity: high = wrong behaviour, data loss, a security hole, a broken build or deployment; medium = a real bug on an edge case, a test that cannot fail, prose the code contradicts; low = minor but real.
- At most 15 findings, the most serious first. An empty list is a valid answer: do not invent findings to have some.
- Write title, explanation and fix in the language of the pull request's title and description.`;

export interface PullRequestText {
  repository: string;
  title: string;
  description: string;
  /** Repository instructions for reviewers and agents (copilot-instructions, AGENTS.md, CLAUDE.md), possibly cut. */
  guidance: string;
  /** Files the pull request changes that no call shows — removed, machine-written, binary, or a diff GitHub does not show — each with its status. */
  unshown: string[];
}

function header(pr: PullRequestText): string {
  return [
    `Repository: ${pr.repository}`,
    `Pull request title: ${pr.title}`,
    `Pull request description:\n${pr.description.trim() || '(none)'}`,
    // Without it a model reads a source change whose build output it never sees, and reports that build as not updated.
    pr.unshown.length > 0
      ? `Also changed by the pull request, not shown here (removed, machine-written — lock files, build output —, binary, or a diff too large for GitHub to show; the pull request does change them, and a removal can be a finding of its own): ${pr.unshown.join(', ')}`
      : '',
    pr.guidance ? `Repository guidelines (the project's own rules — a change that breaks one is a finding):\n${pr.guidance}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

export const FINDER_SYSTEM = `You are a senior software engineer doing the review of this pull request before it is merged, in place of GitHub Copilot code review. Your findings become review threads the author must answer, so each must be worth a thread. Think hard: trace the code, follow each changed value to where it is used, and check the claims against the code.

${CHECKLIST}

${RULES}`;

export interface ChunkText {
  /** Which part of the pull request this call holds, e.g. "part 2 of 3". */
  part: string;
  /** Every changed file of the pull request, so a call knows what lies outside its part. */
  allFiles: string[];
  files: { path: string; diff: string; content: string | null; part?: string }[];
}

const FACTS_ASK = `Facts: besides the findings, list in "facts" at most ${FACTS_PER_PART} things the files of THIS part define, assume or promise that a file of ANOTHER part of the pull request must agree with — the likeliest to disagree first, each with the exact name or value used here:
- a name, key, column, table, setting, environment variable, route, payload field or message key, and how this part spells, types or fills it;
- a rule, value or list this part keeps that another file keeps a copy of (code and its test table, code and its documentation, one rule in two services or two languages);
- what this part relies on another file to provide, call, write, validate, clean up or delete;
- a promise its prose makes (documentation, comment, changelog, public text) about code that lives elsewhere.
Only facts another part could contradict: none about code private to this part. An empty list is a valid answer.`;

export function finderPrompt(pr: PullRequestText, chunk: ChunkText, facts = false): string {
  const files = chunk.files.map((f) =>
    [
      `===== FILE ${f.path}${f.part ? ` (diff part ${f.part})` : ''} =====`,
      `--- diff (new-file line numbers on the left; "+" added, "-" removed, blank context) ---`,
      f.diff,
      f.content === null ? '--- full content: not included (too large) ---' : `--- full content at the head ---\n${f.content}`,
    ].join('\n'),
  );
  return [
    header(pr),
    `Files changed by the pull request (${chunk.allFiles.length}): ${chunk.allFiles.join(', ')}`,
    `This call holds ${chunk.part}. Review these files:`,
    ...files,
    ...(facts ? [FACTS_ASK] : []),
  ].join('\n\n');
}

export const CROSS_SYSTEM = `You are a senior software engineer reviewing a whole pull request for the defects that only show across files. Other reviewers read each file in depth; you look at the change as a whole. Think hard.

Look for:
- every claim of the title and description ("removed", "replaced", "all … now", "no more …", "fixes …") that the diff does not carry out, or contradicts;
- a change applied on one path but not on its twin (a second caller, a second implementation, the other platform, the other locale);
- a signature, payload, setting or name changed in one file while another changed file still uses the old one;
- documentation, comments or configuration in one file that another file's change makes false;
- new behaviour with no test, or a test changed so that it no longer judges what it claims;
- behaviour the diff changes that the description does not mention.

${RULES}`;

export function crossPrompt(pr: PullRequestText, diffs: { path: string; diff: string }[], cut: boolean): string {
  return [
    header(pr),
    `The whole diff (${diffs.length} files${cut ? ', each cut to fit one call' : ''}; new-file line numbers on the left):`,
    ...diffs.map((d) => `===== FILE ${d.path} =====\n${d.diff}`),
  ].join('\n\n');
}

export const COMPARE_SYSTEM = `You are a senior software engineer reviewing a large pull request for the defects that only show between its parts. Other reviewers read each part in depth, with the full content of its files when it fit in their call (else its diff alone), and noted the facts of their part that another part must agree with: what it defines, assumes or promises, with the exact name or value. You see their notes, sorted by what they are about, and compare them across parts. Think hard.

Look for:
- one name, key, column, setting, route, payload field or message key spelled, typed or filled one way in one part and another way in another;
- one rule, value or list kept in two places (two copies, two services, two languages, code and its test table, code and its documentation) that differ;
- a promise of a document or a comment in one part that another part's code does not keep;
- something one part relies on (exists, is called, is written, is validated, is cleaned up) that a note of another part says it does not provide, or removes — a part noting nothing about it proves nothing: each notes a dozen facts at most;
- a change one part makes that a related part does not follow.

Compare facts of DIFFERENT parts only: a defect inside one part is its own reviewer's. A note is a summary, not the code: report a disagreement only when the notes show it plainly, and say which two facts disagree. Anchor each finding on one side (the path and line of its fact) and give the other side in other_path and other_line.

${RULES}`;

export function comparePrompt(pr: PullRequestText, notes: string[], sheet: string): string {
  return [
    header(pr),
    `The parts' notes (${notes.length}${sheet ? `, ${sheet}` : ''}), sorted by what they are about — "[part N] what it is about · path:line — the fact":`,
    notes.join('\n'),
  ].join('\n\n');
}

export const VERIFIER_SYSTEM = `You verify candidate review findings that other reviewers proposed on a pull request. Only what you keep is posted, as review threads the author must answer: a false positive wastes their time, a missed real defect ships. Think hard and check each candidate against the code itself.

For each candidate:
- keep it only if the defect is real, caused or touched by this pull request, and worth a thread: trace the code to confirm the failure it describes;
- reject it when the code already handles the case (say where), when it is speculative, a matter of style or taste, outside the change, or a duplicate of another candidate (keep the clearest one, reject the others as "duplicate of #id");
- a candidate with "other" says two places disagree: the code of both is given; keep it only if they really do, in a way that breaks something;
- when you keep it, return the final comment: correct the path and the line to the exact diff line the defect sits on (a number printed left of a "+" or context line), set the severity honestly, and rewrite title, explanation and fix so they are precise, short and checkable — in the language of the pull request's title and description.

Return one verdict for every candidate id.`;

export interface CandidateText {
  id: number;
  path: string;
  line: number;
  severity: Severity;
  category: string;
  title: string;
  explanation: string;
  fix: string;
  /** The other side of a disagreement between two places, `path:line`. */
  other?: string;
}

export function verifierPrompt(pr: PullRequestText, chunk: ChunkText, candidates: CandidateText[]): string {
  return [
    finderPrompt(pr, chunk),
    `===== CANDIDATE FINDINGS (${candidates.length}) =====`,
    JSON.stringify(candidates, null, 1),
  ].join('\n\n');
}
