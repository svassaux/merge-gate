import { HEADER_CLOSE, HEADER_OPEN } from './model.ts';

/**
 * The gate's own block only: the opening mark, the quoted lines under it, the closing mark when nobody deleted it.
 * The alert must come first, so that a description quoting the marks keeps them. A fenced code block, matched
 * first and to the end when nothing closes it, is the author's: an example of the header in it stays.
 */
const HEADER = new RegExp(`(^ {0,3}(\`{3,}(?![^\\n]*\`)|~{3,})[^\\n]*\\n[\\s\\S]*?(?:^ {0,3}\\2.*$|$(?![\\s\\S])))|^${HEADER_OPEN}\\r?\\n> \\[!(?:WARNING|NOTE)\\].*(?:\\r?\\n>.*)*(?:\\r?\\n${HEADER_CLOSE})?(?:\\r?\\n){0,2}`, 'gm');

/** `body` with `header` at its top, in place of the one it had; an empty `header` leaves the author's text alone. */
export function withHeader(body: string, header: string): string {
  const rest = body.replace(HEADER, (_, code?: string) => code ?? '');
  return [header, rest].filter(Boolean).join('\n\n');
}
