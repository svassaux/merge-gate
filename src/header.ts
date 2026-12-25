import { HEADER_CLOSE, HEADER_OPEN } from './model.ts';

/**
 * The gate's own block only: the opening mark, the quoted lines under it, the closing mark when nobody deleted it.
 * The alert must come first, so that a description quoting the marks keeps them.
 */
const HEADER = new RegExp(`^${HEADER_OPEN}\\r?\\n> \\[!(?:WARNING|NOTE)\\].*(?:\\r?\\n>.*)*(?:\\r?\\n${HEADER_CLOSE})?(?:\\r?\\n){0,2}`, 'gm');

/** `body` with `header` at its top, in place of the one it had; an empty `header` leaves the author's text alone. */
export function withHeader(body: string, header: string): string {
  const rest = body.replace(HEADER, '');
  return [header, rest].filter(Boolean).join('\n\n');
}
