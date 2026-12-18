/**
 * The instance's lifecycle. It starts as "starting" and only server.ts moves it on:
 * starting -> ready (once, after every dependency answered) -> draining (shutdown, final).
 * Tests that import the app directly call setStateForTests("ready").
 */
export type LifecycleState = "starting" | "ready" | "draining";

let state: LifecycleState = "starting";

export function getState(): LifecycleState {
  return state;
}

/** starting -> ready only. Returns false (and changes nothing) once shutdown has begun. */
export function markReady(): boolean {
  if (state !== "starting") return false;
  state = "ready";
  return true;
}

/** Final: nothing leaves "draining". */
export function markDraining(): void {
  state = "draining";
}

/** Test fixtures only. Production code must use markReady / markDraining. */
export function setStateForTests(next: LifecycleState): void {
  state = next;
}
