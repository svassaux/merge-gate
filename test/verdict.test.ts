import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Config, Quota, Snapshot, Unreviewed } from '../src/model.ts';
import { ciVerdict, decide, REASONS, reviewState, wantsLovable } from '../src/verdict.ts';
import { ago, cfg, check, GREEN, HEAD, held, NOW, OLD, reviewed, snap } from './helpers.ts';

const QUOTA_OK: Quota = { exhausted: false, overage: false, remaining: 1600, overageRemaining: null, resetAt: '2026-11-01T00:00:00.000Z' };
const QUOTA_OUT: Quota = { exhausted: true, overage: false, remaining: 0, overageRemaining: 0, resetAt: '2026-11-01T00:00:00.000Z' };

/** Past the included entitlement, with the paid overage running — as GitHub answered on 2026-11-19. */
const QUOTA_OVERAGE: Quota = { exhausted: false, overage: true, remaining: -2092, overageRemaining: 5909, resetAt: '2026-12-01T00:00:00.000Z' };

function run(s: Snapshot, quota: Quota | null = QUOTA_OK, c: Config = cfg, lovable = false) {
  return decide(s, ciVerdict(s.checks, c), reviewState(s, c, NOW), quota, lovable);
}

describe('CI verdict', () => {
  it('is green when the required check passed', () => {
    assert.equal(ciVerdict(GREEN, cfg).state, 'green');
  });

  it('waits for a required check that has not appeared yet — a push the CI has not picked up', () => {
    const ci = ciVerdict([check('api', 'success')], cfg);
    assert.equal(ci.state, 'pending');
    assert.deepEqual(ci.pending, ['verify']);
  });

  it('waits when no check exists at all and none is required', () => {
    const ci = ciVerdict([], { ...cfg, requiredChecks: [] });
    assert.equal(ci.state, 'pending');
  });

  it('is red when any counted check failed, and names it', () => {
    const ci = ciVerdict([...GREEN, check('e2e', 'failure')], cfg);
    assert.equal(ci.state, 'red');
    assert.deepEqual(ci.failing, ['e2e']);
  });

  it('is red rather than pending when one check failed and another still runs', () => {
    assert.equal(ciVerdict([check('verify', 'pending'), check('api', 'failure')], cfg).state, 'red');
  });

  for (const [label, excluded, c] of [
    ['its own workflow', check('gate', 'pending', { workflow: 'merge-gate' }), cfg],
    ["Copilot's review workflow", check('review', 'pending', { workflow: 'Copilot' }), cfg],
    ["Copilot's review check, whatever reports it", check('copilot-pull-request-reviewer', 'pending', { workflow: '' }), cfg],
    ['its own status', check('merge-gate', 'pending', { workflow: '' }), cfg],
    ["the old garmlink gate's per-PR status", check('merge-gate-pr-76', 'failure', { workflow: '' }), cfg],
    ['a check the caller ignores', check('lighthouse', 'failure'), { ...cfg, ignoreChecks: ['lighthouse'] }],
  ] as const) {
    it(`leaves out ${label}`, () => {
      assert.equal(ciVerdict([...GREEN, excluded], c).state, 'green');
    });
  }

  it('lets the latest run of a check speak — a re-run that passed clears the failure', () => {
    const checks = [check('verify', 'failure', { at: ago(9) }), check('verify', 'success', { at: ago(2) })];
    assert.equal(ciVerdict(checks, cfg).state, 'green');
  });

  it('and a later failure overrides an earlier pass', () => {
    const checks = [check('verify', 'success', { at: ago(9) }), check('verify', 'failure', { at: ago(2) })];
    assert.equal(ciVerdict(checks, cfg).state, 'red');
  });

  it('counts a queued re-run, not yet started, as the newest run', () => {
    const checks = [check('verify', 'failure', { at: ago(9) }), check('verify', 'pending', { at: '￿' })];
    assert.equal(ciVerdict(checks, cfg).state, 'pending');
  });

  it('lets a cancelled run yield to the batch that replaced it, whichever started later', () => {
    // filterwise #146, 2026-10-09: the push started a batch at :20, the gate's draft conversion a second at :27;
    // the first was cancelled, and its jobs' startedAt (:32) came after the second's (:27).
    const checks = [check('verify', 'success', { at: ago(9) }), check('verify', 'cancelled', { at: ago(2) })];
    assert.equal(ciVerdict(checks, cfg).state, 'green');
    assert.equal(ciVerdict([check('verify', 'pending', { at: ago(9) }), check('verify', 'cancelled', { at: ago(2) })], cfg).state, 'pending');
    assert.equal(ciVerdict([check('verify', 'failure', { at: ago(9) }), check('verify', 'cancelled', { at: ago(2) })], cfg).state, 'red');
  });

  it('whatever order the rollup lists the two runs in', () => {
    const checks = [check('verify', 'cancelled', { at: ago(2) }), check('verify', 'success', { at: ago(9) })];
    assert.equal(ciVerdict(checks, cfg).state, 'green');
  });

  it('fails a cancelled run that nothing replaced, and names it', () => {
    const ci = ciVerdict([check('verify', 'cancelled')], cfg);
    assert.equal(ci.state, 'red');
    assert.deepEqual(ci.failing, ['verify']);
  });

  it('fails two cancelled runs of one check, naming it once', () => {
    const ci = ciVerdict([check('verify', 'cancelled', { at: ago(9) }), check('verify', 'cancelled', { at: ago(2) })], cfg);
    assert.equal(ci.state, 'red');
    assert.deepEqual(ci.failing, ['verify']);
  });

  it('does not let a stale run stand in for the batch that replaced a cancelled one', () => {
    const ci = ciVerdict([check('verify', 'cancelled', { at: ago(9) }), check('verify', 'ignored', { at: ago(2) })], { ...cfg, requiredChecks: [] });
    assert.equal(ci.state, 'red');
    assert.deepEqual(ci.failing, ['verify']);
  });

  it('keeps two workflows with a job of the same name apart', () => {
    const checks = [check('verify', 'success', { at: ago(2) }), check('verify', 'failure', { workflow: 'Lint', at: ago(9) })];
    assert.equal(ciVerdict(checks, cfg).state, 'red');
  });

  it('counts a superseded deployment neither as a failure nor as the required check', () => {
    assert.equal(ciVerdict([...GREEN, check('garmlink - api', 'ignored', { workflow: '' })], cfg).state, 'green');
    assert.equal(ciVerdict([check('verify', 'ignored')], cfg).state, 'pending');
  });
});

