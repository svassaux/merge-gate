import { codexRefusal, codexState } from './codex.ts';
import { HttpError, sleep, type Api } from './github.ts';
import { CODEX_LOGIN, LABEL } from './model.ts';

/** `answered`: Codex answered, so the gate decides whatever the threads say; else only once all are resolved. */
export type Wake = { owner: string; repo: string; number: number; branch: string; answered: boolean };

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * The pull request to wake the gate on: open, and held by the gate. Codex's answer also counts on one the gate
 * already opened without it; a draft without the label stays its author's (`wakeGate` checks it live). `pr` is a pull request, or a comment's issue.
 */
function held(data: Record<string, unknown>, pr: Record<string, unknown> | null, answered: boolean): Wake | null {
  if (pr?.['state'] !== 'open') return null;
  const labels = pr['labels'];
  if (!Array.isArray(labels)) return null;
  if (!labels.some((label: unknown) => object(label)?.['name'] === LABEL) && !(answered && pr['draft'] !== true)) return null;
  const repository = object(data['repository']);
  const owner = object(repository?.['owner'])?.['login'];
  const repo = repository?.['name'];
  const branch = repository?.['default_branch'];
  const number = pr['number'];
  if (!text(owner) || !text(repo) || !text(branch) || typeof number !== 'number' || !Number.isInteger(number) || number <= 0) return null;
  return { owner, repo, number, branch, answered };
}

/**
 * Whether Codex just ended its review of a pull request handed to the gate, or refused it. Its summary comment, edited to
 * its end state seconds after the review or the "nothing found" comment it posts, stands for both: waking on
 * each would run the gate twice. GitHub starts no workflow run the gate can execute on any of them.
 */
function codexWake(data: Record<string, unknown>): Wake | null {
  if (data['action'] !== 'created' && data['action'] !== 'edited') return null;
  const comment = object(data['comment']);
  const user = object(comment?.['user']);
  if (user?.['type'] !== 'Bot' || user['login'] !== `${CODEX_LOGIN}[bot]`) return null;
  const issue = object(data['issue']);
  const body = comment?.['body'];
  if (!object(issue?.['pull_request']) || typeof body !== 'string') return null;
  const state = codexState(body);
  const ended = state ? state.status !== 'running' : codexRefusal(body) !== null;
  return ended ? held(data, issue, true) : null;
}

/** The pull request an event calls the gate back to: a thread resolved, or Codex's answer. */
export function wakeOn(event: string, payload: unknown): Wake | null {
  const data = object(payload);
  if (!data) return null;
  if (event === 'issue_comment') return codexWake(data);
  if (event !== 'pull_request_review_thread' || data['action'] !== 'resolved') return null;
  return held(data, object(data['pull_request']), false);
}

const THREADS_QUERY = `query($owner:String!,$name:String!,$number:Int!,$after:String){
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      state isDraft
      labels(first:100){nodes{name}}
      reviewThreads(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{isResolved}}
    }
  }
}`;

interface Threads {
  nodes: ({ isResolved: boolean } | null)[];
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
}

type ThreadsResponse = {
  repository: {
    pullRequest: {
      state: string;
      isDraft: boolean;
      labels: { nodes: ({ name: string } | null)[] };
      reviewThreads: Threads;
    };
  };
};

/** Actions has no event for either: recheck the held, open PR, and all threads unless Codex answered; gate concurrency absorbs duplicates. */
export async function wakeGate(
  gh: Api, wake: Wake, log: (message: string) => void, retryDelayMs = 5_000,
): Promise<'dispatched' | 'threads-open' | 'skipped' | 'failed'> {
  try {
    const vars = { owner: wake.owner, name: wake.repo, number: wake.number };
    let after: string | null = null;
    for (;;) {
      let data: ThreadsResponse;
      for (let attempt = 0; ; attempt++) {
        try {
          data = await gh.graphql<ThreadsResponse>(THREADS_QUERY, { ...vars, after });
          break;
        } catch (error) {
          if (attempt === 1 || (error instanceof HttpError && !error.transient)) throw error;
          await sleep(retryDelayMs);
        }
      }
      const pr = data.repository.pullRequest;
      if (pr.state !== 'OPEN') {
        log(`gate wake: skipped: pull request is ${pr.state}`);
        return 'skipped';
      }
      if (!pr.labels.nodes.some((label) => label?.name === LABEL) && !(wake.answered && !pr.isDraft)) {
        log(`gate wake: skipped: pull request no longer carries ${LABEL}`);
        return 'skipped';
      }
      if (wake.answered) break;
      const threads = pr.reviewThreads;
      if (threads.nodes.some((thread) => thread === null)) throw new Error('review threads: null node');
      if (threads.nodes.some((thread) => thread !== null && !thread.isResolved)) {
        log('gate wake: threads-open (unresolved thread present)');
        return 'threads-open';
      }
      const page = threads.pageInfo;
      if (!page.hasNextPage) break;
      // An incomplete read must not be mistaken for no open threads.
      if (!page.endCursor || page.endCursor === after) throw new Error('review threads: missing or repeated cursor');
      after = page.endCursor;
    }
    const path = gh.repoPath('/actions/workflows/merge-gate.yml/dispatches');
    for (let attempt = 0; ; attempt++) {
      let status: number;
      try {
        const response = await gh.rest('POST', path, { ref: wake.branch, inputs: { pr: String(wake.number) } });
        status = response.status;
      } catch (error) {
        if (attempt === 1) throw error;
        await sleep(retryDelayMs);
        continue;
      }
      if (status === 204) {
        log('gate wake: dispatched');
        return 'dispatched';
      }
      if (status < 500 || status >= 600 || attempt === 1) throw new Error(`POST ${path}: ${status}`);
      await sleep(retryDelayMs);
    }
  } catch (error) {
    log(`gate wake: failed: ${error instanceof Error ? error.message : String(error)}`);
    return 'failed';
  }
}
