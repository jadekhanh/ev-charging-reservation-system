// Infra-free: request IDs, access logs, route templates, context isolation, sanitized logging and
// canary leakage, on small Express apps built from the real middleware. Synthetic values only.
import express, { Router } from "express";
import http from "http";
import { AddressInfo } from "net";
import request from "supertest";
import { createAccessLog, markMount } from "../../src/middleware/accessLog.middleware";
import { errorHandler } from "../../src/middleware/error.middleware";
import { notFoundHandler } from "../../src/middleware/notFound.middleware";
import { requestId, restoreRequestContext } from "../../src/middleware/requestId.middleware";
import { notificationProvider } from "../../src/modules/notifications/notification.provider";
import { parseTrustProxy } from "../../src/config/productionConfig";
import { errorFields, logger, sanitizeFields } from "../../src/utils/logger";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
let lines: string[] = [];

beforeEach(() => {
  lines = [];
  const capture = (line: unknown) => void lines.push(String(line));
  jest.spyOn(console, "log").mockImplementation(capture);
  jest.spyOn(console, "error").mockImplementation(capture);
});
afterEach(() => jest.restoreAllMocks());

const logs = () => lines.map((l) => JSON.parse(l) as Record<string, unknown>);

function buildApp(setup: (app: express.Express) => void) {
  const app = express();
  app.use(requestId);
  app.use(createAccessLog({ enabled: true }));
  app.use(express.json({ limit: "100kb" }));
  app.use(restoreRequestContext);
  setup(app);
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}

describe("logger allow-listing", () => {
  it("drops unknown fields and replaces unknown events", () => {
    logger.info("not-an-event" as never, { password: "S3CRET", authorization: "Bearer x", url: "/a?token=1" });
    const [entry] = logs();
    expect(entry.event).toBe("unknown_event");
    expect(Object.keys(entry).sort()).toEqual(["event", "level", "ts"]);
  });

  it("checks field values, not only names", () => {
    const bad = sanitizeFields({
      requestId: "abc\nINJECTED",
      method: "GET\r\nX: y",
      route: "/api/users/secret@example.com?token=1",
      status: "200",
      durationMs: -1,
      count: 1.5,
      reason: "my-secret-reason",
      label: "database password is hunter2",
      errorName: "AKIAIOSFODNN7EXAMPLE",
      errorCode: "hunter2",
      errorAt: "src/../../etc/passwd:1",
    });
    expect(bad).toEqual({ method: "OTHER", route: "unmatched", errorName: "UnknownError" });
  });

  it("accepts the controlled values", () => {
    const id = "123e4567-e89b-42d3-a456-426614174000";
    expect(
      sanitizeFields({
        requestId: id, method: "POST", route: "/api/reservations/:id", status: 404, durationMs: 12, count: 3,
        reason: "SIGTERM", label: "Payment", errorName: "PrismaClientKnownRequestError", errorCode: "P2002",
      }),
    ).toMatchObject({ requestId: id, method: "POST", route: "/api/reservations/:id", status: 404, reason: "SIGTERM", errorCode: "P2002" });
  });

  it("emits one single-line JSON object even for hostile values", () => {
    logger.warn("request", { route: "/x\n{\"level\":\"error\"}", method: "GET" });
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain("\n");
    expect(JSON.parse(lines[0]).route).toBe("unmatched");
  });
});

describe("errorFields", () => {
  it("never carries the message, and reduces name, code and stack to known values", () => {
    const error = Object.assign(new Error("connect postgresql://u:SECRETPW@h/db failed"), {
      name: "SECRET_NAME",
      code: "SECRET_CODE",
      stack: `Error: SECRETPW\n    at f (/Users/x/SECRETPW/src/fake.ts:1:1)\n    at g (${process.cwd()}/src/SECRETPW/none.ts:3:4)`,
    });
    const out = sanitizeFields(errorFields(error));
    expect(out).toEqual({ errorName: "UnknownError" });
    expect(JSON.stringify(out)).not.toContain("SECRET");
  });

  it("reports a verified project source location", () => {
    let thrown: unknown;
    try {
      parseTrustProxy("SECRETPW"); // throws from inside src/
    } catch (error) {
      thrown = error;
    }
    const out = sanitizeFields(errorFields(thrown));
    expect(out.errorName).toBe("Error");
    expect(out.errorAt).toMatch(/^src\/config\/productionConfig\.ts:\d+$/);
    expect(JSON.stringify(out)).not.toContain("SECRETPW");
  });

  it("survives throwing getters and non-objects", () => {
    const hostile = Object.defineProperty({}, "name", { get: () => { throw new Error("boom"); } });
    expect(() => errorFields(hostile)).not.toThrow();
    expect(sanitizeFields(errorFields("a string with SECRETPW"))).toEqual({ errorName: "UnknownError" });
  });
});

