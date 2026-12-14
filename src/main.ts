import { readFileSync } from 'node:fs';
import { gatePullRequest } from './gate.ts';
import { GitHub } from './github.ts';
import { REVIEW_EFFORTS, type Config, type ReviewEffort } from './model.ts';
import { LovableRelay } from './relay.ts';
import { targets, type Event } from './targets.ts';
import { LOVABLE_RUN_MIN } from './verdict.ts';

const input = (name: string) => (process.env[`INPUT_${name.toUpperCase()}`] ?? '').trim();
const list = (value: string) => value.split(/[\s,]+/).filter(Boolean);
const isEffort = (value: string): value is ReviewEffort => (REVIEW_EFFORTS as readonly string[]).includes(value);
/**
 * A review the gate's own job runs starts no call past this, counted from the start of this step (the steps
 * before it take seconds): the job is killed at LOVABLE_RUN_MIN (its timeout), and the last calls (135 s each
 * at most, and 25 s of waits after a 429) and the post must fit before. Its last five minutes are the
 * verification's (ACTIONS_RESERVE): the search gets the rest, what the pull requests decided before it left.
 * What a review leaves unread is listed; where the reviewer app is installed and the job posts as one of its
 * trusted relay authors (TRUSTED_RELAY_AUTHORS), the app continues it, never this job.
 */
const ACTIONS_CEILING = (LOVABLE_RUN_MIN - 5) * 60_000;
const ACTIONS_RESERVE = 5 * 60_000;
/**
 * A review left less search than this waits for a later run, where it has all of it: the pull request stays
 * held, awaited. One that searched seconds would read nothing, fail, and open the pull request unreviewed.
 */
const ACTIONS_MIN_SEARCH = (ACTIONS_CEILING - ACTIONS_RESERVE) / 2;
/** When this step started: what the pull requests decided before the relay's took is counted. */
const STARTED = Date.now();

async function main(): Promise<void> {
  const token = input('token');
  if (!token) {
    console.log('::warning title=merge-gate::Aucun jeton (secret GATE_TOKEN absent, ou run Dependabot) : rien n’est fait.');
    return;
  }
  const firstReview = input('first-review') || 'gate';
  if (firstReview !== 'gate' && firstReview !== 'ruleset') throw new Error(`first-review: « ${firstReview} » — gate ou ruleset`);
  const effort = input('copilot-effort').toLowerCase() || 'lite';
  if (!isEffort(effort)) throw new Error(`copilot-effort: « ${effort} » — ${REVIEW_EFFORTS.join(', ')}`);
  const copilotEffort = effort;
  // Both or neither: a repository whose code must not leave it (customers' data) hands over neither secret.
  const relayUrl = input('lovable-relay-url');
  const relayToken = input('lovable-relay-token');
  if (!relayUrl !== !relayToken) console.log('::warning title=merge-gate::Un seul des deux secrets du relais Lovable (LOVABLE_RELAY_URL, LOVABLE_RELAY_TOKEN) : pas de relecture Lovable.');
  const [owner = '', repo = ''] = (process.env['GITHUB_REPOSITORY'] ?? '').split('/');
  const relay = relayUrl && relayToken ? new LovableRelay(relayUrl, relayToken, `merge-gate:${repo}`) : undefined;
  const reviewerApp = input('reviewer-app');
  const cfg: Config = {
    firstReview,
    copilotEffort,
    requiredChecks: list(input('required-checks')),
    ignoreChecks: list(input('ignore-checks')),
    ownWorkflow: process.env['GITHUB_WORKFLOW'] ?? '',
    reviewerApp,
    lovable: relay !== undefined || reviewerApp !== '',
  };
  const gh = new GitHub(token, owner, repo, process.env['GITHUB_API_URL']);
  const runUrl = `${process.env['GITHUB_SERVER_URL'] ?? 'https://github.com'}/${owner}/${repo}/actions/runs/${process.env['GITHUB_RUN_ID'] ?? ''}`;
  const event = JSON.parse(readFileSync(process.env['GITHUB_EVENT_PATH'] ?? '', 'utf8')) as Event;

  const numbers = await targets(gh, process.env['GITHUB_EVENT_NAME'] ?? '', event);
  if (numbers.length === 0) console.log('Aucune pull request à examiner.');
  let failed = false;
  // A sweep may hold several pull requests the relay should review: one a run, the next run takes the next.
  const relayTurn = { taken: false };
  for (const n of numbers) {
    // The pull requests decided before this one took their share of the job's time: a review gets what is left,
    // and too little of it leaves the review to the next run. Only for a job that reviews itself: one that hands
    // over to the app, or has no relay, never reviews here and says so in its own words.
    const ceiling = ACTIONS_CEILING - (Date.now() - STARTED);
    if (relay && reviewerApp === '' && ceiling - ACTIONS_RESERVE < ACTIONS_MIN_SEARCH) relayTurn.taken = true;
    try {
      console.log(await gatePullRequest(gh, n, cfg, runUrl, { relay, relayTurn, review: { log: (line) => console.log(line), limits: { ceiling, reserve: ACTIONS_RESERVE } } }));
    } catch (err) {
      failed = true;
      console.log(`::error title=merge-gate #${n}::${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (failed) process.exitCode = 1;
}

await main().catch((err: unknown) => {
  console.log(`::error title=merge-gate::${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
