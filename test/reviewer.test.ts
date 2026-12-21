import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { describe, it } from 'node:test';
import { appJwt, normalizePem } from '../src/app-auth.ts';
import { HttpError, type Api, type Response } from '../src/github.ts';
import { ASKED_MARK, COPILOT_LOGIN, LABEL, LIST_CUT, LOVABLE_MARK, UNREAD_HEADING, type Quota } from '../src/model.ts';
import {
  ASK_LABEL,
  askedBy,
  CONTINUE_AFTER_MS,
  followUp,
  handedHead,
  handedOver,
  inSlot,
  Installation,
  MAX_REVIEWS_ON_HEAD,
  mentionsApp,
  RELAY_LABEL,
  shouldReview,
  Slots,
  TOKEN_USE_MS,
  unreadOnHead,
  waitingAsk,
  type Asked,
  type PrFacts,
  type Request,
  type Rules,
  type WebhookPayload,
  queueHandOver,
  rulesLabels,
} from '../src/reviewer.ts';

const NOW = new Date('2026-12-01T12:00:00.000Z');
const rules: Rules = { appLogin: 'merge-gate-reviewer[bot]', trustedRelayAuthors: ['svassaux'], neverRequestedMin: 60, requestedSilenceMin: 20 };
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);
const exhausted: Quota = { exhausted: true, overage: false, remaining: 0, overageRemaining: null, resetAt: null };
const overage: Quota = { exhausted: false, overage: true, remaining: -1, overageRemaining: 100, resetAt: null };

const HEAD = 'a'.repeat(40);

function facts(overrides: Partial<PrFacts> = {}): PrFacts {
  return { head: HEAD, draft: false, labels: [], reviews: [], failedOnHead: false, finalizedAt: ago(60), copilotRequestedAt: null, ...overrides };
}

