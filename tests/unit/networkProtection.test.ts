// Infra-free: auth limiter behaviour, trust proxy keying and the Redis TLS scheme.
import express from "express";
import { createClient } from "redis";
import request from "supertest";
import { createAuthLimiter } from "../../src/middleware/rateLimiter.middleware";

function appWith(trustProxy: false | number, skipSuccessfulRequests: boolean) {
  const app = express();
  app.set("trust proxy", trustProxy);
  app.post("/login", createAuthLimiter({ limit: 2, windowMs: 60000, skipSuccessfulRequests }), (req, res) => {
    res.status(req.query.fail ? 401 : 200).json({ ok: !req.query.fail });
  });
  return app;
}

describe("auth limiter", () => {
  it("answers 429 with the JSON envelope once the limit is exceeded", async () => {
    const app = appWith(false, false);
    await request(app).post("/login");
    await request(app).post("/login");
    const res = await request(app).post("/login");
    expect(res.status).toBe(429);
    expect(res.body).toEqual({ success: false, message: "Too many attempts. Please try again later." });
  });

  it("counts only failures when successful requests are skipped", async () => {
    const app = appWith(false, true);
    for (let i = 0; i < 5; i++) expect((await request(app).post("/login")).status).toBe(200);
    await request(app).post("/login?fail=1");
    await request(app).post("/login?fail=1");
    expect((await request(app).post("/login?fail=1")).status).toBe(429);
  });

  it("ignores X-Forwarded-For when trust proxy is off", async () => {
    jest.spyOn(console, "error").mockImplementation(() => undefined); // library validation notice
    const app = appWith(false, false);
    await request(app).post("/login").set("X-Forwarded-For", "1.1.1.1");
    await request(app).post("/login").set("X-Forwarded-For", "2.2.2.2");
    const res = await request(app).post("/login").set("X-Forwarded-For", "3.3.3.3");
    expect(res.status).toBe(429); // spoofed header values did not change the key
  });

  it("keys on the proxy-supplied address when one hop is trusted", async () => {
    const app = appWith(1, false);
    await request(app).post("/login").set("X-Forwarded-For", "1.1.1.1");
    await request(app).post("/login").set("X-Forwarded-For", "1.1.1.1");
    expect((await request(app).post("/login").set("X-Forwarded-For", "1.1.1.1")).status).toBe(429);
    expect((await request(app).post("/login").set("X-Forwarded-For", "9.9.9.9")).status).toBe(200);
  });
});

describe("redis client options", () => {
  it("enables TLS for rediss:// and not for redis://", () => {
    // client.options is populated from the URL without connecting
    const tls = (url: string) => createClient({ url }).options?.socket?.tls;
    expect(tls("rediss://cache.internal:6380")).toBe(true);
    expect(tls("redis://cache.internal:6379")).toBe(false);
  });
});
