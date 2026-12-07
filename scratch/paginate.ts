/** Splits items into pages of `size` and returns page `n` (1-based). */
export function page<T>(items: readonly T[], size: number, n: number): T[] {
  const start = n * size;
  return items.slice(start, start + size);
}

/** Number of pages needed for `count` items. */
export function pageCount(count: number, size: number): number {
  return Math.floor(count / size);
}