describe('Copilot review', () => {
  it('is due on a pull request Copilot never reviewed', () => {
    assert.equal(reviewState(snap(), cfg, NOW).kind, 'due');
  });

  it('is done on the head Copilot reviewed', () => {
    assert.deepEqual(reviewState(snap({ copilotReviews: [reviewed(OLD, 1), reviewed(HEAD, 0)] }), cfg, NOW), { kind: 'done', by: 'copilot' });
  });

  it('is due again once the head moved — every pushed version gets its review', () => {
    assert.equal(reviewState(snap({ copilotReviews: [reviewed(OLD, 0)] }), cfg, NOW).kind, 'due');
  });

  it('is due on the push that answered the threads of the last review', () => {
    assert.equal(reviewState(snap({ copilotReviews: [reviewed(OLD, 2)] }), cfg, NOW).kind, 'due');
  });

  it('waits while Copilot reviews a later push', () => {
    assert.equal(reviewState(snap({ copilotQueued: true, copilotRequestedAt: ago(5), copilotReviews: [reviewed(OLD, 1)] }), cfg, NOW).kind, 'waiting');
  });

  it('waits while Copilot is queued', () => {
    assert.equal(reviewState(snap({ copilotQueued: true, copilotRequestedAt: ago(19) }), cfg, NOW).kind, 'waiting');
  });

  it('gives up on a due review queued for 20 minutes', () => {
    assert.deepEqual(reviewState(snap({ copilotQueued: true, copilotRequestedAt: ago(20) }), cfg, NOW), {
      kind: 'unreviewed',
      reason: 'timeout',
      lovable: null,
    });
  });

  it('times a queue with no request event from the hand-over', () => {
    assert.equal(reviewState(held({ copilotQueued: true, labeledAt: ago(25) }), cfg, NOW).kind, 'unreviewed');
  });

  it('gives up on a later push queued for 20 minutes, and marks it later', () => {
    const s = snap({ copilotQueued: true, copilotRequestedAt: ago(20), copilotReviews: [reviewed(OLD, 2)] });
    assert.deepEqual(reviewState(s, cfg, NOW), { kind: 'unreviewed', reason: 'timeout', lovable: null, later: true });
  });

  it('holds nothing for a request queued on a head already reviewed — a duplicate', () => {
    const s = snap({ copilotQueued: true, copilotRequestedAt: ago(1), copilotReviews: [reviewed(HEAD, 2)] });
    assert.deepEqual(reviewState(s, cfg, NOW), { kind: 'done', by: 'copilot' });
  });

  it('takes the recorded verdict for a later push, without asking again', () => {
    const s = snap({ copilotReviews: [reviewed(OLD, 0)], note: { id: 'IC_1', head: HEAD, reason: 'ignored', lovable: null, later: false } });
    assert.deepEqual(reviewState(s, cfg, NOW), { kind: 'unreviewed', reason: 'ignored', lovable: null, later: true });
  });

  it('takes the recorded verdict for this head instead of asking again', () => {
    const s = snap({ note: { id: 'IC_1', head: HEAD, reason: 'ignored', lovable: null, later: false } });
    assert.deepEqual(reviewState(s, cfg, NOW), { kind: 'unreviewed', reason: 'ignored', lovable: null });
  });

  it('asks again on a new head after a recorded verdict', () => {
    assert.equal(reviewState(snap({ note: { id: 'IC_1', head: OLD, reason: 'quota', lovable: null, later: false } }), cfg, NOW).kind, 'due');
  });

  describe('with first-review: ruleset', () => {
    const ruleset: Config = { ...cfg, firstReview: 'ruleset' };
    it('leaves the first review to the ruleset during the hand-over', () => {
      assert.equal(reviewState(snap(), ruleset, NOW).kind, 'grace');
      assert.equal(reviewState(held({ labeledAt: ago(4) }), ruleset, NOW).kind, 'grace');
    });
    it('asks itself once the ruleset let 5 minutes pass', () => {
      assert.equal(reviewState(held({ labeledAt: ago(5) }), ruleset, NOW).kind, 'due');
    });
    it('asks itself on a later push, with no grace — the ruleset asks only the first review', () => {
      assert.equal(reviewState(held({ labeledAt: ago(1), copilotReviews: [reviewed(OLD, 1)] }), ruleset, NOW).kind, 'due');
    });
  });
});

