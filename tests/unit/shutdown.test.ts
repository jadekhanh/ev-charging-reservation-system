// Infra-free: shutdown ordering, idempotency, deadline and exit codes with injected fakes.
import { createShutdown } from "../../src/lifecycle/shutdown";

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => (resolve = res));
  return { promise, resolve };
};

function setup(overrides: Partial<Parameters<typeof createShutdown>[0]> = {}) {
  const events: string[] = [];
  const exit = jest.fn((code: number) => void events.push(`exit:${code}`));
  const deps = {
    beginDraining: () => void events.push("draining"),
    stopJobs: async () => void events.push("jobs"),
    closeServer: async () => void events.push("server"),
    forceCloseConnections: () => void events.push("force"),
    cleanups: [async () => void events.push("redis"), async () => void events.push("prisma")],
    timeoutMs: 5000,
    exit,
    log: () => undefined,
    ...overrides,
  };
  return { shutdown: createShutdown(deps), events, exit };
}

describe("graceful shutdown", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it("drains first, closes Redis and Prisma only after jobs and server finish, then exits 0", async () => {
    const jobs = deferred();
    const server = deferred();
    const { shutdown, events, exit } = setup({
      stopJobs: () => jobs.promise.then(() => void events.push("jobs")),
      closeServer: () => server.promise.then(() => void events.push("server")),
    });
    const done = shutdown.run("SIGTERM");
    await Promise.resolve();
    expect(events).toEqual(["draining"]);
    jobs.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(events).not.toContain("redis"); // the server is still draining
    server.resolve();
    await done;
    expect(events).toEqual(["draining", "jobs", "server", "redis", "prisma", "exit:0"]);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it("is idempotent: a second signal changes nothing", async () => {
    const { shutdown, events, exit } = setup();
    const first = shutdown.run("SIGTERM");
    const second = shutdown.run("SIGINT");
    await Promise.all([first, second]);
    expect(events.filter((e) => e === "draining")).toHaveLength(1);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it("exits 1 when cleanup or draining fails", async () => {
    const a = setup({ cleanups: [async () => { throw new Error("x"); }, async () => undefined] });
    await a.shutdown.run("SIGTERM");
    expect(a.exit).toHaveBeenCalledWith(1);
    const b = setup({ closeServer: async () => { throw new Error("x"); } });
    await b.shutdown.run("SIGTERM");
    expect(b.exit).toHaveBeenCalledWith(1);
  });

  it("keeps the requested failure code for fatal errors", async () => {
    const { shutdown, exit } = setup();
    await shutdown.run("uncaughtException", 1);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("at the deadline closes connections and exits 1 exactly once", async () => {
    const never = new Promise<void>(() => undefined);
    const { shutdown, events, exit } = setup({ closeServer: () => never, timeoutMs: 3000 });
    void shutdown.run("SIGTERM");
    await jest.advanceTimersByTimeAsync(3000);
    expect(events).toContain("force");
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
    expect(events).not.toContain("redis");
  });
});
