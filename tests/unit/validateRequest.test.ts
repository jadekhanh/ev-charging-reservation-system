// Infra-free: a throwaway Express app, no database or Redis. supertest closes its own server.
import express from "express";
import request from "supertest";
import { z } from "zod";
import { validateRequest } from "../../src/middleware/validateRequest.middleware";

const bodySchema = z.object({
  name: z.string().transform((value) => value.trim()),
  count: z.coerce.number().int(),
  startTime: z.coerce.date(),
  currency: z.string().default("USD"),
  nested: z.object({ kept: z.string() }).optional(),
});

const querySchema = z.object({ limit: z.coerce.number().int().default(10) });

/** An app whose handler records exactly what it receives after validation. */
function buildApp() {
  const received: { body?: any; query?: any } = {};
  const handler = jest.fn((req: express.Request, res: express.Response) => {
    received.body = req.body;
    received.query = req.query;
    res.status(200).json({ success: true });
  });
  const app = express();
  app.use(express.json());
  app.post("/body", validateRequest(bodySchema), handler);
  app.get("/query", validateRequest(querySchema, "query"), handler);
  return { app, handler, received };
}

const valid = { name: "  plug  ", count: "3", startTime: "2030-01-01T10:00:00.000Z" };

describe("validateRequest body", () => {
  it("removes unknown and nested fields", async () => {
    const { app, received } = buildApp();

    const response = await request(app)
      .post("/body")
      .send({
        ...valid,
        id: "injected",
        passwordHash: "injected",
        chargingSession: { create: { status: "COMPLETED" } },
        nested: { kept: "yes", extra: "injected" },
      });

    expect(response.status).toBe(200);
    expect(Object.keys(received.body).sort()).toEqual(
      ["count", "currency", "name", "nested", "startTime"],
    );
    expect(received.body.nested).toEqual({ kept: "yes" });
  });

  it("keeps coercions, transforms and defaults", async () => {
    const { app, received } = buildApp();

    await request(app).post("/body").send(valid);

    expect(received.body).toEqual({
      name: "plug",
      count: 3,
      startTime: new Date("2030-01-01T10:00:00.000Z"),
      currency: "USD",
    });
  });

  it.each([
    ["an invalid field", { ...valid, count: "many" }],
    ["no body", undefined],
    ["an array", []],
  ])("rejects %s with the same 400 envelope", async (_name, body) => {
    const { app, handler } = buildApp();

    const pending = request(app).post("/body");
    const response = await (body === undefined ? pending : pending.send(body));

    expect(response.status).toBe(400);
    expect(response.body.success).toBe(false);
    expect(response.body.message).toBe("Invalid request body body");
    expect(response.body.errors.length).toBeGreaterThan(0);
    expect(handler).not.toHaveBeenCalled();
  });
});

describe("validateRequest query (Express 5)", () => {
  it("validates but leaves the raw query for the handler", async () => {
    const { app, received } = buildApp();

    const response = await request(app).get("/query?limit=5&extra=1");

    expect(response.status).toBe(200);
    // neither coercion nor stripping persists: controllers must do their own
    expect(received.query.limit).toBe("5");
    expect(received.query.extra).toBe("1");
  });

  it("does not persist query defaults", async () => {
    const { app, received } = buildApp();

    await request(app).get("/query");

    expect(received.query.limit).toBeUndefined();
  });

  it("still rejects an invalid query", async () => {
    const { app, handler } = buildApp();

    const response = await request(app).get("/query?limit=abc");

    expect(response.status).toBe(400);
    expect(handler).not.toHaveBeenCalled();
  });
});
