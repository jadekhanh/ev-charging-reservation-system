// Infra-free: the error handler must not log data from requests that carry passwords.
import { inspect } from "node:util";
import { NextFunction, Request, Response } from "express";
import { errorHandler } from "../../src/middleware/error.middleware";

const SECRET = "synthetic-secret-password";

function handle(error: unknown, originalUrl: string) {
  const log = jest.spyOn(console, "error").mockImplementation(() => {});
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  errorHandler(
    error,
    { originalUrl, method: "POST" } as Request,
    res as unknown as Response,
    jest.fn() as NextFunction,
  );
  const logged = inspect(log.mock.calls, { depth: 10 });
  log.mockRestore();
  return { logged, status: res.status.mock.calls[0][0] };
}

describe("error logging", () => {
  it.each([
    "/api/auth/register",
    "/api/auth/login",
    "/API/Users",
    "/api/users/some-id?token=" + SECRET,
    "http://localhost/api/auth/login",
  ])("omits messages, stacks and query strings on %s", (url) => {
    const { logged, status } = handle(new Error(`Invalid argument passwordHash: ${SECRET}`), url);

    expect(logged).not.toContain(SECRET);
    expect(status).toBe(500);
  });

  it("omits the raw body attached by body-parser on any route", () => {
    const error = Object.assign(new SyntaxError(`Unexpected token in ${SECRET}`), {
      type: "entity.parse.failed",
      body: `{"password":"${SECRET}`,
    });

    const { logged } = handle(error, "/api/stations");

    expect(logged).not.toContain(SECRET);
    expect(logged).toContain("entity.parse.failed");
  });

  it("still logs other errors in full", () => {
    expect(handle(new Error("station lookup failed"), "/api/stations").logged).toContain(
      "station lookup failed",
    );
  });
});