function run(overrides: Partial<PrFacts> = {}, quota: Quota | null = null) {
  return shouldReview(facts(overrides), NOW, rules, quota);
}

 describe('fallback reviewer', () => {
  it('reviews each later version the gate hands over, never one it did not, never a head twice', () => {
    const older = { login: rules.appLogin, body: `${LOVABLE_MARK} head=older -->`, commit: 'b'.repeat(40) };
    assert.deepEqual(run({ reviews: [older], labels: [RELAY_LABEL] }, exhausted), {
      review: true,
      why: 'the merge gate handed this version over (Copilot could not review it)',
    });
    // Unhanded, an earlier version's review ends the app's own fallbacks: the gate knows whether Copilot was asked.
    assert.deepEqual(run({ reviews: [older] }, exhausted), {
      review: false,
      reason: 'an earlier version was reviewed: a later one is reviewed when the merge gate hands it over',
    });
    assert.deepEqual(run({ reviews: [{ ...older, commit: HEAD }], labels: [RELAY_LABEL] }, exhausted), {
      review: false,
      reason: 'already reviewed by the app on this head',
    });
  });

  it('counts a marked review by a trusted relay author', () => {
    assert.deepEqual(run({ reviews: [{ login: 'svassaux', body: `${LOVABLE_MARK} head=older -->`, commit: HEAD }], labels: [RELAY_LABEL] }, exhausted), {
      review: false,
      reason: 'already reviewed by the app on this head',
    });
    assert.equal(run({ reviews: [{ login: 'svassaux', body: 'Review interrupted' }] }).review, true);
  });

  it('counts the mark only while the relay author is trusted', () => {
    const pr = facts({ reviews: [{ login: 'another-relay', body: LOVABLE_MARK, commit: HEAD }], labels: [RELAY_LABEL] });
    assert.deepEqual(shouldReview(pr, NOW, { ...rules, trustedRelayAuthors: ['another-relay'] }, exhausted), {
      review: false,
      reason: 'already reviewed by the app on this head',
    });
    assert.deepEqual(shouldReview(pr, NOW, rules, exhausted), {
      review: true,
      why: 'the merge gate handed this version over (Copilot could not review it)',
    });
  });

  it('never counts a review GitHub places on no commit as one of this head', () => {
    // A null commit is one force-pushed away: the head's own commit always exists.
    const gone = { body: 'R', commit: null };
    const earlier = { body: 'R', commit: 'b'.repeat(40) };
    const handedOver = { review: true, why: 'the merge gate handed this version over (Copilot could not review it)' };
    assert.deepEqual(run({ reviews: [{ login: COPILOT_LOGIN, ...gone }, { login: COPILOT_LOGIN, ...earlier }], labels: [RELAY_LABEL] }, exhausted), handedOver);
    assert.deepEqual(run({ reviews: [{ login: rules.appLogin, ...gone, body: `${LOVABLE_MARK} -->` }], labels: [RELAY_LABEL] }, exhausted), handedOver);
  });

  it('keeps every head handed over while a review is in flight, a late earlier one included', () => {
    const later = 'c'.repeat(40);
    const queued = queueHandOver(queueHandOver(undefined, [later]), [HEAD]);
    assert.deepEqual([...queued], [later, HEAD]);
    assert.equal(handedHead(queued, later), later, 'the current head is answered, never overwritten by a late one');
    assert.equal(handedHead(queued, 'd'.repeat(40)), HEAD, 'a head none named answers the latest queued, an earlier head');
    assert.equal(handedHead(undefined, later), undefined);
    assert.deepEqual([...queueHandOver(queued, [later])], [HEAD, later], 'a head handed over again is the most recent');
  });

  it('does not retry a failed head even when handed over with exhausted quota', () => {
    assert.deepEqual(run({ failedOnHead: true, labels: [RELAY_LABEL] }, exhausted), {
      review: false,
      reason: 'the relay already failed on this head',
    });
    assert.equal(run({ failedOnHead: false, labels: [RELAY_LABEL] }, exhausted).review, true);
  });

  it('checks existing reviews before a failure on the head', () => {
    assert.deepEqual(run({ failedOnHead: true, reviews: [{ login: rules.appLogin, body: LOVABLE_MARK, commit: HEAD }] }), {
      review: false,
      reason: 'already reviewed by the app on this head',
    });
    assert.deepEqual(run({ failedOnHead: true, reviews: [{ login: COPILOT_LOGIN, body: 'Reviewed', commit: HEAD }] }), {
      review: false,
      reason: 'Copilot already reviewed this head',
    });
    assert.deepEqual(run({ failedOnHead: true }), {
      review: false,
      reason: 'the relay already failed on this head',
    });
  });

  for (const login of [COPILOT_LOGIN, `${COPILOT_LOGIN}[bot]`, 'Copilot']) {
    it(`does not replace a review of this head by ${login}, and reviews a later head handed over`, () => {
      assert.deepEqual(run({ reviews: [{ login, body: 'Reviewed', commit: HEAD }], labels: [RELAY_LABEL] }, exhausted), {
        review: false,
        reason: 'Copilot already reviewed this head',
      });
      const earlier = { login, body: 'Reviewed', commit: 'b'.repeat(40) };
      assert.equal(run({ reviews: [earlier], labels: [RELAY_LABEL] }, exhausted).review, true);
      // Without the hand-over, Copilot's silence on a later version is the gate's to judge.
      assert.equal(run({ reviews: [earlier], copilotRequestedAt: ago(120) }, exhausted).review, false);
    });
  }

  it('leaves a draft without the merge-gate label alone', () => {
    assert.equal(run({ draft: true, labels: [RELAY_LABEL] }, exhausted).review, false);
  });

  it('reviews a draft handed over with both labels', () => {
    assert.deepEqual(run({ draft: true, labels: [LABEL, RELAY_LABEL], finalizedAt: null }), {
      review: true,
      why: 'the merge gate handed this version over (Copilot could not review it)',
    });
  });

  it('reviews when the included quota is exhausted', () => {
    assert.deepEqual(run({ finalizedAt: ago(1) }, exhausted), { review: true, why: "Copilot's included reviews are spent" });
  });

  it('waits for Copilot inside its silence allowance even when the included quota is spent', () => {
    assert.equal(run({ copilotRequestedAt: ago(5), finalizedAt: ago(10) }, exhausted).review, false);
    assert.equal(run({ copilotRequestedAt: ago(5), finalizedAt: ago(10) }, overage).review, false);
  });

  it('reviews a spent quota once Copilot stayed silent past its allowance', () => {
    assert.deepEqual(run({ copilotRequestedAt: ago(20), finalizedAt: ago(30) }, exhausted), { review: true, why: 'Copilot stayed silent 20 min after being asked' });
  });

  it('reviews instead of paid overage', () => {
    assert.deepEqual(run({ finalizedAt: ago(1) }, overage), {
      review: true,
      why: "Copilot's included reviews are spent; only the paid overage is left",
    });
  });

  it('waits at 19 minutes after a request, even if finalized long ago', () => {
    assert.equal(run({ copilotRequestedAt: ago(19), finalizedAt: ago(120) }).review, false);
  });

  it('reviews at exactly 20 minutes of silence', () => {
    assert.deepEqual(run({ copilotRequestedAt: ago(20) }), { review: true, why: 'Copilot stayed silent 20 min after being asked' });
  });

  it('waits at 59 minutes after finalization without a request', () => {
    assert.equal(run({ finalizedAt: ago(59) }).review, false);
  });

  it('reviews at exactly 60 minutes without a request', () => {
    assert.deepEqual(run(), {
      review: true,
      why: 'nobody asked Copilot 60 min after the pull request was finalized (GitHub Actions is probably not running)',
    });
  });

  it('does not count an interrupted app note without the review mark', () => {
    assert.equal(run({ reviews: [{ login: rules.appLogin, body: 'Review interrupted' }] }).review, true);
  });

  it('does not count another user copying the review mark', () => {
    assert.equal(run({ reviews: [{ login: 'someone-else', body: LOVABLE_MARK }] }).review, true);
  });

  it('waits for a known finalization time or a request', () => {
    assert.equal(run({ finalizedAt: null }).review, false);
  });
});