describe("request IDs", () => {
  it("generates a fresh server-side ID per request and never uses a client-supplied one", async () => {
    const app = buildApp((a) => a.get("/ping", (_req, res) => void res.json({ ok: true })));
    const hostile = "client-chosen-id";
    const first = await request(app).get("/ping").set("X-Request-Id", hostile);
    const second = await request(app).get("/ping").set("X-Request-Id", "abcdef123456");
    expect(first.headers["x-request-id"]).toMatch(UUID);
    expect(second.headers["x-request-id"]).toMatch(UUID);
    expect(first.headers["x-request-id"]).not.toBe(second.headers["x-request-id"]);
    expect(lines.join("\n")).not.toContain("client-chosen-id");
    expect(lines.join("\n")).not.toContain("abcdef123456");
    expect(JSON.stringify(logs())).not.toContain("clientRequestId");
  });

  it("sets the header on 404, 500 and body-limit errors too", async () => {
    const app = buildApp((a) => a.get("/boom", () => { throw new Error("x"); }));
    for (const res of [
      await request(app).get("/nope"),
      await request(app).get("/boom"),
      await request(app).post("/x").set("Content-Type", "application/json").send("{bad"),
    ]) expect(res.headers["x-request-id"]).toMatch(UUID);
  });
});

describe("access log", () => {
  it("logs exactly one line per request with a template, never the raw URL", async () => {
    const app = buildApp((a) => {
      const r = Router();
      r.get("/:id", (_req, res) => void res.json({ ok: true }));
      a.use("/api/things", markMount("/api/things"), r);
    });
    const res = await request(app).get("/api/things/SECRET-ID-123?token=SECRETTOKEN");
    expect(lines).toHaveLength(1);
    const [entry] = logs();
    expect(entry).toMatchObject({ event: "request", level: "info", method: "GET", route: "/api/things/:id", status: 200 });
    expect(entry.requestId).toBe(res.headers["x-request-id"]);
    expect(typeof entry.durationMs).toBe("number");
    expect(lines[0]).not.toContain("SECRET");
  });

  it("uses a safe fallback for unmatched routes and a template for nested, parameterized routers", async () => {
    const app = buildApp((a) => {
      const inner = Router();
      inner.get("/leaf/:leafId", (_req, res) => void res.json({ ok: true }));
      const outer = Router();
      outer.use("/inner", inner);
      a.use("/api/org/:orgId", markMount("/api/org/:orgId"), outer);
    });
    await request(app).get("/api/org/ORG-SECRET/inner/leaf/LEAF-SECRET");
    await request(app).get("/totally/unknown/SECRET-PATH?token=SECRETTOKEN");
    const [nested, unmatched] = logs();
    expect(nested.route).toBe("/api/org/:orgId/leaf/:leafId"); // safe, template only (nested prefix not expanded)
    expect(unmatched).toMatchObject({ route: "unmatched", status: 404, level: "warn" });
    expect(lines.join("\n")).not.toContain("SECRET");
  });

  it("logs 5xx at error level and skips health probes", async () => {
    const app = buildApp((a) => a.get("/healthz", (_req, res) => void res.json({ ok: true })));
    await request(app).get("/healthz");
    expect(lines).toHaveLength(0);
    const failing = buildApp((a) => a.get("/boom", () => { throw new Error("SECRET message"); }));
    await request(failing).get("/boom");
    const entries = logs();
    expect(entries.map((e) => e.event).sort()).toEqual(["request", "unhandled_error"]);
    expect(entries.find((e) => e.event === "request")).toMatchObject({ level: "error", status: 500 });
    expect(lines.join("\n")).not.toContain("SECRET");
  });

  it("logs an aborted request once, as request_aborted without a status", async () => {
    let started!: () => void;
    const handlerStarted = new Promise<void>((resolve) => (started = resolve));
    const app = buildApp((a) =>
      a.get("/slow", (_req, res) => {
        started();
        setTimeout(() => res.json({ late: true }), 300);
      }),
    );
    const server = app.listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const { port } = server.address() as AddressInfo;
    const req = http.get({ host: "127.0.0.1", port, path: "/slow", agent: false });
    req.on("error", () => undefined);
    await handlerStarted;
    req.destroy();
    await new Promise((r) => setTimeout(r, 600)); // the handler answers a closed socket later
    await new Promise((r) => server.close(r));
    const entries = logs().filter((e) => e.event === "request" || e.event === "request_aborted");
    expect(entries).toHaveLength(1);
    expect(entries[0].event).toBe("request_aborted");
    expect(entries[0].status).toBeUndefined();
  });
});

