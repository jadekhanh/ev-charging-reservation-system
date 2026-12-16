import { randomUUID } from "crypto";
import { NextFunction, Request, Response } from "express";
import { runWithRequestId } from "../utils/requestContext";

/**
 * Gives every request a fresh server-generated ID. An inbound X-Request-Id is never read, used or
 * logged, so a client can neither choose its ID nor put text into the logs through it.
 */
export function requestId(_req: Request, res: Response, next: NextFunction) {
  const id = randomUUID();
  res.locals.requestId = id;
  res.setHeader("X-Request-Id", id);
  runWithRequestId(id, next);
}

/**
 * Body parsing resumes from a socket event, outside the context set above. Mounted right after it
 * so route handlers and services see the request's context again.
 */
export function restoreRequestContext(_req: Request, res: Response, next: NextFunction) {
  runWithRequestId(res.locals.requestId, next);
}
