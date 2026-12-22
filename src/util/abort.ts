/** Wait for something that cannot be cancelled itself: an abort ends the wait at once, with the abort's own reason. */
export function unlessAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  const reason = () => (signal.reason instanceof Error ? signal.reason : new Error('cancelled'));
  if (signal.aborted) {
    p.catch(() => undefined);
    return Promise.reject(reason());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(reason());
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/** Look every so often until something is true, the time is up, or an abort. */
export async function waitFor(done: () => boolean, o: { signal: AbortSignal; timeoutMs: number; what: string; everyMs?: number }): Promise<void> {
  const until = Date.now() + o.timeoutMs;
  while (!done()) {
    if (Date.now() >= until) throw new Error(`${o.what}: not within ${Math.round(o.timeoutMs / 60_000)} min`);
    await unlessAborted(new Promise<void>((r) => setTimeout(r, o.everyMs ?? 1000).unref?.()), o.signal);
  }
}
