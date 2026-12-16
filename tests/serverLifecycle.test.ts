import { spawn } from "child_process";
import net from "net";
import path from "path";
import request from "supertest";
import app from "../src/app";
import redis from "../src/config/redis";
import { setStateForTests } from "../src/lifecycle/state";

const ROOT = path.resolve(__dirname, "..");

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });
}

describe("probes", () => {
  afterEach(() => setStateForTests("ready"));

  it("/healthz is 200 in every lifecycle state", async () => {
    for (const state of ["starting", "ready", "draining"] as const) {
      setStateForTests(state);
      const res = await request(app).get("/healthz");
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ success: true, data: { status: "alive" } });
    }
  });

  it("/readyz is 200 when ready and both dependencies answer", async () => {
    const res = await request(app).get("/readyz");
    expect(res.status).toBe(200);
    expect(res.body.data.checks).toEqual({ database: "ok", redis: "ok" });
  });

  it("/readyz and the rest of the API are 503 while starting or draining", async () => {
    for (const state of ["starting", "draining"] as const) {
      setStateForTests(state);
      const ready = await request(app).get("/readyz");
      expect(ready.status).toBe(503);
      expect(ready.body.data.status).toBe(state);
      const other = await request(app).get("/api/auth/me");
      expect(other.status).toBe(503);
      expect(other.body).toEqual({ success: false, message: "Service unavailable" });
    }
  });

  it("/readyz is 503 and reports redis as failed when Redis is down", async () => {
    redis.destroy(); // tests/setup.ts tolerates an already closed client
    const res = await request(app).get("/readyz");
    expect(res.status).toBe(503);
    expect(res.body.data.checks).toEqual({ database: "ok", redis: "fail" });
  });
});

async function runServer(signal: NodeJS.Signals) {
  const port = await freePort();
  const child = spawn(process.execPath, ["-r", "ts-node/register/transpile-only", "src/server.ts"], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), NODE_ENV: "test" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));

  try {
    let ready = false;
    for (let i = 0; i < 100 && !ready; i++) {
      try {
        ready = (await fetch(`http://127.0.0.1:${port}/readyz`)).status === 200;
      } catch {
        // not listening yet
      }
      if (!ready) await new Promise((r) => setTimeout(r, 300));
    }
    expect(ready).toBe(true);

    child.kill(signal);
    const code = await exited;
    return { code, output };
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
  }
}

describe("server process", () => {
  it("becomes ready, then drains and exits 0 on SIGTERM", async () => {
    const { code, output } = await runServer("SIGTERM");
    expect(code).toBe(0);
    expect(output).toContain('"event":"shutdown_started"');
    expect(output).toContain('"reason":"SIGTERM"');
  }, 60000);

  it("drains and exits 0 on SIGINT", async () => {
    const { code, output } = await runServer("SIGINT");
    expect(code).toBe(0);
    expect(output).toContain('"event":"shutdown_started"');
    expect(output).toContain('"reason":"SIGINT"');
  }, 60000);
});