describe('a review a person asks for', () => {
  const COPILOT_REVIEW = { login: `${COPILOT_LOGIN}[bot]`, body: 'Copilot reviewed.', commit: HEAD };
  const mention: Request = { by: 'svassaux', via: 'mention' };
  const label: Request = { by: 'svassaux', via: 'label' };
  const ask = (overrides: Partial<PrFacts>, request: Request) => shouldReview(facts(overrides), NOW, rules, null, request);
  const asked = { review: true, why: 'asked on the pull request by svassaux', askedBy: 'svassaux' };
  const done = { review: false, reason: 'already reviewed by the app on this head' };
  const by = (mark: string, commit: string | null, login = rules.appLogin) => ({ login, body: `${mark} head=${commit} -->`, commit });

  it('reviews over Copilot\'s review, a work draft and a head the relay failed on, and says who asked', () => {
    for (const request of [mention, label]) {
      assert.deepEqual(ask({ reviews: [COPILOT_REVIEW] }, request), asked);
      assert.deepEqual(ask({ draft: true }, request), asked);
      assert.deepEqual(ask({ failedOnHead: true }, request), asked);
      // The gate's hand-over label on the pull request changes nothing: a request is a person's.
      assert.deepEqual(ask({ labels: [RELAY_LABEL, LABEL] }, request), asked);
    }
  });

  it('reviews a new head after reviewing an older one, never the same head twice, asked or standing in', () => {
    for (const mark of [ASKED_MARK, LOVABLE_MARK]) {
      assert.deepEqual(ask({ reviews: [by(mark, 'b'.repeat(40))] }, mention), asked);
      assert.deepEqual(ask({ reviews: [by(mark, HEAD)] }, mention), done);
      assert.deepEqual(ask({ reviews: [by(mark, HEAD)] }, label), done);
      // A trusted relay author's marked review of this head counts too.
      assert.deepEqual(ask({ reviews: [by(mark, HEAD, 'svassaux')] }, mention), done);
    }
    // A review GitHub gives no commit for is not this head's.
    assert.deepEqual(ask({ reviews: [by(ASKED_MARK, null)] }, mention), asked);
  });

  it('counts only the app\'s own marked reviews as done on this head', () => {
    assert.deepEqual(ask({ reviews: [by(ASKED_MARK, HEAD, 'someone')] }, mention), asked);
    assert.deepEqual(ask({ reviews: [{ login: rules.appLogin, body: '### Relecture Lovable interrompue', commit: HEAD }] }, mention), asked);
  });

  it('never lets an asked review stand for the pull request\'s one review', () => {
    // Unasked, the app still stands in for Copilot on a pull request an asked review already read.
    assert.equal(run({ reviews: [by(ASKED_MARK, HEAD)], labels: [RELAY_LABEL] }, exhausted).review, true);
    // A stand-in review of an earlier head leaves this one to the gate's hand-over.
    assert.equal(run({ reviews: [by(LOVABLE_MARK, 'b'.repeat(40))], labels: [RELAY_LABEL] }, exhausted).review, true);
    assert.equal(run({ reviews: [by(LOVABLE_MARK, 'b'.repeat(40))] }, exhausted).review, false);
  });

  describe('asked again on a head whose review left files unread', () => {
    const PATHS = ['app/(app)/dashboard/[id]/page.tsx', 'src/with space.ts', 'src/ünï.ts'];
    /** A review of this head the way the app writes it: its mark, a summary, then the list of files nobody read. */
    const withUnread = (mark: string, unread: string[], login = rules.appLogin) => ({
      login,
      commit: HEAD,
      body: `${mark} head=${HEAD} -->\n### Relecture Lovable\n\nSix fils.\n\n${UNREAD_HEADING} (temps ou relais épuisé avant leur lecture)\n${unread.map((p) => `- \`${p}\``).join('\n')}\n\n#### Comment cette relecture a été faite\n- \`not-a-path\``,
    });
    const again = (n: number | string, only: string[]) => ({
      review: true,
      why: `asked again on the pull request by svassaux: ${n} file(s) were left unread`,
      askedBy: 'svassaux',
      only,
    });

    it('asks for those files only, whoever asks and whichever mark the review wore', () => {
      for (const request of [mention, label]) {
        for (const mark of [ASKED_MARK, LOVABLE_MARK]) {
          assert.deepEqual(ask({ reviews: [withUnread(mark, PATHS)] }, request), again(3, PATHS));
        }
      }
      // The trusted relay author's marked review stands for the app's, as it does everywhere else.
      assert.deepEqual(ask({ reviews: [withUnread(LOVABLE_MARK, PATHS, 'svassaux')] }, mention), again(3, PATHS));
    });

    it('goes by the latest review of this head: a continuation that read them all closes it', () => {
      const first = withUnread(LOVABLE_MARK, PATHS);
      const second = withUnread(ASKED_MARK, PATHS.slice(1));
      const last = { ...by(ASKED_MARK, HEAD) };
      // GitHub lists the reviews oldest first.
      assert.deepEqual(ask({ reviews: [first, second] }, mention), again(2, PATHS.slice(1)));
      assert.deepEqual(ask({ reviews: [first, second, last] }, mention), done);
      assert.deepEqual(ask({ reviews: [by(LOVABLE_MARK, HEAD), first] }, mention), again(3, PATHS));
    });

    it('ignores a list written by anyone else, on another head, or in a review the app did not mark', () => {
      assert.deepEqual(ask({ reviews: [withUnread(ASKED_MARK, PATHS, 'someone')] }, mention), asked);
      assert.deepEqual(ask({ reviews: [{ ...withUnread(ASKED_MARK, PATHS), commit: 'b'.repeat(40) }] }, mention), asked);
      assert.deepEqual(ask({ reviews: [{ ...withUnread(ASKED_MARK, PATHS), body: `### Relecture Lovable interrompue\n\n${UNREAD_HEADING}\n- \`src/a.ts\`` }] }, mention), asked);
    });

    describe('unasked: the continuation of a stand-in review', () => {
      const continued = (only: string[]) => ({ review: true, why: `continuation of the app's review: ${only.length} file(s) left unread on this head`, only });
      const reviewed = { review: false, reason: 'already reviewed by the app on this head' };
      const earlier = { review: false, reason: 'an earlier version was reviewed: a later one is reviewed when the merge gate hands it over' };

      it('reads the files the stand-in review of this head left unread, whatever the labels and the quota', () => {
        assert.deepEqual(run({ reviews: [withUnread(LOVABLE_MARK, PATHS)], labels: [RELAY_LABEL] }, exhausted), continued(PATHS));
        assert.deepEqual(run({ reviews: [withUnread(LOVABLE_MARK, PATHS)] }), continued(PATHS));
        assert.deepEqual(run({ reviews: [withUnread(LOVABLE_MARK, PATHS, 'svassaux')] }), continued(PATHS));
        // Goes by the latest one: a continuation that read them all ends it.
        assert.deepEqual(run({ reviews: [withUnread(LOVABLE_MARK, PATHS), withUnread(LOVABLE_MARK, PATHS.slice(2))] }), continued(PATHS.slice(2)));
        assert.deepEqual(run({ reviews: [withUnread(LOVABLE_MARK, PATHS), by(LOVABLE_MARK, HEAD)] }), reviewed);
        // An asked review of the head counts too: what it read is not read again.
        assert.deepEqual(run({ reviews: [withUnread(LOVABLE_MARK, PATHS), by(ASKED_MARK, HEAD)] }), reviewed);
        assert.deepEqual(run({ reviews: [withUnread(LOVABLE_MARK, PATHS), withUnread(ASKED_MARK, PATHS.slice(1))] }), continued(PATHS.slice(1)));
      });

      it('never over Copilot\'s review, on another head, after a continuation failed, nor past the reviews a head may get', () => {
        assert.deepEqual(run({ reviews: [withUnread(LOVABLE_MARK, PATHS), COPILOT_REVIEW] }), reviewed);
        assert.deepEqual(run({ reviews: [{ ...withUnread(LOVABLE_MARK, PATHS), commit: 'b'.repeat(40) }] }), earlier);
        assert.deepEqual(run({ reviews: [withUnread(LOVABLE_MARK, PATHS)], stalledOnHead: true }), reviewed);
        const four = Array.from({ length: MAX_REVIEWS_ON_HEAD }, () => withUnread(LOVABLE_MARK, PATHS));
        assert.deepEqual(run({ reviews: four }), reviewed);
        assert.deepEqual(run({ reviews: four.slice(1) }), continued(PATHS));
        // Neither an asked review's list nor one written by anyone else.
        assert.equal('only' in run({ reviews: [withUnread(ASKED_MARK, PATHS)], labels: [RELAY_LABEL] }, exhausted), false);
        assert.equal('only' in run({ reviews: [withUnread(LOVABLE_MARK, PATHS, 'someone')], labels: [RELAY_LABEL] }, exhausted), false);
      });

      it('never on a pull request its author took back as a work draft, only on one the gate holds as a draft', () => {
        assert.deepEqual(run({ reviews: [withUnread(LOVABLE_MARK, PATHS)], draft: true }), reviewed);
        assert.deepEqual(run({ reviews: [withUnread(LOVABLE_MARK, PATHS)], draft: true, labels: [RELAY_LABEL] }, exhausted), reviewed);
        // The gate keeps a finalized pull request draft (its label on) until the review is in.
        assert.deepEqual(run({ reviews: [withUnread(LOVABLE_MARK, PATHS)], draft: true, labels: [LABEL] }), continued(PATHS));
      });
    });

    it('reads every file after the cut of a list cut for GitHub\'s size limit, asked or not', () => {
      // The review lists its unread files in path order: the ones the cut left out all sort after the last listed.
      const cut = (mark: string) => {
        const r = withUnread(mark, PATHS);
        return { ...r, body: r.body.replace(`- \`${PATHS[2]}\`\n`, `- \`${PATHS[2]}\`\n${LIST_CUT} 40 de plus, coupée(s) : GitHub limite la taille d’une revue.\n`) };
      };
      // Its count is the list's, at least: the files after the cut are not counted.
      assert.deepEqual(run({ reviews: [cut(LOVABLE_MARK)] }), {
        review: true,
        why: `continuation of the app's review: at least 3 file(s) left unread on this head`,
        only: PATHS,
        after: PATHS[2],
      });
      assert.deepEqual(ask({ reviews: [cut(ASKED_MARK)] }, mention), { ...again('at least 3', PATHS), after: PATHS[2] });
      // A list that ends on a blank line, or on the next heading, was not cut.
      assert.equal('after' in run({ reviews: [withUnread(LOVABLE_MARK, PATHS)] }), false);
    });
  });
});

