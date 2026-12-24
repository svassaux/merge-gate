// The Lovable review of a real pull request, run by hand — to measure it, or to compare it with the
// review Copilot left there. Posts nothing unless --post: the review it would post, and the comments that
// carry what its body cannot hold, are printed instead.
//   GH_TOKEN=… LOVABLE_RELAY_URL=… LOVABLE_RELAY_TOKEN=… node scripts/lovable-review.ts owner/repo 76 [--unread] [--post] [--findings=FILE]
// --findings=FILE: every finding the review kept and every one it left unjudged, as JSON, written even when
// the review cannot fit them all in what it posts, and even when the head moves before it is posted; with
// --unread and nothing left to read, an empty list of each.
// --unread: read only the files the latest review of the app (lovable-reviewer, or this script run with the
// same token) on this head left unread, and every file after the cut of a list cut short (what asking the app
// again does), instead of the whole pull request. Once a version of the pull request was reviewed, by Copilot or by
// the app, both read only the files changed since, as any later review does. Run by a person, so the review is an asked one: Copilot's
// review of the pull request does not stop it, and with --post it does not count as the pull request's.
import { writeFileSync } from 'node:fs';
import { GitHub, type Response } from '../src/github.ts';
import { LovableRelay } from '../src/relay.ts';
import { reviewWithLovable } from '../src/review.ts';
import { scoped, unreadOnHead } from '../src/reviewer.ts';

const [slug = '', number = '', ...flags] = process.argv.slice(2);
const post = flags.includes('--post');
const unread = flags.includes('--unread');
const findingsFile = flags.find((f) => f.startsWith('--findings='))?.slice('--findings='.length) ?? '';
const [owner = '', repo = ''] = slug.split('/');
const env = (name: string) => process.env[name] ?? '';
if (!owner || !repo || !(Number(number) > 0) || !env('GH_TOKEN') || !env('LOVABLE_RELAY_URL') || !env('LOVABLE_RELAY_TOKEN')) {
  console.error('usage: GH_TOKEN=… LOVABLE_RELAY_URL=… LOVABLE_RELAY_TOKEN=… node scripts/lovable-review.ts owner/repo <pr> [--unread] [--post] [--findings=FILE]');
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
    if (!post && method === 'POST' && /\/issues\/\d+\/comments$/.test(path)) {
      console.log(`\n===== COMMENT (not posted) =====\n${(body as { body: string }).body}\n`);
      return { status: 201, data: null as T };
    }
    return super.rest<T>(method, path, body);
  }
}

const gh = new DryRun(env('GH_TOKEN'), owner, repo);
const pr = await gh.rest<{ head: { sha: string } }>('GET', gh.repoPath(`/pulls/${number}`));
const relay = new LovableRelay(env('LOVABLE_RELAY_URL'), env('LOVABLE_RELAY_TOKEN'), `merge-gate:${repo}:manual`);
const head = pr.data.head.sha;
let scope: { only: string[]; after?: string } | undefined;
if (unread) {
  const list = await unreadOnHead(gh, Number(number), head, 'lovable-reviewer[bot]');
  console.log(`${list.paths.length} fichier(s) non relu(s) par la dernière relecture de l’app sur ${head.slice(0, 8)}${list.cut ? ', liste coupée : tous ceux qui la suivent aussi' : ''}`);
  if (list.paths.length === 0) {
    // What a file left from an earlier run held is not this run's.
    if (findingsFile) writeFileSync(findingsFile, `${JSON.stringify({ kept: [], unjudged: [] }, null, 1)}\n`);
    process.exit(0);
  }
  scope = scoped(list);
}
const outcome = await reviewWithLovable(gh, relay, { number: Number(number), head, why: 'essai à la main', askedBy: 'le script', ...scope }, {
  log: (line) => console.log(line),
  report: findingsFile ? (found) => writeFileSync(findingsFile, `${JSON.stringify(found, null, 1)}\n`) : undefined,
});
console.log(`\n${JSON.stringify(outcome)}`);
