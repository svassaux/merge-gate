import { COPILOT_LOGIN, LABEL, LOVABLE_MARK, type Quota } from './model.ts';

export const RELAY_LABEL = 'relay-review';

export interface PrFacts {
  draft: boolean;
  labels: readonly string[];
  reviews: readonly { login: string; body: string }[];
  failedOnHead: boolean;
  finalizedAt: Date | null;
  copilotRequestedAt: Date | null;
}

export interface Rules {
  appLogin: string;
  trustedRelayAuthors: string[];
  neverRequestedMin: number;
  requestedSilenceMin: number;
}

export type Decision = { review: true; why: string } | { review: false; reason: string };

export function shouldReview(pr: PrFacts, now: Date, rules: Rules, quota: Quota | null): Decision {
  if (pr.reviews.some((r) => (r.login === rules.appLogin || rules.trustedRelayAuthors.includes(r.login)) && r.body.startsWith(LOVABLE_MARK))) {
    return { review: false, reason: 'already reviewed by the app' };
  }
  if (pr.reviews.some((r) => [COPILOT_LOGIN, `${COPILOT_LOGIN}[bot]`, 'Copilot'].includes(r.login))) {
    return { review: false, reason: 'Copilot already reviewed' };
  }
  if (pr.failedOnHead) return { review: false, reason: 'the relay already failed on this head' };
  if (pr.draft && !pr.labels.includes(LABEL)) return { review: false, reason: 'waiting for the pull request to be finalized' };
  if (pr.labels.includes(RELAY_LABEL)) {
    return { review: true, why: 'the merge gate handed the review over (Copilot could not review)' };
  }
  if (pr.copilotRequestedAt) {
    const elapsed = (now.getTime() - pr.copilotRequestedAt.getTime()) / 60_000;
    if (elapsed >= rules.requestedSilenceMin) {
      return { review: true, why: `Copilot stayed silent ${Math.floor(elapsed)} min after being asked` };
    }
    return { review: false, reason: `waiting for Copilot to answer (${rules.requestedSilenceMin} min silence allowance)` };
  }
  // Asked and still inside its silence allowance, Copilot is answered, not replaced: its included reviews
  // may be spent and it still reviews (2026-12-11: both reviewed the same head). Spent quota hands over only
  // when nobody asked Copilot or when it stayed silent.
  if (quota && (quota.exhausted || quota.overage)) {
    return {
      review: true,
      why: quota.exhausted ? "Copilot's included reviews are spent" : "Copilot's included reviews are spent; only the paid overage is left",
    };
  }
  if (pr.finalizedAt) {
    const elapsed = (now.getTime() - pr.finalizedAt.getTime()) / 60_000;
    if (elapsed >= rules.neverRequestedMin) {
      return { review: true, why: `nobody asked Copilot ${Math.floor(elapsed)} min after the pull request was finalized (GitHub Actions is probably not running)` };
    }
    return { review: false, reason: `waiting for Copilot to be requested (${rules.neverRequestedMin} min after finalization)` };
  }
  return { review: false, reason: 'waiting for a finalization time or a Copilot request' };
}