describe('decision', () => {
  it('does nothing with a closed pull request but drop its wake-up', () => {
    const plan = run(held({ open: false, copilotQueued: true, copilotRequestedAt: ago(1) }));
    assert.equal(plan.kind, 'closed');
    assert.equal(plan.status, null);
    assert.equal(plan.request, false);
    assert.equal(plan.awaiting, false);
  });

  it('leaves a work draft alone, saying how to hand it over', () => {
    const plan = run(snap({ draft: true, checks: [check('verify', 'failure')] }));
    assert.equal(plan.kind, 'work-draft');
    assert.deepEqual([plan.label, plan.draft, plan.request, plan.awaiting], [null, null, false, false]);
    assert.equal(plan.status?.state, 'pending');
    assert.match(plan.status?.description ?? '', /^Brouillon de travail/);
  });

  it('takes a pull request marked ready: labels it, draws it back to draft and asks Copilot while the CI runs', () => {
    const plan = run(snap({ checks: [check('verify', 'pending')] }));
    assert.equal(plan.kind, 'hold');
    assert.deepEqual([plan.label, plan.draft, plan.request, plan.awaiting], ['add', 'to-draft', true, true]);
    assert.equal(plan.status?.state, 'pending');
    assert.match(plan.status?.description ?? '', /revue Copilot demandée · CI en cours : verify/);
  });

  it('opens a held pull request once the CI is green, the review in and no thread open', () => {
    const plan = run(held({ copilotReviews: [reviewed(HEAD, 0)] }));
    assert.equal(plan.kind, 'open');
    assert.deepEqual([plan.draft, plan.label, plan.request, plan.awaiting], ['to-ready', 'remove', false, false]);
    assert.deepEqual(plan.status, { state: 'success', description: 'Prête — CI verte, relue par Copilot, aucun fil ouvert' });
  });

  it('leaves an open pull request open when nothing changed', () => {
    const plan = run(snap({ copilotReviews: [reviewed(HEAD, 0)] }));
    assert.equal(plan.kind, 'open');
    assert.deepEqual([plan.draft, plan.label], [null, null]);
  });

  it('draws an open pull request back when a thread is opened on it', () => {
    const plan = run(snap({ copilotReviews: [reviewed(HEAD, 0)], unresolvedThreads: 1 }));
    assert.deepEqual([plan.kind, plan.label, plan.draft], ['hold', 'add', 'to-draft']);
  });

  it('never asks while a thread is open — a human\'s, before Copilot reviewed — and says the author must act', () => {
    const plan = run(held({ unresolvedThreads: 2 }));
    assert.equal(plan.request, false);
    assert.equal(plan.awaiting, false);
    assert.equal(plan.status?.state, 'failure');
    assert.match(plan.status?.description ?? '', /2 fils ouverts à traiter/);
  });

  it('never asks while the CI is red', () => {
    const plan = run(held({ checks: [check('verify', 'failure')] }));
    assert.equal(plan.request, false);
    assert.equal(plan.status?.state, 'failure');
    assert.match(plan.status?.description ?? '', /CI rouge : verify/);
  });

  it('never asks while Copilot is already queued — a second request would strand in the queue', () => {
    const plan = run(held({ copilotQueued: true, copilotRequestedAt: ago(3) }));
    assert.equal(plan.request, false);
    assert.equal(plan.awaiting, true);
    assert.match(plan.status?.description ?? '', /Copilot relit/);
  });

  it('keeps the sweep while a deployment status is pending — no workflow event announces its end', () => {
    const plan = run(held({ copilotReviews: [reviewed(HEAD, 0)], checks: [...GREEN, check('garmlink - web', 'pending', { workflow: '' })] }));
    assert.deepEqual([plan.kind, plan.request, plan.awaiting], ['hold', false, true]);
    assert.match(plan.status?.description ?? '', /CI en cours : garmlink - web/);
  });

  it('drops the sweep while the author must act on a red CI', () => {
    const plan = run(held({ copilotReviews: [reviewed(HEAD, 0)], checks: [check('verify', 'failure'), check('e2e', 'pending')] }));
    assert.equal(plan.awaiting, false);
  });

  it('asks Copilot for the push that resolved the threads, and holds until it reviewed', () => {
    const plan = run(held({ copilotReviews: [reviewed(OLD, 2)] }));
    assert.equal(plan.request, true);
    assert.equal(plan.kind, 'hold');
  });

  it('opens a later push the credits cannot cover with its status in success, and notes the version left unread', () => {
    const plan = run(held({ copilotReviews: [reviewed(OLD, 0)] }), QUOTA_OUT);
    assert.equal(plan.request, false);
    assert.equal(plan.kind, 'open');
    assert.equal(plan.status?.state, 'success');
    assert.match(plan.status?.description ?? '', /relue sur une version précédente \(crédits Copilot épuisés\)/);
    assert.deepEqual(plan.note, { reason: 'quota', lovable: null, later: true });
  });

  it('says in full, within a status description, that an earlier version was reviewed and why this one was not', () => {
    for (const reason of Object.keys(REASONS) as Unreviewed[]) {
      // A later timeout holds while the request it timed out on is still queued.
      const queue = reason === 'timeout' ? { copilotQueued: true, copilotRequestedAt: ago(40) } : {};
      const plan = run(held({ ...queue, copilotReviews: [reviewed(OLD, 0)], note: { id: 'IC_1', head: HEAD, reason, lovable: null, later: true } }));
      assert.equal(plan.status?.description, `Prête — CI verte, aucun fil ouvert · relue sur une version précédente (${REASONS[reason]})`, reason);
      assert.equal(plan.note, null, reason);
    }
  });

  it('rewrites the note of a head first left unreviewed once an earlier version’s review shows up', () => {
    const plan = run(held({ copilotReviews: [reviewed(OLD, 0)], note: { id: 'IC_1', head: HEAD, reason: 'timeout', lovable: null, later: false } }));
    assert.equal(plan.status?.state, 'success');
    assert.deepEqual(plan.note, { reason: 'timeout', lovable: null, later: true });
  });

  it('asks for a later head once the request its timeout note waited on has left the queue', () => {
    const note = { id: 'IC_1', head: HEAD, reason: 'timeout' as const, lovable: null, later: true };
    const stuck = run(held({ copilotQueued: true, copilotRequestedAt: ago(40), copilotReviews: [reviewed(OLD, 0)], note }));
    assert.equal(stuck.request, false);
    assert.equal(stuck.status?.state, 'success');
    const freed = run(held({ copilotReviews: [reviewed(OLD, 0)], note }));
    assert.equal(freed.request, true);
  });

  it('asks when the quota cannot be read', () => {
    assert.equal(run(held(), null).request, true);
  });

  it('opens without a review when the credits are exhausted — its status in failure, so a branch protection refuses the merge', () => {
    const plan = run(held(), QUOTA_OUT);
    assert.equal(plan.request, false);
    assert.equal(plan.kind, 'open');
    assert.deepEqual([plan.draft, plan.label], ['to-ready', 'remove'], 'ready all the same: the gate never waits on Copilot for ever');
    assert.equal(plan.note?.reason, 'quota');
    assert.deepEqual(plan.status, { state: 'failure', description: 'NON relue par Copilot : crédits Copilot épuisés' });
  });

  it('never lets a confirmed local review spare the head a review Copilot or the relay can still write', () => {
    const s = held({ localReview: { url: '' } });
    assert.equal(run(s, QUOTA_OK).request, true);
    const relay = decide(s, ciVerdict(s.checks, cfg), { kind: 'unreviewed', reason: 'quota', lovable: null }, null, true);
    assert.deepEqual([relay.kind, relay.review.kind], ['hold', 'lovable']);
    const flying = decide(s, ciVerdict(s.checks, cfg), { kind: 'relaying', reason: 'quota' }, null, true);
    assert.deepEqual([flying.kind, flying.review.kind], ['hold', 'relaying']);
    const both = decide(s, ciVerdict(s.checks, cfg), { kind: 'unreviewed', reason: 'quota', lovable: 'credits' }, null, true);
    assert.deepEqual([both.kind, both.status?.state, both.note?.later], ['open', 'success', false]);
  });

  it('records the exhausted credits at once, while it still waits for the CI', () => {
    const plan = run(held({ checks: [check('verify', 'pending')] }), QUOTA_OUT);
    assert.deepEqual([plan.kind, plan.note?.reason, plan.request, plan.awaiting], ['hold', 'quota', false, false]);
    assert.match(plan.status?.description ?? '', /sans revue Copilot \(crédits Copilot épuisés\)/);
  });

  it('opens after a review queued for 20 minutes, and records it — its status in failure', () => {
    const plan = run(held({ copilotQueued: true, copilotRequestedAt: ago(25) }));
    assert.deepEqual([plan.kind, plan.note?.reason, plan.status?.state], ['open', 'timeout', 'failure']);
    assert.match(plan.status?.description ?? '', /^NON relue par Copilot : /);
  });

  it('opens on an ignored request', () => {
    const s = held();
    const plan = decide(s, ciVerdict(s.checks, cfg), { kind: 'unreviewed', reason: 'ignored', lovable: null }, QUOTA_OK);
    assert.deepEqual([plan.kind, plan.note?.reason, plan.request], ['open', 'ignored', false]);
  });

  it('does not record the same verdict twice on one head', () => {
    const plan = run(held({ note: { id: 'IC_1', head: HEAD, reason: 'quota', lovable: null, later: false } }), QUOTA_OUT);
    assert.equal(plan.kind, 'open');
    assert.equal(plan.note, null);
  });

  it('keeps the wake-up while the ruleset has the first review', () => {
    const plan = run(held({ labeledAt: ago(1) }), QUOTA_OK, { ...cfg, firstReview: 'ruleset' });
    assert.deepEqual([plan.kind, plan.request, plan.awaiting], ['hold', false, true]);
  });

  it('keeps every status description within the 140 characters GitHub accepts', () => {
    const many = Array.from({ length: 30 }, (_, i) => check(`job-${i}`, 'failure'));
    const plan = run(held({ checks: many, unresolvedThreads: 3 }));
    assert.ok((plan.status?.description.length ?? 0) <= 140);
    assert.ok((plan.status?.description.length ?? 0) > 100);
  });
});

