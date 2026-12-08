/**
 * Bounded parallel map shared by the ops health sweep and the purge workflow (scaling J2/J3).
 *
 * - At most `limit` calls of `fn` run at once.
 * - Results come back in input order, not completion order.
 * - If any call throws, no new item is started; calls already in flight are allowed to settle
 *   (so no write is left half-done behind a retry), then the error of the lowest input index is
 *   rethrown. Items are started in input order, so that is the same error a sequential
 *   `for ... await` loop would have thrown first.
 */
export async function mapPool<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  const errors: Array<{ index: number; error: unknown }> = [];
  let next = 0;
  const workers = Array.from(
    { length: Math.min(Math.max(1, Math.floor(limit)), items.length) },
    async () => {
      while (errors.length === 0) {
        const i = next++;
        if (i >= items.length) return;
        try {
          out[i] = await fn(items[i] as T, i);
        } catch (error) {
          errors.push({ index: i, error });
        }
      }
    },
  );
  await Promise.all(workers);
  if (errors.length > 0) {
    errors.sort((a, b) => a.index - b.index);
    throw errors[0]!.error;
  }
  return out;
}
