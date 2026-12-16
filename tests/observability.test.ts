// Targeted integration test: the real app with access logging explicitly enabled for this file
// only (ACCESS_LOG=true; it is off in tests otherwise). Verifies correlation, templates, CORS, body errors and limiter order end to end.
import { UserRole } from "@prisma/client";
import jwt from "jsonwebtoken";
import request from "supertest";
import app from "../src/app";
import { env } from "../src/config/env";
import prisma from "../src/config/prisma";
import { resetState } from "./support/resetState";


const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const USER_ID = "obs-customer-id";
const token = () => jwt.sign({ userId: USER_ID, role: UserRole.CUSTOMER }, env.JWT_SECRET, { expiresIn: "1d" });

let lines: string[] = [];
const logs = () =>
  lines.flatMap((l) => {
    try {
      return [JSON.parse(l) as Record<string, unknown>];
    } catch {
      return [];
    }
  });

beforeAll(async () => {
  process.env.ACCESS_LOG = "true";
  await resetState({ redis: false });
  await prisma.user.create({
    data: { id: USER_ID, email: "obs@test.com", passwordHash: "x", role: UserRole.CUSTOMER },
  });
});
afterAll(() => {
  delete process.env.ACCESS_LOG;
});
beforeEach(() => {
  lines = [];
  const capture = (line: unknown) => void lines.push(String(line));
  jest.spyOn(console, "log").mockImplementation(capture);
  jest.spyOn(console, "error").mockImplementation(capture);
});
afterEach(() => jest.restoreAllMocks());

describe("observability through the real app", () => {
  it("correlates a request ID with exactly one access line using a route template", async () => {
    const reservationId = "11111111-2222-4333-8444-555555555555";
    const res = await request(app)
      .get(`/api/reservations/${reservationId}?token=CANARY_QUERY`)
      .set("Authorization", `Bearer ${token()}`)
      .set("X-Request-Id", "CANARY_CLIENTID");
    const id = res.headers["x-request-id"];
    expect(id).toMatch(UUID);
    const mine = logs().filter((e) => e.requestId === id);
    expect(mine.filter((e) => e.event === "request")).toHaveLength(1);
    expect(mine.find((e) => e.event === "request")).toMatchObject({
      method: "GET",
      route: "/api/reservations/:id",
      status: res.status,
    });
    const text = lines.join("\n");
    for (const canary of [reservationId, "CANARY_QUERY", "CANARY_CLIENTID", token()]) {
      expect(text).not.toContain(canary);
    }
  });

  it("gives concurrent requests distinct IDs and one access line each", async () => {
    const responses = await Promise.all(
      Array.from({ length: 12 }, () => request(app).get("/api/auth/me").set("Authorization", `Bearer ${token()}`)),
    );
    const ids = responses.map((r) => r.headers["x-request-id"] as string);
    expect(new Set(ids).size).toBe(12);
    for (const id of ids) {
      expect(logs().filter((e) => e.requestId === id && e.event === "request")).toHaveLength(1);
    }
  });

  it("does not log the health probes", async () => {
    await request(app).get("/healthz");
    await request(app).get("/readyz");
    expect(logs().filter((e) => e.event === "request")).toHaveLength(0);
  });

  it("logs unmatched routes with a safe fallback and a fixed 404", async () => {
    const res = await request(app).get("/api/CANARY_PATH?token=CANARY_QUERY");
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ success: false, message: "Route not found" });
    expect(logs().find((e) => e.event === "request")).toMatchObject({ route: "unmatched", status: 404 });
    expect(lines.join("\n")).not.toContain("CANARY");
  });

  it("answers an oversized body 413, malformed JSON 400 and an unsupported encoding 415", async () => {
    const big = await request(app)
      .post("/api/auth/login")
      .set("Content-Type", "application/json")
      .send(JSON.stringify({ email: "a@b.com", password: "CANARY_BODY".repeat(20_000) }));
    expect(big.status).toBe(413);
    expect(big.body).toEqual({ success: false, message: "Request body too large" });

    const bad = await request(app)
      .post("/api/auth/login")
      .set("Content-Type", "application/json")
      .send('{"password":"CANARY_BODY"');
    expect(bad.status).toBe(400);
    expect(bad.body).toEqual({ success: false, message: "Invalid JSON" });

    const encoded = await request(app)
      .post("/api/auth/login")
      .set("Content-Type", "application/json")
      .set("Content-Encoding", "x-unknown")
      .send(JSON.stringify({ email: "a@b.com", password: "CANARY_BODY" }));
    expect(encoded.status).toBe(415);
    expect(encoded.body).toEqual({ success: false, message: "Unsupported content encoding" });

    for (const res of [big, bad, encoded]) expect(res.headers["x-request-id"]).toMatch(UUID);
    expect(lines.join("\n") + JSON.stringify([big.body, bad.body, encoded.body])).not.toContain("CANARY_BODY");
  });

  it("applies the CORS allowlist, Vary and preflight in the test environment", async () => {
    const ok = await request(app).get("/api/stations").set("Origin", "http://localhost:3000");
    expect(ok.headers["access-control-allow-origin"]).toBe("http://localhost:3000");
    expect(ok.headers.vary).toMatch(/Origin/i);
    const denied = await request(app).get("/api/stations").set("Origin", "https://evil.example.com");
    expect(denied.headers["access-control-allow-origin"]).toBeUndefined();
    expect(denied.headers.vary).toMatch(/Origin/i);
    const pre = await request(app)
      .options("/api/auth/login")
      .set("Origin", "http://localhost:3000")
      .set("Access-Control-Request-Method", "POST");
    expect(pre.status).toBe(204);
    expect(pre.headers["access-control-allow-credentials"]).toBeUndefined();
  });

  it("serves the API docs outside production", async () => {
    const res = await request(app).get("/api-docs/");
    expect(res.status).toBe(200);
  });

  // last: it exhausts this file's in-memory global limiter
  it("throttles before the body is read: a limited request is 429, not 413", async () => {
    let limited = false;
    for (let i = 0; i < 150 && !limited; i++) {
      limited = (await request(app).get("/api/auth/me")).status === 429;
    }
    expect(limited).toBe(true);
    const res = await request(app)
      .post("/api/auth/login")
      .set("Content-Type", "application/json")
      .send(JSON.stringify({ pad: "x".repeat(200_000) }));
    expect(res.status).toBe(429);
  });
});
