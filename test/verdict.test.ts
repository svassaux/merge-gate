import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Config, Quota, Snapshot, Unreviewed } from '../src/model.ts';
import { ciVerdict, decide, REASONS, reviewState } from '../src/verdict.ts';
import { ago, cfg, check, GREEN, HEAD, held, NOW, OLD, reviewed, snap } from './helpers.ts';

const QUOTA_OK: Quota = { exhausted: false, overage: false, remaining: 1600, overageRemaining: null, resetAt: '2026-11-01T00:00:00.000Z' };
const QUOTA_OUT: Quota = { exhausted: true, overage: false, remaining: 0, overageRemaining: 0, resetAt: '2026-11-01T00:00:00.000Z' };

/** Past the included entitlement, with the paid overage running — as GitHub answered on 2026-11-19. */
const QUOTA_OVERAGE: Quota = { exhausted: false, overage: true, remaining: -2092, overageRemaining: 5909, resetAt: '2026-12-01T00:00:00.000Z' };

function run(s: Snapshot, quota: Quota | null = QUOTA_OK, c: Config = cfg) {
  return decide(s, ciVerdict(s.checks, c), reviewState(s, c, NOW), quota);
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
      codex: null,
    });
  });

  it('times a queue with no request event from the hand-over', () => {
    assert.equal(reviewState(held({ copilotQueued: true, labeledAt: ago(25) }), cfg, NOW).kind, 'unreviewed');
  });

  it('gives up on a later push queued for 20 minutes, and marks it later', () => {
    const s = snap({ copilotQueued: true, copilotRequestedAt: ago(20), copilotReviews: [reviewed(OLD, 2)] });
    assert.deepEqual(reviewState(s, cfg, NOW), { kind: 'unreviewed', reason: 'timeout', codex: null, later: true });
  });

  it('holds nothing for a request queued on a head already reviewed — a duplicate', () => {
    const s = snap({ copilotQueued: true, copilotRequestedAt: ago(1), copilotReviews: [reviewed(HEAD, 2)] });
    assert.deepEqual(reviewState(s, cfg, NOW), { kind: 'done', by: 'copilot' });
  });

  it('takes the recorded verdict for a later push, without asking again', () => {
    const s = snap({ copilotReviews: [reviewed(OLD, 0)], note: { id: 'IC_1', head: HEAD, reason: 'ignored', codex: null, later: false } });
    assert.deepEqual(reviewState(s, cfg, NOW), { kind: 'unreviewed', reason: 'ignored', codex: null, later: true });
  });

  it('takes the recorded verdict for this head instead of asking again', () => {
    const s = snap({ note: { id: 'IC_1', head: HEAD, reason: 'ignored', codex: null, later: false } });
    assert.deepEqual(reviewState(s, cfg, NOW), { kind: 'unreviewed', reason: 'ignored', codex: null });
  });

  it('asks again on a new head after a recorded verdict', () => {
    assert.equal(reviewState(snap({ note: { id: 'IC_1', head: OLD, reason: 'quota', codex: null, later: false } }), cfg, NOW).kind, 'due');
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

  it('opens a later push neither Copilot nor Codex could read with its status in success, and notes the version left unread', () => {
    const plan = run(held({ copilotReviews: [reviewed(OLD, 0)], codexRequest: { reason: 'quota', askedAt: ago(3), failure: 'limit' } }), QUOTA_OUT);
    assert.equal(plan.request, false);
    assert.equal(plan.kind, 'open');
    assert.equal(plan.status?.state, 'success');
    assert.match(plan.status?.description ?? '', /relue sur une version précédente, celle-ci ni par Copilot ni par Codex$/);
    assert.deepEqual(plan.note, { reason: 'quota', codex: 'limit', later: true });
  });

  it('says in full, within a status description, that an earlier version was reviewed and this one was not', () => {
    for (const reason of Object.keys(REASONS) as Unreviewed[]) {
      // A later timeout holds while the request it timed out on is still queued.
      const queue = reason === 'timeout' ? { copilotQueued: true, copilotRequestedAt: ago(40) } : {};
      const plan = run(held({ ...queue, copilotReviews: [reviewed(OLD, 0)], note: { id: 'IC_1', head: HEAD, reason, codex: 'limit', later: true } }));
      assert.equal(plan.status?.description, 'Prête — CI verte, aucun fil ouvert · relue sur une version précédente, celle-ci ni par Copilot ni par Codex', reason);
      assert.equal(plan.note, null, reason);
    }
  });

  it('rewrites the note of a head first left unreviewed once an earlier version’s review shows up', () => {
    const plan = run(held({ copilotReviews: [reviewed(OLD, 0)], note: { id: 'IC_1', head: HEAD, reason: 'quota', codex: 'limit', later: false } }));
    assert.equal(plan.status?.state, 'success');
    assert.deepEqual(plan.note, { reason: 'quota', codex: 'limit', later: true });
  });

  it('asks for a later head once the request its timeout note waited on has left the queue', () => {
    const note = { id: 'IC_1', head: HEAD, reason: 'timeout' as const, codex: 'limit' as const, later: true };
    const stuck = run(held({ copilotQueued: true, copilotRequestedAt: ago(40), copilotReviews: [reviewed(OLD, 0)], note }));
    assert.equal(stuck.request, false);
    assert.equal(stuck.status?.state, 'success');
    const freed = run(held({ copilotReviews: [reviewed(OLD, 0)], note }));
    assert.equal(freed.request, true);
  });

  it('asks when the quota cannot be read', () => {
    assert.equal(run(held(), null).request, true);
  });

  it('opens without a review when neither has credits left — its status in failure, so a branch protection refuses the merge', () => {
    const plan = run(held({ codexRequest: { reason: 'quota', askedAt: ago(3), failure: 'limit' } }), QUOTA_OUT);
    assert.equal(plan.request, false);
    assert.equal(plan.askCodex, null);
    assert.equal(plan.kind, 'open');
    assert.deepEqual([plan.draft, plan.label], ['to-ready', 'remove'], 'ready all the same: the gate never waits on a bot for ever');
    assert.deepEqual(plan.note, { reason: 'quota', codex: 'limit', later: false });
    assert.deepEqual(plan.status, { state: 'failure', description: 'NON relue par Copilot : crédits Copilot épuisés · ni par Codex : limite Codex de l’abonnement atteinte' });
  });

  it('never lets a confirmed local review spare the head a review Copilot or Codex can still write', () => {
    const s = held({ localReview: { url: '' } });
    assert.equal(run(s, QUOTA_OK).request, true);
    assert.deepEqual([run(s, QUOTA_OUT).kind, run(s, QUOTA_OUT).askCodex], ['hold', 'quota']);
    const flying = run({ ...s, codexRequest: { reason: 'quota', askedAt: ago(3), failure: null } }, QUOTA_OUT);
    assert.deepEqual([flying.kind, flying.review.kind], ['hold', 'codex-asked']);
    const both = run({ ...s, codexRequest: { reason: 'quota', askedAt: ago(3), failure: 'limit' } }, QUOTA_OUT);
    assert.deepEqual([both.kind, both.status?.state, both.note?.later], ['open', 'success', false]);
  });

  it('records at once that nobody could review, while it still waits for the CI', () => {
    const plan = run(held({ checks: [check('verify', 'pending')], codexRequest: { reason: 'quota', askedAt: ago(3), failure: 'limit' } }), QUOTA_OUT);
    assert.deepEqual([plan.kind, plan.note?.reason, plan.request, plan.awaiting], ['hold', 'quota', false, false]);
    assert.match(plan.status?.description ?? '', /sans revue Copilot \(crédits Copilot épuisés\)/);
  });

  it('does not record the same verdict twice on one head', () => {
    const plan = run(held({ note: { id: 'IC_1', head: HEAD, reason: 'quota', codex: 'limit', later: false } }), QUOTA_OUT);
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

describe('Codex in Copilot’s place', () => {
  const asked = (minAgo: number, failure: 'limit' | 'refused' | 'error' | null = null) => ({ codexRequest: { reason: 'overage' as const, askedAt: ago(minAgo), failure } });

  it('is asked instead of Copilot’s paid overage, or when Copilot has nothing left, whichever version it is', () => {
    for (const earlier of [{}, { lovableReview: { commit: OLD, submittedAt: ago(30) } }, { copilotReviews: [reviewed(OLD, 0)] }, { codexReview: { commit: OLD, submittedAt: ago(30) } }]) {
      for (const [quota, reason] of [[QUOTA_OVERAGE, 'overage'], [QUOTA_OUT, 'quota']] as const) {
        const plan = run(held(earlier), quota);
        assert.deepEqual([plan.kind, plan.request, plan.askCodex, plan.note, plan.awaiting], ['hold', false, reason, null, true]);
        assert.equal(plan.status?.description, `Gardée en brouillon — Codex relit (${REASONS[reason]})`);
      }
    }
  });

  it('is asked once a request to Copilot sat queued for 20 minutes, or was ignored', () => {
    for (const earlier of [{}, { copilotReviews: [reviewed(OLD, 0)] }]) {
      assert.equal(run(held({ ...earlier, copilotQueued: true, copilotRequestedAt: ago(25) })).askCodex, 'timeout');
      assert.equal(run(held({ ...earlier, copilotQueued: true, copilotRequestedAt: ago(15) })).askCodex, null);
      const s = held(earlier);
      assert.equal(decide(s, ciVerdict(s.checks, cfg), { kind: 'unreviewed', reason: 'ignored', codex: null }, QUOTA_OK).askCodex, 'ignored');
    }
  });

  it('is asked nothing on a red CI or an open thread: the head the author fixes is the one reviewed', () => {
    for (const s of [held({ checks: [check('verify', 'failure')] }), held({ unresolvedThreads: 1 })]) {
      const plan = run(s, QUOTA_OVERAGE);
      assert.deepEqual([plan.askCodex, plan.request, plan.awaiting], [null, false, false]);
    }
    const plan = run(held({ unresolvedThreads: 1, copilotQueued: true, copilotRequestedAt: ago(25) }));
    assert.equal(plan.askCodex, null);
    assert.match(plan.status?.description ?? '', /relecture Codex à venir \(/);
  });

  it('is waited for 20 minutes, never asked twice on a head', () => {
    const waiting = run(held(asked(19)), QUOTA_OVERAGE);
    assert.deepEqual([waiting.kind, waiting.askCodex, waiting.request, waiting.awaiting, waiting.note], ['hold', null, false, true, null]);
    assert.match(waiting.status?.description ?? '', /Codex relit/);
    const silent = run(held(asked(20)), QUOTA_OVERAGE);
    assert.deepEqual([silent.kind, silent.askCodex, silent.note], ['open', null, { reason: 'overage', codex: 'timeout', later: false }]);
  });

  it('opens the pull request unreviewed when it cannot review, naming both reasons', () => {
    for (const failure of ['limit', 'refused', 'error'] as const) {
      const plan = run(held(asked(1, failure)), QUOTA_OVERAGE);
      assert.deepEqual([plan.kind, plan.status?.state, plan.note?.codex], ['open', 'failure', failure]);
      assert.ok(plan.status!.description.length <= 140);
      assert.match(plan.status!.description, /^NON relue par Copilot : .* · ni par Codex : /);
    }
  });

  it('counts its review as the review of the head it read, even one that lands after its silence', () => {
    const s = held({ codexReview: { commit: HEAD, submittedAt: ago(1) }, ...asked(40) });
    assert.deepEqual(reviewState(s, cfg, NOW), { kind: 'done', by: 'codex' });
    assert.deepEqual(run(s, QUOTA_OVERAGE).status, { state: 'success', description: 'Prête — CI verte, relue par Codex à la place de Copilot, aucun fil ouvert' });
  });

  it('still counts a review the former Lovable relay wrote on this head', () => {
    const s = held({ lovableReview: { commit: HEAD, submittedAt: ago(30) } });
    assert.equal(run(s, QUOTA_OVERAGE).status?.description, 'Prête — CI verte, relue par Lovable à la place de Copilot, aucun fil ouvert');
  });

  it('is not asked again on a head its note says it failed on, a stale Copilot timeout included', () => {
    const s = held({ copilotReviews: [reviewed(OLD, 0)], note: { id: 'IC_1', head: HEAD, reason: 'timeout', codex: 'limit', later: true } });
    const plan = run(s, QUOTA_OUT);
    assert.deepEqual([plan.kind, plan.request, plan.askCodex], ['open', false, null]);
    assert.deepEqual(plan.review, { kind: 'done', by: 'copilot', missed: 'quota', codex: 'limit' });
  });

  it('is asked on a head whose note names no failure of its own: Lovable’s, before it', () => {
    const s = held({ note: { id: 'IC_1', head: HEAD, reason: 'quota', codex: null, later: false } });
    assert.equal(run(s, QUOTA_OUT).askCodex, 'quota');
  });
});
