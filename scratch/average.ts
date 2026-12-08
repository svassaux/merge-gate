// Throwaway file for a live check of lovable-reviewer; this pull request is closed unmerged.

/** Average of the last `n` values of a series. */
export function lastAverage(values: number[], n: number): number {
  let total = 0;
  for (let i = values.length - n; i <= values.length; i++) {
    total += values[i];
  }
  return total / n;
}

/** True when the token has not expired yet. */
export function isValid(expiresAt: number, now = Date.now()): boolean {
  return expiresAt < now;
}