describe('what the service does after a review', () => {
  const asked: Asked = { owner: 'o', repo: 'r', number: 9, request: { by: 'svassaux', via: 'mention' } };
  const reviewed = (read: number, unread: number) => ({ kind: 'reviewed' as const, read, unread });

  it('continues an asked review on the files it left unread, two minutes later, while it reads some, up to the rounds a head may get', () => {
    assert.deepEqual(followUp(reviewed(3, 2), HEAD, asked, false), { again: { asked: { ...asked, queued: true, round: 1, head: HEAD }, after: CONTINUE_AFTER_MS } });
    assert.deepEqual(followUp(reviewed(3, 2), HEAD, { ...asked, round: MAX_REVIEWS_ON_HEAD - 2, head: HEAD }, false).again?.asked.round, MAX_REVIEWS_ON_HEAD - 1);
    assert.deepEqual(followUp(reviewed(3, 2), HEAD, { ...asked, round: MAX_REVIEWS_ON_HEAD - 1, head: HEAD }, false), {});
    // A review that read nothing new, or left nothing unread, is not continued.
    assert.deepEqual(followUp(reviewed(0, 2), HEAD, asked, false), {});
    assert.deepEqual(followUp(reviewed(3, 0), HEAD, asked, false), {});
  });

  it('asks a request anew on the new head when the head moved, never a continuation of it', () => {
    assert.deepEqual(followUp({ kind: 'moved' }, HEAD, asked, false), { again: { asked: { ...asked, queued: false }, after: 0 } });
    assert.deepEqual(followUp({ kind: 'moved' }, HEAD, { ...asked, queued: true }, true), { again: { asked: { ...asked, queued: false }, after: 0 } });
    // A continuation reads what a review of its head left unread: on the new head it would be a whole review
    // nobody asked for, the request it continues already answered on the head it was made for.
    for (const round of [1, MAX_REVIEWS_ON_HEAD - 1]) {
      assert.deepEqual(followUp({ kind: 'moved' }, HEAD, { ...asked, queued: true, round, head: HEAD }, true), {});
    }
  });

  it('tells the asker their review failed, and never posts the gate\'s failure for it', () => {
    assert.deepEqual(followUp({ kind: 'failed', failure: 'credits', threads: 2 }, HEAD, asked, false), { askedFailure: { failure: 'credits', partial: true } });
    assert.deepEqual(followUp({ kind: 'error', transient: false }, HEAD, asked, false), { askedFailure: { failure: 'unavailable', partial: false } });
  });

  it('stops the continuations of a head when an asked continuation fails, and tells its asker', () => {
    // The relay just failed on those very files: the sweep would take them up again unasked, pass after pass.
    const continuing: Asked = { ...asked, queued: true, round: 1, head: HEAD };
    assert.deepEqual(followUp({ kind: 'failed', failure: 'unavailable', threads: 0 }, HEAD, continuing, true), {
      askedFailure: { failure: 'unavailable', partial: false },
      stall: true,
    });
    assert.deepEqual(followUp({ kind: 'error', transient: true }, HEAD, asked, true), { askedFailure: { failure: 'unavailable', partial: false }, stall: true });
    // A whole review asked for continues nothing: its failure stops nothing.
    assert.deepEqual(followUp({ kind: 'failed', failure: 'credits', threads: 2 }, HEAD, asked, false), { askedFailure: { failure: 'credits', partial: true } });
  });

  it('stops the unasked continuations of a head when one fails, without the gate\'s failure comment', () => {
    // The gate counts the review being continued: a failure comment would open the pull request as unreviewed.
    assert.deepEqual(followUp({ kind: 'failed', failure: 'unavailable', threads: 0 }, HEAD, undefined, true), { stall: true });
    assert.deepEqual(followUp({ kind: 'error', transient: true }, HEAD, undefined, true), { stall: true });
    assert.deepEqual(followUp(reviewed(1, 4), HEAD, undefined, true), {});
  });

  it('posts the gate\'s failure for a stand-in review that failed, not for a transient error the gate hands over again', () => {
    assert.deepEqual(followUp({ kind: 'failed', failure: 'token', threads: 0 }, HEAD, undefined, false), { failure: 'token' });
    assert.deepEqual(followUp({ kind: 'error', transient: false }, HEAD, undefined, false), { failure: 'unavailable' });
    assert.deepEqual(followUp({ kind: 'error', transient: true }, HEAD, undefined, false), {});
    assert.deepEqual(followUp({ kind: 'copilot' }, HEAD, undefined, false), {});
    assert.deepEqual(followUp(reviewed(2, 1), HEAD, undefined, false), {});
  });
});