describe('the Lovable relay in Copilot’s place', () => {
  it('reviews instead of Copilot’s paid overage, holding the pull request meanwhile', () => {
    const s = held();
    const plan = run(s, QUOTA_OVERAGE, cfg, true);
    assert.deepEqual([plan.kind, plan.request, plan.review.kind, plan.note, plan.awaiting], ['hold', false, 'lovable', null, true]);
    assert.equal(plan.status?.description, 'Gardée en brouillon — Lovable relit (crédits Copilot inclus épuisés, dépassement payant évité)');
    assert.ok(wantsLovable(s, ciVerdict(s.checks, cfg), plan));
  });

  it('without the relay, still asks Copilot past the included entitlement', () => {
    assert.equal(run(held(), QUOTA_OVERAGE).request, true);
  });

  it('reviews when Copilot has nothing left at all, too', () => {
    const plan = run(held(), QUOTA_OUT, cfg, true);
    assert.deepEqual([plan.review.kind, plan.review.kind === 'lovable' && plan.review.reason], ['lovable', 'quota']);
  });

  it('waits for a red CI or an open thread to be dealt with before spending a review on the head', () => {
    // As for Copilot: the head the author fixes is the one reviewed.
    for (const s of [held({ checks: [check('verify', 'failure')] }), held({ unresolvedThreads: 1 })]) {
      const plan = run(s, QUOTA_OVERAGE, cfg, true);
      assert.doesNotMatch(plan.status?.description ?? '', /Lovable relit/);
      assert.equal(plan.awaiting, false);
      assert.equal(wantsLovable(s, ciVerdict(s.checks, cfg), plan), false);
    }
    // A head Copilot already failed to review, with the author still to act: the relay's turn comes after.
    const noted = held({ unresolvedThreads: 1, note: { id: 'IC_1', head: HEAD, reason: 'ignored', lovable: null, later: false } });
    const plan = run(noted, QUOTA_OVERAGE, cfg, true);
    assert.match(plan.status?.description ?? '', /relecture Lovable à venir \(demande ignorée/);
    assert.equal(wantsLovable(noted, ciVerdict(noted.checks, cfg), plan), false);
  });

  it('opens unreviewed when the relay failed on this head, naming both reasons', () => {
    const s = held({ note: { id: 'IC_1', head: HEAD, reason: 'overage', lovable: 'credits', later: false } });
    const plan = run(s, QUOTA_OVERAGE, cfg, true);
    assert.equal(plan.kind, 'open');
    assert.equal(plan.note, null, 'the note already says so');
    assert.equal(plan.status?.state, 'failure');
    assert.match(plan.status?.description ?? '', /^NON relue par Copilot : .* · ni par Lovable : crédits Lovable épuisés$/);
  });

  it('counts the relay’s review as the review of the head it read', () => {
    const s = held({ lovableReview: { commit: HEAD, submittedAt: ago(30) } });
    assert.deepEqual(reviewState(s, cfg, NOW), { kind: 'done', by: 'lovable' });
    assert.equal(run(s, QUOTA_OVERAGE, cfg, true).status?.description, 'Prête — CI verte, relue par Lovable à la place de Copilot, aucun fil ouvert');
  });

  it('hands every later push Copilot cannot review to the relay, and holds the pull request for it', () => {
    for (const earlier of [{ lovableReview: { commit: OLD, submittedAt: ago(30) } }, { copilotReviews: [reviewed(OLD, 0)] }]) {
      for (const [quota, reason] of [[QUOTA_OVERAGE, 'overage'], [QUOTA_OUT, 'quota']] as const) {
        const s = held(earlier);
        const plan = run(s, quota, cfg, true);
        assert.equal(plan.kind, 'hold');
        assert.equal(plan.request, false, 'Copilot is not asked: its credits are spent');
        assert.deepEqual(plan.review, { kind: 'lovable', reason });
        assert.equal(plan.note, null);
        assert.equal(plan.status?.description, `Gardée en brouillon — Lovable relit (${REASONS[reason]})`);
        assert.equal(wantsLovable(s, ciVerdict(s.checks, cfg), plan), true);
      }
    }
    // A later push whose request sat queued past its timeout too: the relay reviews it.
    const timedOut = held({ copilotReviews: [reviewed(OLD, 0)], copilotQueued: true, copilotRequestedAt: ago(25) });
    assert.deepEqual(run(timedOut, QUOTA_OK, cfg, true).review, { kind: 'lovable', reason: 'timeout' });
  });

  it('opens a later push the relay failed on too in success, naming both reasons, and never calls the relay on it again', () => {
    const s = held({ copilotReviews: [reviewed(OLD, 0)], note: { id: 'IC_1', head: HEAD, reason: 'overage', lovable: 'credits', later: true } });
    const plan = run(s, QUOTA_OVERAGE, cfg, true);
    assert.equal(plan.kind, 'open');
    assert.deepEqual(plan.review, { kind: 'done', by: 'copilot', missed: 'overage', lovable: 'credits' });
    assert.equal(plan.note, null, 'the note already says so');
    assert.equal(plan.status?.state, 'success');
    assert.equal(
      plan.status?.description,
      'Prête — CI verte, aucun fil ouvert · relue sur une version précédente, celle-ci ni par Copilot ni par Lovable',
    );
    // A note written before the relay reviewed every version (no `lovable=`) hands the head to the relay now.
    const old = held({ copilotReviews: [reviewed(OLD, 0)], note: { id: 'IC_1', head: HEAD, reason: 'quota', lovable: null, later: true } });
    assert.equal(run(old, QUOTA_OUT, cfg, true).review.kind, 'lovable');
    // Its timeout note no longer holds once nothing is queued, but the relay's failure it records does: the
    // head opens on the earlier version's review, the relay not asked again.
    const timedOut = held({ copilotReviews: [reviewed(OLD, 0)], note: { id: 'IC_1', head: HEAD, reason: 'timeout', lovable: 'credits', later: true } });
    const again = run(timedOut, QUOTA_OUT, cfg, true);
    assert.equal(again.request, false);
    assert.deepEqual(again.review, { kind: 'done', by: 'copilot', missed: 'quota', lovable: 'credits' });
    assert.equal(wantsLovable(timedOut, ciVerdict(timedOut.checks, cfg), again), false);
  });
});
