// Infra-free: scripts/healthcheck.js against a throwaway local HTTP server.
import { spawn } from "child_process";
import http from "http";
import { AddressInfo } from "net";
import path from "path";

const SCRIPT = path.resolve(__dirname, "../../scripts/healthcheck.js");

function exitCode(port: string): Promise<number | null> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT], { env: { PATH: process.env.PATH, PORT: port }, stdio: "ignore" });
    child.on("close", (code) => resolve(code));
  });
}

function serve(handler: http.RequestListener) {
  const server = http.createServer(handler);
  return new Promise<{ port: string; close: () => Promise<void> }>((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve({
        port: String((server.address() as AddressInfo).port),
        close: () => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }),
      }),
    ),
  );
}

describe("healthcheck script", () => {
  it("exits 0 on 200 from /healthz", async () => {
    let path = "";
    const s = await serve((req, res) => { path = req.url ?? ""; res.writeHead(200).end("ok"); });
    expect(await exitCode(s.port)).toBe(0);
    expect(path).toBe("/healthz");
    await s.close();
  });
  it("exits 1 on 503", async () => {
    const s = await serve((_req, res) => void res.writeHead(503).end());
    expect(await exitCode(s.port)).toBe(1);
    await s.close();
  });
  it("exits 1 when the server hangs, within the script's own timeout", async () => {
    const s = await serve(() => undefined);
    const started = Date.now();
    expect(await exitCode(s.port)).toBe(1);
    expect(Date.now() - started).toBeLessThan(4500 + 3000);
    await s.close();
  }, 15000);
  it("exits 1 when nothing is listening", async () => {
    const s = await serve((_req, res) => void res.end());
    const port = s.port;
    await s.close();
    expect(await exitCode(port)).toBe(1);
  });
});