describe('the review slots', () => {
  it('lets two reviews run at once, starts the third when one ends, and frees a slot once however often it is freed', async () => {
    const slots = new Slots(2);
    const first = await slots.take();
    const second = await slots.take();
    let third = false;
    const waiting = slots.take().then((free) => {
      third = true;
      return free;
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(third, false);
    first();
    first();
    const freeThird = await waiting;
    assert.equal(third, true);
    // The double free above gave back one slot, taken by the third: a fourth waits.
    let fourth = false;
    void slots.take().then(() => (fourth = true));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(fourth, false);
    second();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(fourth, true);
    freeThird();
  });
});

describe('the request waiting for a review in flight', () => {
  const request: Asked = { owner: 'o', repo: 'r', number: 9, request: { by: 'svassaux', via: 'mention' } };
  const continuation: Asked = { ...request, queued: true, round: 1, head: HEAD };

  it('keeps a person\'s request over a continuation that comes after it', () => {
    const waiting: Asked = { ...request, queued: true };
    assert.equal(waitingAsk(waiting, continuation), waiting);
  });

  it('lets a request take the place of a continuation or of an earlier request, and waits as one already acknowledged', () => {
    const other: Asked = { ...request, request: { by: 'someone', via: 'label' } };
    assert.deepEqual(waitingAsk(undefined, request), { ...request, queued: true });
    assert.deepEqual(waitingAsk(continuation, request), { ...request, queued: true });
    assert.deepEqual(waitingAsk({ ...request, queued: true }, other), { ...other, queued: true });
    assert.deepEqual(waitingAsk(undefined, continuation), continuation);
    assert.deepEqual(waitingAsk({ ...continuation, round: 2 }, continuation), continuation);
  });
});

describe('a review waiting for its slot', () => {
  const take = (slots: Slots, look: () => Promise<string | null>, stopping = false) => inSlot<string>(slots, 'decided', look, () => stopping);

  it('goes by its decision when a slot is free, and decides again once one frees after a wait', async () => {
    const slots = new Slots(1);
    let looks = 0;
    const look = async () => {
      looks++;
      return 'decided again';
    };
    const first = await take(slots, look);
    assert.equal(first?.seen, 'decided');
    assert.equal(looks, 0);
    // Every slot taken: Copilot may review, the head move or the pull request close before one frees.
    const waiting = take(slots, look);
    first?.release();
    const second = await waiting;
    assert.equal(second?.seen, 'decided again');
    assert.equal(looks, 1);
    second?.release();
    assert.equal(slots.full, false);
  });

  it('gives the slot back when the second look finds nothing to review, fails, or the service stops', async () => {
    const slots = new Slots(1);
    let hold = await slots.take();
    const nothing = take(slots, async () => null);
    hold();
    assert.equal(await nothing, null);
    assert.equal(slots.full, false);
    hold = await slots.take();
    const failing = take(slots, async () => {
      throw new Error('GitHub 502');
    });
    hold();
    await assert.rejects(failing, /GitHub 502/);
    assert.equal(slots.full, false);
    assert.equal(await take(slots, async () => 'decided again', true), null);
    assert.equal(slots.full, false);
  });
});

describe('the installation token a review uses', () => {
  /** A client that answers every call with the token it was made with. */
  const client = (token: string): Api => ({
    owner: 'o',
    repo: 'r',
    repoPath: (path) => `/repos/o/r${path}`,
    graphql: async <T>() => token as T,
    rest: async <T>() => ({ status: 200, data: token as T }),
  });

  it('keeps a token while it is fresh, and asks for another before using it past TOKEN_USE_MS', async () => {
    let now = 0;
    let asked = 0;
    const gh = new Installation('o', 'r', async () => `token ${++asked}`, client, () => now);
    assert.equal((await gh.rest('GET', '/x')).data, 'token 1');
    now = TOKEN_USE_MS - 1;
    assert.equal((await gh.rest('GET', '/x')).data, 'token 1');
    // A review that waited hours for its slot reads and posts with a token asked for then, not at its decision.
    now = 3 * 60 * 60_000;
    assert.equal((await gh.rest('POST', '/x')).data, 'token 2');
    assert.equal(await gh.graphql<string>('query', {}), 'token 2');
    assert.equal(asked, 2);
  });

  it('asks once for the calls made together, and again after an ask that failed', async () => {
    let asked = 0;
    let failing = true;
    const gh = new Installation(
      'o',
      'r',
      async () => {
        asked++;
        if (failing) throw new Error('installation token: 502');
        return `token ${asked}`;
      },
      client,
      () => 0,
    );
    // An outage of the token endpoint passes: the review that needed the token is tried again, never failed.
    await assert.rejects(gh.rest('GET', '/x'), (error: unknown) => error instanceof HttpError && error.transient && /502/.test(error.message));
    failing = false;
    const [a, b] = await Promise.all([gh.rest('GET', '/x'), gh.rest('GET', '/y')]);
    assert.equal(a.data, 'token 2');
    assert.equal(b.data, 'token 2');
    assert.equal(asked, 2);
  });
});

describe('the files the script asks to read again', () => {
  const APP = 'lovable-reviewer[bot]';
  const listing = (login: string, unread: string[]) => ({
    user: { login },
    commit_id: HEAD,
    body: `${ASKED_MARK} head=${HEAD} -->\n### Relecture Lovable\n\n${UNREAD_HEADING} (temps ou relais épuisé avant leur lecture)\n${unread.map((p) => `- \`${p}\``).join('\n')}\n`,
  });
  const other = { user: { login: 'someone' }, commit_id: HEAD, body: 'Bien vu.' };
  const me: Response<unknown> = { status: 200, data: { login: 'svassaux' } };
  /** GitHub as the script reads it: the token's login, then the reviews a hundred a page, oldest first. */
  const github = (user: Response<unknown>, reviews: unknown[], refused?: { page: number; status: number }): Api => ({
    owner: 'o',
    repo: 'r',
    repoPath: (path) => `/repos/o/r${path}`,
    graphql: async () => {
      throw new Error('not read');
    },
    rest: async <T>(_method: string, path: string) => {
      if (path === '/user') return user as Response<T>;
      const page = Number(new URL(path, 'https://api.github.com').searchParams.get('page'));
      if (refused?.page === page) return { status: refused.status, data: { message: 'refused' } as T };
      return { status: 200, data: reviews.slice((page - 1) * 100, page * 100) as T };
    },
  });

  it('reads the latest list of the head however many pages of reviews come before it, the app\'s or the token\'s', async () => {
    const reviews = [...Array.from({ length: 3050 }, () => other), listing(APP, ['src/old.ts']), listing('svassaux', ['src/a.ts', 'src/b.ts'])];
    assert.deepEqual(await unreadOnHead(github(me, reviews), 9, HEAD, APP), { paths: ['src/a.ts', 'src/b.ts'], cut: false });
    assert.deepEqual(await unreadOnHead(github(me, reviews.slice(0, -1)), 9, HEAD, APP), { paths: ['src/old.ts'], cut: false });
  });

  it('stops on a login or a page GitHub does not give, rather than read an older list or none', async () => {
    const reviews = [...Array.from({ length: 150 }, () => other), listing(APP, ['src/a.ts']), listing('svassaux', ['src/b.ts'])];
    await assert.rejects(unreadOnHead(github({ status: 401, data: { message: 'Bad credentials' } }, reviews), 9, HEAD, APP), /GET \/user: 401/);
    await assert.rejects(unreadOnHead(github({ status: 200, data: {} }, reviews), 9, HEAD, APP), /no login/);
    await assert.rejects(unreadOnHead(github(me, reviews, { page: 2, status: 422 }), 9, HEAD, APP), /: 422$/);
  });
});

describe('what asks the app for a review', () => {
  const SLUG = 'lovable-reviewer';

  it('reads a mention in the comment\'s own words only', () => {
    for (const body of [
      '@lovable-reviewer',
      'relis @lovable-reviewer stp',
      '@Lovable-Reviewer relis',
      'cc @lovable-reviewer.',
      '(@lovable-reviewer)',
      'line\n@lovable-reviewer',
      '```\ncode\n```\n@lovable-reviewer',
      '- item\n    - @lovable-reviewer please',
      '- item\n\n    - @lovable-reviewer in a loose list',
      '1. item\n    2. @lovable-reviewer please',
      'a paragraph\n    continued @lovable-reviewer',
      '```foo``` @lovable-reviewer\nthanks',
      '```html\n<!-- a sample\n```\n@lovable-reviewer',
      '`<!--` opens a comment; @lovable-reviewer please',
      '<!--\n```\n-->\n@lovable-reviewer',
      '<!-- template --> @lovable-reviewer',
      'a lone ` backtick and @lovable-reviewer',
      '``a` @lovable-reviewer',
      '> quoted\n\n@lovable-reviewer',
      '> quoted\n- @lovable-reviewer',
      '~~~\ncode\n~~~\n@lovable-reviewer',
      '- item\n\n  ```\n  code\n  ```\n\n  @lovable-reviewer',
      'a lone `\n\n@lovable-reviewer `b`',
      '> q\n# @lovable-reviewer',
      '> q\n---\n@lovable-reviewer',
      '> q\n<!-- x -->\n@lovable-reviewer',
      '- item\n\n    - @lovable-reviewer in a sub-item',
    ]) {
      assert.equal(mentionsApp(body, SLUG), true, body);
    }
    for (const body of [
      '> @lovable-reviewer relis',
      '```\n@lovable-reviewer\n```',
      '~~~\n@lovable-reviewer\n~~~',
      '```ts\nconst a = 1;\n@lovable-reviewer',
      '    @lovable-reviewer in an indented code block',
      'text\n\n    @lovable-reviewer after a blank line',
      'text\n\n    code\n    @lovable-reviewer still code',
      '\t@lovable-reviewer',
      '    - @lovable-reviewer as an indented code block',
      'text\n\n    - @lovable-reviewer as an indented code block',
      '> quoted paragraph\n@lovable-reviewer lazily quoted',
      '``code @lovable-reviewer``',
      '`a\n@lovable-reviewer b`',
      '```\nopen fence\n\n@lovable-reviewer',
      '<!--\n@lovable-reviewer\n-->',
      '````\n```\n@lovable-reviewer\n````',
      '~~~\n```\n@lovable-reviewer\n~~~',
      '`a`` @lovable-reviewer `b',
      '``a` @lovable-reviewer `b``',
      'see <!-- @lovable-reviewer --> here',
      '- item\n\n    ```\n    a\n\n    @lovable-reviewer\n    ```',
      '- item\n\ntext\n\n    @lovable-reviewer as code once the list ended',
      '- item\n\n      @lovable-reviewer as code inside the item',
      '- a\n  - b\n\n        @lovable-reviewer as code inside the sub-item',
      '- ```\n  @lovable-reviewer\n  ```',
      '- > @lovable-reviewer quoted inside an item',
      '1.  > @lovable-reviewer quoted inside a numbered item',
      '<!-- @lovable-reviewer -->',
      'run `@lovable-reviewer` to ask',
      'me@lovable-reviewer.dev',
      'https://github.com/@lovable-reviewer',
      '@lovable-reviewer-two',
      '@lovable-reviewers',
      'lovable-reviewer',
      '',
    ]) {
      assert.equal(mentionsApp(body, SLUG), false, body);
    }
    assert.equal(mentionsApp('@lovable-reviewer', ''), false);
  });

  const repo = { name: 'garmlink', owner: { login: 'svassaux' } };

  it('takes the ask label added to a pull request, by whoever added it, never the gate\'s hand-over label', () => {
    const payload: WebhookPayload = { action: 'labeled', label: { name: ASK_LABEL }, sender: { login: 'svassaux' }, repository: repo, pull_request: { number: 240 } };
    assert.deepEqual(askedBy('pull_request', payload, SLUG), { owner: 'svassaux', repo: 'garmlink', number: 240, request: { by: 'svassaux', via: 'label' } });
    assert.equal(askedBy('pull_request', { ...payload, label: { name: RELAY_LABEL } }, SLUG), null);
    assert.equal(askedBy('pull_request', { ...payload, label: { name: 'merge-gate' } }, SLUG), null);
    assert.equal(askedBy('pull_request', { ...payload, action: 'unlabeled' }, SLUG), null);
    assert.equal(askedBy('pull_request', { ...payload, sender: { login: 'bad login' } }, SLUG), null);
  });

  it('takes the gate\'s hand-over label as a hand-over, reviewed by the rules', () => {
    const payload: WebhookPayload = { action: 'labeled', label: { name: RELAY_LABEL }, sender: { login: 'svassaux' }, repository: repo, pull_request: { number: 240, head: { sha: HEAD } } };
    assert.deepEqual(handedOver('pull_request', payload), { owner: 'svassaux', repo: 'garmlink', number: 240, head: HEAD });
    assert.equal(handedOver('pull_request', { ...payload, pull_request: { number: 240 } }), null, 'a hand-over names its head');
    assert.equal(handedOver('pull_request', { ...payload, label: { name: ASK_LABEL } }), null);
    assert.equal(handedOver('pull_request', { ...payload, action: 'unlabeled' }), null);
    assert.equal(handedOver('pull_request', { ...payload, pull_request: { number: -1, head: { sha: HEAD } } }), null, 'a pull request number GitHub never gives');
    assert.equal(handedOver('issue_comment', payload), null);
  });

  it('takes a new comment that mentions the app on a pull request, never on an issue, never a bot\'s', () => {
    const payload: WebhookPayload = {
      action: 'created',
      repository: repo,
      issue: { number: 240, pull_request: { url: 'x' } },
      comment: { id: 7, body: '@lovable-reviewer relis', user: { login: 'svassaux', type: 'User' } },
    };
    assert.deepEqual(askedBy('issue_comment', payload, SLUG), {
      owner: 'svassaux',
      repo: 'garmlink',
      number: 240,
      request: { by: 'svassaux', via: 'mention' },
      commentId: 7,
    });
    assert.equal(askedBy('issue_comment', { ...payload, action: 'edited' }, SLUG), null);
    assert.equal(askedBy('issue_comment', { ...payload, issue: { number: 240 } }, SLUG), null);
    assert.equal(askedBy('issue_comment', { ...payload, comment: { ...payload.comment, user: { login: 'lovable-reviewer[bot]', type: 'Bot' } } }, SLUG), null);
    assert.equal(askedBy('issue_comment', { ...payload, comment: { ...payload.comment, body: 'merci' } }, SLUG), null);
    assert.equal(askedBy('issue_comment', { ...payload, issue: { number: 0, pull_request: {} } }, SLUG), null);
    assert.equal(askedBy('issue_comment', { ...payload, repository: { name: 'garmlink' } }, SLUG), null);
    assert.equal(askedBy('pull_request', payload, SLUG), null);
  });
});

 describe('GitHub App JWT', () => {
  it('sets the issuer and validity window and signs with RS256', () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const escaped = pem.replace(/\n/g, '\\n');
    assert.equal(normalizePem(escaped), pem);
    const nowS = 1_800_000_000;
    const jwt = appJwt('12345', escaped, nowS);
    const [header = '', payload = '', signature = ''] = jwt.split('.');
    assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url').toString()), { alg: 'RS256', typ: 'JWT' });
    assert.deepEqual(JSON.parse(Buffer.from(payload, 'base64url').toString()), {
      iss: '12345',
      iat: nowS - 60,
      exp: nowS + 540,
    });
    assert.equal(verify('RSA-SHA256', Buffer.from(`${header}.${payload}`), publicKey, Buffer.from(signature, 'base64url')), true);
  });
});

describe('the hand-over label the rules read', () => {
  const reviewedBefore = { reviews: [{ login: COPILOT_LOGIN, body: 'Reviewed', commit: 'b'.repeat(40) }] };
  const decide = (labels: string[], handOver?: string, byHand = false) =>
    shouldReview(facts({ ...reviewedBefore, labels: rulesLabels(labels, HEAD, handOver, byHand) }), NOW, rules, null).review;

  it('reviews the head a hand-over named', () => {
    assert.equal(decide([RELAY_LABEL], HEAD), true);
    assert.equal(decide([], HEAD), true, 'the webhook counts, even once the label is gone');
    assert.equal(decide([RELAY_LABEL], undefined, true), true, 'a hand-over by hand');
  });

  it('never a head on the strength of a label left from an earlier one', () => {
    assert.equal(decide([RELAY_LABEL]), false, 'the sweep finds the label: nothing handed over');
    assert.equal(decide([RELAY_LABEL], 'c'.repeat(40)), false, 'handed over for an earlier head');
    assert.deepEqual(rulesLabels(['merge-gate', RELAY_LABEL], HEAD, undefined), ['merge-gate']);
  });
});
