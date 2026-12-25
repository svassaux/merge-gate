import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Check, Config, Snapshot } from '../src/model.ts';

export const HEAD = 'a'.repeat(40);
export const OLD = 'b'.repeat(40);
export const NOW = new Date('2026-10-02T12:00:00Z');

/** The ISO time `min` minutes before NOW. */
export const ago = (min: number) => new Date(NOW.getTime() - min * 60_000).toISOString();

export const cfg: Config = { firstReview: 'gate', copilotEffort: 'lite', requiredChecks: ['verify'], ignoreChecks: [], ownWorkflow: 'merge-gate' };

export const check = (name: string, state: Check['state'], over: Partial<Check> = {}): Check => ({
  workflow: 'CI',
  name,
  state,
  at: ago(5),
  ...over,
});

export const GREEN: Check[] = [check('verify', 'success'), check('api', 'success')];

/** A ready pull request, never handed to the gate, CI green, never reviewed. */
export function snap(over: Partial<Snapshot> = {}): Snapshot {
  return {
    id: 'PR_node',
    number: 7,
    open: true,
    draft: false,
    head: HEAD,
    labeled: false,
    labeledAt: null,
    copilotQueued: false,
    copilotRequestedAt: null,
    copilotReviews: [],
    codexReview: null,
    codexRequest: null,
    lovableReview: null,
    localReview: null,
    body: '',
    unresolvedThreads: 0,
    checks: GREEN,
    gateStatus: null,
    note: null,
    ...over,
  };
}

/** The same pull request, held by the gate: draft and labeled. */
export const held = (over: Partial<Snapshot> = {}) => snap({ draft: true, labeled: true, labeledAt: ago(10), ...over });

export const reviewed = (commit: string, comments: number, minAgo = 3) => ({ commit, comments, submittedAt: ago(minAgo) });

export const CODEX = { __typename: 'Bot', login: 'chatgpt-codex-connector' };
/**
 * Codex's answers word for word (the first 650 characters), from public pull requests and this workspace's own,
 * read on 2026-12-25; the commit each names is replaced by the one asked for.
 */
const answers = JSON.parse(readFileSync(new URL('./fixtures/codex-answers.json', import.meta.url), 'utf8')) as Record<
  'limit' | 'adminLimit' | 'securityLimit' | 'noEnvironment' | 'noAccount' | 'error' | 'running' | 'completed' | 'failed' | 'nothing' | 'findings',
  string
>;
const read = (body: string) => (head: string) => {
  const named = body.replace(/(Reviewed commit:\*\* `)[0-9a-f]{10}/, `$1${head.slice(0, 10)}`);
  assert.notEqual(named, body, 'the answer names the commit it read');
  return named;
};
const state = (body: string) => (head: string) => {
  const named = body.replace(/("code_review":\{"commit_sha":")[0-9a-f]{40}/, `$1${head}`);
  assert.notEqual(named, body, 'the summary names the commit it is about');
  return named;
};
export const CODEX_SAYS = {
  ...answers,
  nothing: read(answers.nothing),
  findings: read(answers.findings),
  running: state(answers.running),
  completed: state(answers.completed),
  failed: state(answers.failed),
};
