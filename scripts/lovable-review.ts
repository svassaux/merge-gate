// The Lovable review of a real pull request, run by hand — to measure it, or to compare it with the
// review Copilot left there. Posts nothing unless --post: the review it would post is printed instead.
//   GH_TOKEN=… LOVABLE_RELAY_URL=… LOVABLE_RELAY_TOKEN=… node scripts/lovable-review.ts owner/repo 76 [--unread] [--post]
// --unread: read only the files the latest review of the app on this head left unread (what asking the app
// again does), instead of the whole pull request. Run by a person, so the review is an asked one: Copilot's
// review of the pull request does not stop it, and with --post it does not count as the pull request's.
import { GitHub, type Response } from '../src/github.ts';
import { ASKED_MARK, LOVABLE_MARK, unreadPaths } from '../src/model.ts';
import { LovableRelay } from '../src/relay.ts';
import { reviewWithLovable } from '../src/review.ts';

const [slug = '', number = '', ...flags] = process.argv.slice(2);
const post = flags.includes('--post');
const unread = flags.includes('--unread');
const [owner = '', repo = ''] = slug.split('/');
const env = (name: string) => process.env[name] ?? '';
if (!owner || !repo || !(Number(number) > 0) || !env('GH_TOKEN') || !env('LOVABLE_RELAY_URL') || !env('LOVABLE_RELAY_TOKEN')) {
  console.error('usage: GH_TOKEN=… LOVABLE_RELAY_URL=… LOVABLE_RELAY_TOKEN=… node scripts/lovable-review.ts owner/repo <pr> [--unread] [--post]');
  process.exit(2);
}

/** The real client, except that a dry run prints the review instead of posting it. */
class DryRun extends GitHub {
  override async rest<T = unknown>(method: string, path: string, body?: unknown): Promise<Response<T>> {
    if (!post && method === 'POST' && path.endsWith('/reviews')) {
      const review = body as { body: string; comments: { path: string; line: number; body: string }[] };
      console.log(`\n===== REVIEW (not posted) =====\n${review.body}\n`);
      for (const c of review.comments) console.log(`----- ${c.path}:${c.line}\n${c.body}\n`);
      return { status: 200, data: null as T };
    }
    return super.rest<T>(method, path, body);
  }
}

const gh = new DryRun(env('GH_TOKEN'), owner, repo);
const pr = await gh.rest<{ head: { sha: string } }>('GET', gh.repoPath(`/pulls/${number}`));
const relay = new LovableRelay(env('LOVABLE_RELAY_URL'), env('LOVABLE_RELAY_TOKEN'), `merge-gate:${repo}:manual`);
const head = pr.data.head.sha;
let only: string[] | undefined;
if (unread) {
  const reviews = await gh.rest<{ body?: string | null; commit_id?: string | null }[]>('GET', gh.repoPath(`/pulls/${number}/reviews?per_page=100`));
  const ofTheApp = (reviews.data ?? []).filter((r) => r.commit_id === head && [LOVABLE_MARK, ASKED_MARK].some((mark) => (r.body ?? '').startsWith(mark)));
  only = unreadPaths(ofTheApp.at(-1)?.body ?? '');
  console.log(`${only.length} fichier(s) non relu(s) par la dernière relecture de l’app sur ${head.slice(0, 8)}`);
  if (only.length === 0) process.exit(0);
}
const outcome = await reviewWithLovable(gh, relay, { number: Number(number), head, why: 'essai à la main', askedBy: 'le script', ...(only ? { only } : {}) }, { log: (line) => console.log(line) });
console.log(`\n${JSON.stringify(outcome)}`);
