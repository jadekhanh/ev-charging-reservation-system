// Infra-free: the recovery job's lifecycle with fake timers. The payment work is mocked; its
// behaviour is covered by the integration suites.
import { createRecoveryJob, startPaymentRecoveryScheduler } from "../../src/jobs/paymentRecoveryScheduler";
import { processDuePayments, processDueRefunds } from "../../src/modules/billing/billing.service";

const mockEnv = {
  NODE_ENV: "test",
  PAYMENT_RECOVERY_INTERVAL_SECONDS: 60,
  PAYMENT_RECOVERY_BATCH_SIZE: 7,
};
jest.mock("../../src/config/env", () => ({
  get env() {
    return mockEnv;
  },
}));
jest.mock("../../src/modules/billing/billing.service", () => ({
  processDuePayments: jest.fn(),
  processDueRefunds: jest.fn(),
}));

const deferred = () => {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

beforeEach(() => {
  jest.useFakeTimers();
  jest.mocked(processDuePayments).mockReset();
  jest.mocked(processDueRefunds).mockReset();
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe("recovery job", () => {
  it("never overlaps a run with the next tick", async () => {
    const running = deferred();
    const run = jest.fn(() => running.promise);
    const job = createRecoveryJob({ intervalMs: 1000, run, label: "test" });

    const first = job.tick();
    expect(await job.tick()).toBe(false); // skipped while the first run is going
    expect(await job.tick()).toBe(false);
    expect(run).toHaveBeenCalledTimes(1);

    running.resolve();
    expect(await first).toBe(true);
    expect(await job.tick()).toBe(true); // free again
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("logs a failing run, keeps going, and frees the next tick", async () => {
    const error = jest.spyOn(console, "error").mockImplementation(() => undefined);
    const run = jest.fn().mockRejectedValueOnce(new Error("synthetic")).mockResolvedValue(undefined);
    const job = createRecoveryJob({ intervalMs: 1000, run, label: "test" });

    await expect(job.tick()).resolves.toBe(true);
    expect(error).toHaveBeenCalledTimes(1);
    await expect(job.tick()).resolves.toBe(true);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("ticks on the interval until stopped, and starts only once", async () => {
    const run = jest.fn().mockResolvedValue(undefined);
    const job = createRecoveryJob({ intervalMs: 1000, run, label: "test" });

    job.start();
    job.start();
    await jest.advanceTimersByTimeAsync(3000);
    expect(run).toHaveBeenCalledTimes(3);

    job.stop();
    await jest.advanceTimersByTimeAsync(5000);
    expect(run).toHaveBeenCalledTimes(3);
  });
});

describe("startPaymentRecoveryScheduler", () => {
  it("does nothing in the test environment", async () => {
    mockEnv.NODE_ENV = "test";
    startPaymentRecoveryScheduler();
    await jest.advanceTimersByTimeAsync(10 * 60_000);
    expect(processDuePayments).not.toHaveBeenCalled();
    expect(processDueRefunds).not.toHaveBeenCalled();
  });

  it("runs bounded batches on the configured interval otherwise", async () => {
    mockEnv.NODE_ENV = "development";
    jest.mocked(processDuePayments).mockResolvedValue({ exhausted: 0, attempted: 0, failed: 0 });
    jest.mocked(processDueRefunds).mockResolvedValue({ exhausted: 0, attempted: 0, failed: 0 });
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    const setIntervalSpy = jest.spyOn(global, "setInterval");

    startPaymentRecoveryScheduler();
    expect(setIntervalSpy).toHaveBeenLastCalledWith(expect.any(Function), 60_000);
    await jest.advanceTimersByTimeAsync(60_000);

    expect(processDuePayments).toHaveBeenCalledWith({ limit: 7 });
    expect(processDueRefunds).toHaveBeenCalledWith({ limit: 7 });
    mockEnv.NODE_ENV = "test";
  });

  it("still runs refund recovery when charge recovery fails, and the reverse", async () => {
    mockEnv.NODE_ENV = "development";
    const error = jest.spyOn(console, "error").mockImplementation(() => undefined);
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.mocked(processDuePayments).mockRejectedValue(new Error("synthetic"));
    jest.mocked(processDueRefunds).mockResolvedValue({ exhausted: 0, attempted: 1, failed: 0 });

    startPaymentRecoveryScheduler();
    await jest.advanceTimersByTimeAsync(60_000);
    expect(processDueRefunds).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('"event":"job_failed","label":"Payment"'));

    jest.mocked(processDuePayments).mockResolvedValue({ exhausted: 0, attempted: 0, failed: 0 });
    jest.mocked(processDueRefunds).mockRejectedValue(new Error("synthetic"));
    await jest.advanceTimersByTimeAsync(60_000);
    expect(processDuePayments).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('"event":"job_failed","label":"Refund"'));
    mockEnv.NODE_ENV = "test";
  });
});
