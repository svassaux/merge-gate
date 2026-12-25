import type { CodexRequest } from './model.ts';

/** Codex opens with this both the review that lists what it found and the comment saying it found nothing. */
export const CODEX_RECEIPT = '<!-- codex-review-receipt:v1 -->';
/** The hash it says it read, cut to its first characters. */
export const CODEX_READ = /^\*\*Reviewed commit:\*\* `([0-9a-f]{7,40})`/m;
/** The state of its review, in the summary comment it writes when it starts and edits when it ends. */
const CODEX_STATE = /^<!-- codex-review-state:v1 (\{.*\}) -->$/m;

interface CodexState {
  commit: string;
  status: string;
}

export function codexState(body: string): CodexState | null {
  const json = CODEX_STATE.exec(body)?.[1];
  if (!json) return null;
  try {
    const review = (JSON.parse(json) as { code_review?: { commit_sha?: unknown; status?: unknown } | null } | null)?.code_review;
    return typeof review?.commit_sha === 'string' && typeof review.status === 'string' ? { commit: review.commit_sha, status: review.status } : null;
  } catch {
    return null;
  }
}

/** Why a comment of Codex's says there will be no review; null when it says nothing of the kind. Its limit on security reviews is another one. */
export function codexRefusal(body: string): CodexRequest['failure'] {
  if (/^(?:You have reached your Codex usage limits|Codex usage limits have been reached) for code reviews/.test(body)) return 'limit';
  if (/^To use Codex here,/.test(body)) return 'refused';
  return /^Codex Review: Something went wrong/.test(body) ? 'error' : null;
}
