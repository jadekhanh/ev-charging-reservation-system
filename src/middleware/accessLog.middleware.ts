import { NextFunction, Request, RequestHandler, Response } from "express";
import { logger } from "../utils/logger";

const PROBES = new Set(["/healthz", "/readyz"]);

/**
 * Marks the static mount prefix of a router (our own constant, possibly containing :param
 * placeholders), so the logged route is a template and never a concrete URL.
 */
export function markMount(mount: string): RequestHandler {
  return (_req, res, next) => {
    res.locals.routeMount = mount;
    next();
  };
}

/** Route template such as `/api/reservations/:id`, or "unmatched". Never built from req.url. */
export function routeTemplate(req: Request, res: Response): string {
  const routePath = (req.route as { path?: unknown } | undefined)?.path;
  if (typeof routePath !== "string") return "unmatched";
  const mount = typeof res.locals?.routeMount === "string" ? res.locals.routeMount : "";
  return `${mount}${routePath === "/" ? "" : routePath}` || "/";
}

/**
 * One log line per request. A completed response logs "request" (with status); a connection that
 * closed before the response finished logs "request_aborted" (no status). Whichever of
 * finish/close fires first wins and the other is ignored. Probes are not logged.
 */
export function createAccessLog(options: { enabled: boolean | (() => boolean) }) {
  return function accessLog(req: Request, res: Response, next: NextFunction) {
    const enabled = typeof options.enabled === "function" ? options.enabled() : options.enabled;
    if (!enabled || PROBES.has(req.path)) return next();
    const started = process.hrtime.bigint();
    let logged = false;

    const emit = (aborted: boolean) => {
      if (logged) return;
      logged = true;
      const durationMs = Number((process.hrtime.bigint() - started) / 1_000_000n);
      const base = {
        requestId: res.locals.requestId, // explicit: this callback does not inherit the context
        method: req.method,
        route: routeTemplate(req, res),
        durationMs,
      };
      if (aborted) return logger.warn("request_aborted", base);
      const level = res.statusCode >= 500 ? "error" : res.statusCode >= 400 ? "warn" : "info";
      logger[level]("request", { ...base, status: res.statusCode });
    };

    res.once("finish", () => emit(false));
    res.once("close", () => emit(!res.writableFinished));
    next();
  };
}
