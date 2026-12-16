// Infra-free: probes and readiness with fakes and fake timers.
import { createProbe, createReadiness } from "../../src/lifecycle/readiness";
import { getState, markDraining, markReady, setStateForTests } from "../../src/lifecycle/state";
import { LifecycleState } from "../../src/lifecycle/state";

const deferred = () => {
  let resolve!: () => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

describe("lifecycle state", () => {
  afterEach(() => setStateForTests("starting"));

  it("starts as starting, becomes ready once, and draining is final", () => {
    expect(getState()).toBe("starting");
    expect(markReady()).toBe(true);
    expect(getState()).toBe("ready");
    markDraining();
    expect(markReady()).toBe(false);
    expect(getState()).toBe("draining");
  });

  it("cannot become ready after shutdown began during startup", () => {
    markDraining();
    expect(markReady()).toBe(false);
    expect(getState()).toBe("draining");
  });
});

describe("createProbe", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it("runs one operation for concurrent probes and reports success", async () => {
    const op = deferred();
    const run = jest.fn(() => op.promise);
    const probe = createProbe(run, 1000);
    const results = [probe(), probe(), probe()];
    op.resolve();
    expect(await Promise.all(results)).toEqual([true, true, true]);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("reports failure on rejection and starts a fresh operation afterwards", async () => {
    const run = jest.fn().mockRejectedValueOnce(new Error("down")).mockResolvedValueOnce(undefined);
    const probe = createProbe(run, 1000);
    expect(await probe()).toBe(false);
    expect(await probe()).toBe(true);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("times out, and keeps single-flight until the operation actually settles", async () => {
    const op = deferred();
    const run = jest.fn(() => op.promise);
    const probe = createProbe(run, 1000);

    const first = probe();
    await jest.advanceTimersByTimeAsync(1000);
    expect(await first).toBe(false);

    // still hung: later probes fail at once and start nothing
    expect(await probe()).toBe(false);
    expect(await probe()).toBe(false);
    expect(run).toHaveBeenCalledTimes(1);

    op.resolve(); // the underlying operation settles; the guard is released
    await jest.advanceTimersByTimeAsync(0);
    const next = probe();
    expect(run).toHaveBeenCalledTimes(2);
    const op2 = run.mock.results[1].value as Promise<void>;
    void op2;
    await jest.advanceTimersByTimeAsync(1000);
    await next;
  });
});

describe("createReadiness", () => {
  const ok = () => Promise.resolve(true);

  it("is not ready, and runs no checks, unless the state is ready", async () => {
    const database = jest.fn(ok);
    const redis = jest.fn(ok);
    for (const state of ["starting", "draining"] as LifecycleState[]) {
      const result = await createReadiness({ getState: () => state, database, redis })();
      expect(result).toEqual({ ready: false, state });
    }
    expect(database).not.toHaveBeenCalled();
  });

  it("is ready only when both dependencies are ok", async () => {
    const getState = () => "ready" as LifecycleState;
    expect((await createReadiness({ getState, database: ok, redis: ok })()).ready).toBe(true);
    const down = await createReadiness({ getState, database: ok, redis: () => Promise.resolve(false) })();
    expect(down).toMatchObject({ ready: false, checks: { database: "ok", redis: "fail" } });
  });

  it("rechecks the lifecycle state after the asynchronous checks", async () => {
    let state: LifecycleState = "ready";
    const slow = deferred();
    const readiness = createReadiness({
      getState: () => state,
      database: async () => {
        await slow.promise;
        return true;
      },
      redis: ok,
    });
    const pending = readiness();
    state = "draining"; // shutdown begins while the checks run
    slow.resolve();
    expect(await pending).toMatchObject({ ready: false, state: "draining" });
  });
});
