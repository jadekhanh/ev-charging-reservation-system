import { NextFunction, Request, Response } from "express";
import { getState } from "../lifecycle/state";

/** After the probes: while starting or draining, no other request is served. */
export function lifecycleGate(_req: Request, res: Response, next: NextFunction) {
  const state = getState();
  if (state === "ready") return next();
  if (state === "draining") res.set("Connection", "close");
  res.set("Retry-After", "5");
  return res.status(503).json({ success: false, message: "Service unavailable" });
}
