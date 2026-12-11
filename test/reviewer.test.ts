import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { describe, it } from 'node:test';
import { appJwt, normalizePem } from '../src/app-auth.ts';
import { COPILOT_LOGIN, LABEL, LOVABLE_MARK, type Quota } from '../src/model.ts';
import { RELAY_LABEL, shouldReview, type PrFacts, type Rules } from '../src/reviewer.ts';

const NOW = new Date('2026-12-01T12:00:00.000Z');
const rules: Rules = { appLogin: 'merge-gate-reviewer[bot]', trustedRelayAuthors: ['svassaux'], neverRequestedMin: 60, requestedSilenceMin: 20 };
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);
const exhausted: Quota = { exhausted: true, overage: false, remaining: 0, overageRemaining: null, resetAt: null };
const overage: Quota = { exhausted: false, overage: true, remaining: -1, overageRemaining: 100, resetAt: null };

function facts(overrides: Partial<PrFacts> = {}): PrFacts {
  return { draft: false, labels: [], reviews: [], failedOnHead: false, finalizedAt: ago(60), copilotRequestedAt: null, ...overrides };
}

function run(overrides: Partial<PrFacts> = {}, quota: Quota | null = null) {
  return shouldReview(facts(overrides), NOW, rules, quota);
}

 describe('fallback reviewer', () => {
  it('never reviews again after the app reviewed, even on an older head', () => {
    // PrFacts deliberately has no head: a marked review of any commit counts.
    assert.deepEqual(run({ reviews: [{ login: rules.appLogin, body: `${LOVABLE_MARK} head=older -->` }], labels: [RELAY_LABEL] }, exhausted), {
      review: false,
      reason: 'already reviewed by the app',
    });
  });

  it('counts a marked review by a trusted relay author', () => {
    assert.deepEqual(run({ reviews: [{ login: 'svassaux', body: `${LOVABLE_MARK} head=older -->` }], labels: [RELAY_LABEL] }, exhausted), {
      review: false,
      reason: 'already reviewed by the app',
    });
    assert.equal(run({ reviews: [{ login: 'svassaux', body: 'Review interrupted' }] }).review, true);
  });

  it('counts the mark only while the relay author is trusted', () => {
    const pr = facts({ reviews: [{ login: 'another-relay', body: LOVABLE_MARK }], labels: [RELAY_LABEL] });
    assert.deepEqual(shouldReview(pr, NOW, { ...rules, trustedRelayAuthors: ['another-relay'] }, exhausted), {
      review: false,
      reason: 'already reviewed by the app',
    });
    assert.deepEqual(shouldReview(pr, NOW, rules, exhausted), {
      review: true,
      why: 'the merge gate handed the review over (Copilot could not review)',
    });
  });

  it('does not retry a failed head even when handed over with exhausted quota', () => {
    assert.deepEqual(run({ failedOnHead: true, labels: [RELAY_LABEL] }, exhausted), {
      review: false,
      reason: 'the relay already failed on this head',
    });
    assert.equal(run({ failedOnHead: false, labels: [RELAY_LABEL] }, exhausted).review, true);
  });

  it('checks existing reviews before a failure on the head', () => {
    assert.deepEqual(run({ failedOnHead: true, reviews: [{ login: rules.appLogin, body: LOVABLE_MARK }] }), {
      review: false,
      reason: 'already reviewed by the app',
    });
    assert.deepEqual(run({ failedOnHead: true, reviews: [{ login: COPILOT_LOGIN, body: 'Reviewed' }] }), {
      review: false,
      reason: 'Copilot already reviewed',
    });
    assert.deepEqual(run({ failedOnHead: true }), {
      review: false,
      reason: 'the relay already failed on this head',
    });
  });

  for (const login of [COPILOT_LOGIN, `${COPILOT_LOGIN}[bot]`, 'Copilot']) {
    it(`does not replace an existing review by ${login}`, () => {
      assert.deepEqual(run({ reviews: [{ login, body: 'Reviewed' }], labels: [RELAY_LABEL] }, exhausted), {
        review: false,
        reason: 'Copilot already reviewed',
      });
    });
  }

  it('leaves a draft without the merge-gate label alone', () => {
    assert.equal(run({ draft: true, labels: [RELAY_LABEL] }, exhausted).review, false);
  });

  it('reviews a draft handed over with both labels', () => {
    assert.deepEqual(run({ draft: true, labels: [LABEL, RELAY_LABEL], finalizedAt: null }), {
      review: true,
      why: 'the merge gate handed the review over (Copilot could not review)',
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