describe("request context isolation", () => {
  it("keeps each request's ID across body parsing, timers, error paths and finish callbacks", async () => {
    const app = buildApp((a) => {
      a.post("/work/:n", async (req, res) => {
        await new Promise((r) => setTimeout(r, 5 + Math.floor(Math.random() * 40)));
        logger.info("job_summary", { label: "Payment", count: Number(req.params.n) }); // id from context
        if (Number(req.params.n) % 3 === 0) throw new Error("fail");
        res.json({ ok: true });
      });
    });
    const results = await Promise.all(
      Array.from({ length: 30 }, (_v, n) =>
        request(app).post(`/work/${n}`).send({ n }).then((res) => ({ n, id: res.headers["x-request-id"] as string })),
      ),
    );
    const entries = logs();
    expect(new Set(results.map((r) => r.id)).size).toBe(30);
    for (const { n, id } of results) {
      const mine = entries.filter((e) => e.requestId === id);
      const events = mine.map((e) => e.event).sort();
      const expected = n % 3 === 0 ? ["job_summary", "request", "unhandled_error"] : ["job_summary", "request"];
      expect(events).toEqual(expected);
      expect(mine.find((e) => e.event === "job_summary")?.count).toBe(n); // not another request's context
    }
  });
});

describe("body limit and unknown routes", () => {
  it("answers 413 for an oversized body and 400 for malformed JSON, with fixed messages", async () => {
    const app = buildApp((a) => a.post("/echo", (req, res) => void res.json(req.body)));
    const big = await request(app).post("/echo").set("Content-Type", "application/json")
      .send(JSON.stringify({ pad: "SECRETBODY".repeat(20_000) }));
    expect(big.status).toBe(413);
    expect(big.body).toEqual({ success: false, message: "Request body too large" });
    expect(big.headers["x-request-id"]).toMatch(UUID);

    const bad = await request(app).post("/echo").set("Content-Type", "application/json").send('{"password":"SECRETBODY"');
    expect(bad.status).toBe(400);
    expect(bad.body).toEqual({ success: false, message: "Invalid JSON" });
    expect(JSON.stringify(bad.body) + lines.join("\n")).not.toContain("SECRETBODY");
  });

  it("answers unknown routes with a fixed message that never echoes the path or query", async () => {
    const app = buildApp(() => undefined);
    const res = await request(app).get("/api/secret-path?token=SECRETTOKEN");
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ success: false, message: "Route not found" });
  });
});

describe("canary leakage", () => {
  const CANARIES = ["CANARY_PASSWORD", "CANARY_BEARER", "CANARY_COOKIE", "CANARY_QUERY", "CANARY_CLIENTID",
    "CANARY_HEADER", "CANARY_PATH", "CANARY_ERRMSG", "CANARY_ERRPROP", "CANARY_URLPW", "CANARY_EMAIL",
    "CANARY_SUBJECT", "CANARY_MAILBODY", "CANARY_STACK"];

  it("never writes canaries from requests, errors or mock notifications to the logs or responses", async () => {
    const app = buildApp((a) => {
      a.post("/api/auth/login", () => {
        const error = Object.assign(new Error("CANARY_ERRMSG postgresql://u:CANARY_URLPW@db/x"), {
          name: "CANARY_ERRPROP",
          code: "CANARY_ERRPROP",
          type: "CANARY_ERRPROP",
          body: "CANARY_PASSWORD",
          meta: { target: "CANARY_ERRPROP" },
          stack: "Error: CANARY_STACK\n    at x (CANARY_STACK)",
        });
        throw error;
      });
      a.get("/api/notify", async (_req, res) => {
        await notificationProvider.sendEmail({
          notificationId: "CANARY_ID",
          to: "CANARY_EMAIL@example.com",
          subject: "CANARY_SUBJECT",
          body: "CANARY_MAILBODY",
        });
        res.json({ ok: true });
      });
    });
    const responses = [
      await request(app).post("/api/auth/login?token=CANARY_QUERY")
        .set("Authorization", "Bearer CANARY_BEARER")
        .set("Cookie", "session=CANARY_COOKIE")
        .set("X-Request-Id", "CANARY_CLIENTID")
        .set("X-Custom", "CANARY_HEADER")
        .send({ email: "CANARY_EMAIL@example.com", password: "CANARY_PASSWORD" }),
      await request(app).get("/api/CANARY_PATH/x?token=CANARY_QUERY").set("Authorization", "Bearer CANARY_BEARER"),
      await request(app).get("/api/notify"),
    ];
    const everything = lines.join("\n") + JSON.stringify(responses.map((r) => [r.body, r.headers]));
    for (const canary of CANARIES) expect(everything).not.toContain(canary);
    expect(lines.length).toBeGreaterThan(0); // logging happened; it just carried nothing sensitive
  });
});
