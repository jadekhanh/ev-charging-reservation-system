// Infra-free: token checks and database failures, with Prisma mocked.
import { createHmac } from "node:crypto";
import { UserRole } from "@prisma/client";
import express from "express";
import jwt from "jsonwebtoken";
import request from "supertest";
import { allowRole, requireAuth } from "../../src/middleware/auth.middleware";
import { errorHandler } from "../../src/middleware/error.middleware";

const SECRET = "synthetic-unit-secret";
const mockFindUnique = jest.fn();

jest.mock("../../src/config/env", () => ({ env: { JWT_SECRET: "synthetic-unit-secret" } }));
jest.mock("../../src/config/prisma", () => ({
  __esModule: true,
  default: { user: { findUnique: (...args: unknown[]) => mockFindUnique(...args) } },
}));

const handler = jest.fn();
const app = express();
app.get("/admin", requireAuth, allowRole(UserRole.ADMIN), (req, res) => {
  handler(req.user);
  res.json({ success: true });
});
app.use(errorHandler);

const get = (token: string) => request(app).get("/admin").set("Authorization", `Bearer ${token}`);
const claims = { userId: "user-1", role: UserRole.ADMIN };
const valid = () => jwt.sign(claims, SECRET, { expiresIn: "1d" });

/** A correctly HS256-signed token with any payload text. */
function raw(payload: string, header = '{"alg":"HS256","typ":"JWT"}') {
  const body = [header, payload].map((part) => Buffer.from(part).toString("base64url")).join(".");
  return `${body}.${createHmac("sha256", SECRET).update(body).digest("base64url")}`;
}

const later = Math.floor(Date.now() / 1000) + 3600;

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterAll(() => jest.restoreAllMocks());

describe("requireAuth", () => {
  it.each([
    ["garbage", "not-a-token"],
    ["a payload that is not JSON", raw("not json")],
    ["a wrong signature", jwt.sign(claims, "another-secret", { expiresIn: "1d" })],
    ["an expired token", jwt.sign(claims, SECRET, { expiresIn: -10 })],
    ["a token not yet valid", jwt.sign(claims, SECRET, { expiresIn: "1d", notBefore: 3600 })],
    ["HS384", jwt.sign(claims, SECRET, { expiresIn: "1d", algorithm: "HS384" })],
    ["HS512", jwt.sign(claims, SECRET, { expiresIn: "1d", algorithm: "HS512" })],
    [
      "an unsigned token",
      `${raw(JSON.stringify({ ...claims, exp: later }), '{"alg":"none","typ":"JWT"}')
        .split(".")
        .slice(0, 2)
        .join(".")}.`,
    ],
    ["no exp", jwt.sign(claims, SECRET)],
    ["a string exp", raw('{"userId":"user-1","exp":"9999999999"}')],
    ["an infinite exp", raw('{"userId":"user-1","exp":1e400}')],
    ["no userId", raw(`{"exp":${later}}`)],
    ["an empty userId", raw(`{"userId":"","exp":${later}}`)],
    ["a numeric userId", raw(`{"userId":1,"exp":${later}}`)],
  ])("answers 401 without a database query for %s", async (_name, token) => {
    const response = await get(token);

    expect(response.status).toBe(401);
    expect(mockFindUnique).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  it("answers 401 for a user that no longer exists", async () => {
    mockFindUnique.mockResolvedValue(null);

    expect((await get(valid())).status).toBe(401);
    expect(handler).not.toHaveBeenCalled();
  });

  it("takes identity and role from the database, not the token", async () => {
    mockFindUnique.mockResolvedValue({ id: "user-1", role: UserRole.CUSTOMER });
    expect((await get(valid())).status).toBe(403);
    expect(handler).not.toHaveBeenCalled();

    mockFindUnique.mockResolvedValue({ id: "user-1", role: UserRole.ADMIN });
    const customerToken = jwt.sign({ userId: "user-1", role: UserRole.CUSTOMER }, SECRET, {
      expiresIn: "1d",
    });
    expect((await get(customerToken)).status).toBe(200);
    expect(handler).toHaveBeenCalledWith({ id: "user-1", role: UserRole.ADMIN });
    expect(mockFindUnique).toHaveBeenLastCalledWith({
      where: { id: "user-1" },
      select: { id: true, role: true },
    });
  });

  it("answers 500, never access, when the database fails", async () => {
    mockFindUnique.mockRejectedValue(new Error("synthetic database failure"));

    const response = await get(valid());

    expect(response.status).toBe(500);
    expect(response.body).toEqual({ success: false, message: "Internal server error" });
    expect(handler).not.toHaveBeenCalled();
  });
});
