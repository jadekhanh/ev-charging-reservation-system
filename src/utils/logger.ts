/**
 * Structured logger with no dependencies. One JSON object per line on stdout (info, warn) or
 * stderr (error), written through console.log / console.error.
 *
 * Safe by construction: callers cannot log free text. The event name, every field name and every
 * field value are checked at runtime against closed sets or strict formats, and anything else is
 * replaced or dropped. Error messages, stacks, headers, bodies, URLs, queries and user data have
 * no field to travel in. Error names, codes and source locations are reduced to known values.
 */
import fs from "fs";
import path from "path";
import { currentRequestId } from "./requestContext";

export const LOG_EVENTS = [
  "request",
  "request_aborted",
  "unhandled_error",
  "server_listening",
  "server_start_failed",
  "fatal_error",
  "shutdown_started",
  "shutdown_ignored",
  "shutdown_deadline",
  "redis_error",
  "redis_command_failed",
  "job_failed",
  "job_summary",
  "no_show_processed",
  "after_commit_failed",
  "auth_error",
  "notification_mock_sent",
  "unknown_event",
] as const;
export type LogEvent = (typeof LOG_EVENTS)[number];

export const LOG_REASONS = ["SIGTERM", "SIGINT", "startup_failure", "uncaughtException", "unhandledRejection"] as const;
export const LOG_LABELS = [
  "No-show scheduler",
  "Payment recovery",
  "Payment",
  "Refund",
  "check-in notification",
  "check-out notification",
  "no-show notification",
  "payment notification",
  "refund notification",
] as const;

const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
const EVENT_SET = new Set<string>(LOG_EVENTS);
const REASON_SET = new Set<string>(LOG_REASONS);
const LABEL_SET = new Set<string>(LOG_LABELS);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ROUTE = /^\/[A-Za-z0-9/_:.\-*{}?]*$/;
const SOURCE = /^(src|dist)\/[A-Za-z0-9_./-]+\.(ts|js)$/;

const ERROR_NAMES = new Set([
  "Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError", "EvalError", "URIError",
  "AggregateError", "ApiError", "ZodError", "JsonWebTokenError", "TokenExpiredError", "NotBeforeError",
  "PrismaClientKnownRequestError", "PrismaClientUnknownRequestError", "PrismaClientValidationError",
  "PrismaClientInitializationError", "PrismaClientRustPanicError",
  "ClientClosedError", "ClientOfflineError", "ConnectionTimeoutError", "SocketClosedUnexpectedlyError",
  "ReconnectStrategyError", "TimeoutError", "AbortError",
]);
const ERROR_CODES = new Set([
  "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EPIPE", "EADDRINUSE", "EAI_AGAIN",
  "ECONNABORTED", "EHOSTUNREACH", "ENETUNREACH", "ERR_SERVER_NOT_RUNNING", "ERR_INVALID_URL",
  // body-parser error types
  "entity.too.large", "entity.parse.failed", "encoding.unsupported", "charset.unsupported",
  "request.aborted", "request.size.invalid", "stream.encoding.set", "parameters.too.many",
]);
const PRISMA_CODE = /^P\d{4}$/;

/** Project root: src/utils and dist/utils are both two levels below it. */
const ROOT = path.resolve(__dirname, "..", "..");
const existsCache = new Map<string, boolean>();

function projectFileExists(relative: string): boolean {
  const cached = existsCache.get(relative);
  if (cached !== undefined) return cached;
  let exists = false;
  try {
    exists = fs.existsSync(path.join(ROOT, relative));
  } catch {
    exists = false;
  }
  if (existsCache.size < 500) existsCache.set(relative, exists);
  return exists;
}

type Fields = Record<string, string | number>;

function int(value: unknown, min: number, max: number): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : undefined;
}

/**
 * Reduces arbitrary input to the allowed fields with allowed values. Unknown keys and invalid
 * values are dropped. Exported for tests.
 */
export function sanitizeFields(input: Record<string, unknown>): Fields {
  const out: Fields = {};
  const set = (key: string, value: string | number | undefined) => {
    if (value !== undefined) out[key] = value;
  };
  const choice = (value: unknown, allowed: Set<string>) =>
    typeof value === "string" && allowed.has(value) ? value : undefined;

  set("requestId", typeof input.requestId === "string" && UUID.test(input.requestId) ? input.requestId : undefined);
  if (typeof input.method === "string") set("method", METHODS.has(input.method) ? input.method : "OTHER");
  if (typeof input.route === "string") set("route", input.route.length <= 120 && ROUTE.test(input.route) ? input.route : "unmatched");
  set("status", int(input.status, 100, 599));
  set("durationMs", int(input.durationMs, 0, 86_400_000));
  set("count", int(input.count, 0, 1_000_000));
  set("reason", choice(input.reason, REASON_SET));
  set("label", choice(input.label, LABEL_SET));
  if (typeof input.errorName === "string") set("errorName", ERROR_NAMES.has(input.errorName) ? input.errorName : "UnknownError");
  set(
    "errorCode",
    typeof input.errorCode === "string" && (ERROR_CODES.has(input.errorCode) || PRISMA_CODE.test(input.errorCode))
      ? input.errorCode
      : undefined,
  );
  if (typeof input.errorAt === "string") {
    const m = /^([^:]+):(\d{1,6})$/.exec(input.errorAt);
    if (m && SOURCE.test(m[1]) && projectFileExists(m[1])) out.errorAt = input.errorAt;
  }
  return out;
}

function read(error: unknown, key: string): unknown {
  try {
    return typeof error === "object" && error !== null ? (error as Record<string, unknown>)[key] : undefined;
  } catch {
    return undefined; // a throwing getter must not break logging
  }
}

/** The first stack frame inside this project as `src/…:line`, only if that file really exists. */
function sourceLocation(error: unknown): string | undefined {
  const stack = read(error, "stack");
  if (typeof stack !== "string") return undefined;
  for (const line of stack.split("\n").slice(0, 40)) {
    const start = line.indexOf(ROOT + path.sep);
    if (start === -1) continue;
    const rest = line.slice(start + ROOT.length + 1);
    const m = /^([A-Za-z0-9_./-]+):(\d{1,6}):\d{1,6}/.exec(rest);
    if (m && SOURCE.test(m[1]) && projectFileExists(m[1])) return `${m[1]}:${m[2]}`;
  }
  return undefined;
}

/**
 * Loggable facts about an error: a known class name, a known code and a verified project source
 * location. Never the message, which can quote arguments, request data or connection strings.
 */
export function errorFields(error: unknown): Record<string, unknown> {
  const name = read(error, "name");
  const code = read(error, "code") ?? read(error, "type");
  return {
    errorName: typeof name === "string" ? name : "NonError",
    errorCode: code,
    errorAt: sourceLocation(error),
  };
}

function write(level: "info" | "warn" | "error", event: string, fields: Record<string, unknown>) {
  const safe = sanitizeFields(fields);
  if (safe.requestId === undefined) {
    const fromContext = currentRequestId();
    if (fromContext && UUID.test(fromContext)) safe.requestId = fromContext;
  }
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    event: EVENT_SET.has(event) ? event : "unknown_event",
    ...safe,
  });
  if (level === "error") console.error(line);
  else console.log(line);
}

export const logger = {
  info: (event: LogEvent, fields: Record<string, unknown> = {}) => write("info", event, fields),
  warn: (event: LogEvent, fields: Record<string, unknown> = {}) => write("warn", event, fields),
  error: (event: LogEvent, fields: Record<string, unknown> = {}) => write("error", event, fields),
};
