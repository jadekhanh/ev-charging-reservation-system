// Infra-free: a test-only HTTP server on a loopback port and a controlled in-flight request.
// Shutdown must wait for the request before closing any dependency.
import http from "http";
import { AddressInfo } from "net";
import { closeHttpServer } from "../../src/lifecycle/httpDrain";
import { createShutdown } from "../../src/lifecycle/shutdown";

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => (resolve = res));
  return { promise, resolve };
};

it("waits for an in-flight request to finish before closing dependencies", async () => {
  const events: string[] = [];
  const handlerStarted = deferred();
  const release = deferred();

  const server = http.createServer(async (_req, res) => {
    events.push("request:start");
    handlerStarted.resolve();
    await release.promise;
    events.push("request:finish");
    res.end("done");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  const exit = jest.fn((code: number) => void events.push(`exit:${code}`));
  const shutdown = createShutdown({
    beginDraining: () => void events.push("draining"),
    stopJobs: async () => undefined,
    closeServer: async () => {
      await closeHttpServer(server);
      events.push("server:closed");
    },
    forceCloseConnections: () => server.closeAllConnections(),
    cleanups: [async () => void events.push("redis"), async () => void events.push("prisma")],
    timeoutMs: 10000,
    exit,
    log: () => undefined,
  });

  const response = new Promise<string>((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, agent: false }, (res) => {
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve(body));
    }).on("error", reject);
  });
  await handlerStarted.promise;

  const done = shutdown.run("SIGTERM");
  // give shutdown real time to (wrongly) close dependencies while the request is still open
  await new Promise((r) => setTimeout(r, 600));
  expect(events).toEqual(["request:start", "draining"]);
  expect(exit).not.toHaveBeenCalled();

  // the listener is closed: no new connections are accepted
  await expect(
    new Promise((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, agent: false }, resolve).on("error", reject);
    }),
  ).rejects.toMatchObject({ code: "ECONNREFUSED" });

  release.resolve();
  expect(await response).toBe("done"); // the in-flight request completed normally
  await done;

  expect(events).toEqual([
    "request:start",
    "draining",
    "request:finish",
    "server:closed",
    "redis",
    "prisma",
    "exit:0",
  ]);
});
