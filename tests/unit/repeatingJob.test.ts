// Infra-free: stop() prevents new ticks and waits for the run in progress.
import { createRecoveryJob } from "../../src/jobs/repeatingJob";

describe("repeating job stop()", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it("awaits the run in progress and starts no further tick", async () => {
    let finish!: () => void;
    const run = jest.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    const job = createRecoveryJob({ intervalMs: 1000, run, label: "test" });
    job.start();
    await jest.advanceTimersByTimeAsync(1000);
    expect(run).toHaveBeenCalledTimes(1);

    let stopped = false;
    const stopping = job.stop().then(() => (stopped = true));
    await Promise.resolve();
    expect(stopped).toBe(false); // the run is still going
    await jest.advanceTimersByTimeAsync(5000);
    expect(run).toHaveBeenCalledTimes(1); // no new tick after stop()
    finish();
    await stopping;
    expect(stopped).toBe(true);
    expect(await job.tick()).toBe(false);
  });

  it("stop() resolves at once when idle, and the job cannot be restarted", async () => {
    const run = jest.fn().mockResolvedValue(undefined);
    const job = createRecoveryJob({ intervalMs: 1000, run, label: "test" });
    job.start();
    await job.stop();
    job.start();
    await jest.advanceTimersByTimeAsync(5000);
    expect(run).not.toHaveBeenCalled();
  });
});
