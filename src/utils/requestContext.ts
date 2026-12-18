import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Per-request context so a log line written anywhere during a request (service code included)
 * carries that request's ID. Event-emitter and stream callbacks (body parsing, "finish") do not
 * inherit it, so code running there must pass the ID explicitly; the HTTP edge restores the
 * context after body parsing (restoreRequestContext).
 */
const storage = new AsyncLocalStorage<{ requestId: string }>();

export function runWithRequestId<T>(requestId: string, fn: () => T): T {
  return storage.run({ requestId }, fn);
}

export function currentRequestId(): string | undefined {
  return storage.getStore()?.requestId;
}
