import cors from "cors";

/** Any port on a loopback host: the development and test default, never used in production. */
const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/;

export const BODY_LIMIT = "100kb";

/**
 * CORS with an explicit allowlist. The origin list is static, so the library compares the request
 * Origin by exact equality, sends Access-Control-Allow-Origin only for a match, and adds
 * `Vary: Origin` to every response (allowed, denied or absent Origin) so shared caches cannot mix
 * them. `Origin: null` never matches. Credentials are never enabled: authentication is a Bearer
 * header, and wildcard-with-credentials must not appear if cookies are ever introduced.
 */
export function createCors(options: { origins: string[]; production: boolean }) {
  const origin: Array<string | RegExp> = [...options.origins];
  if (!options.production) origin.push(LOCAL_ORIGIN);

  return cors({
    origin, // an empty list matches nothing (never the wildcard)
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Authorization", "Content-Type"],
    exposedHeaders: ["X-Request-Id", "Retry-After", "RateLimit", "RateLimit-Policy"],
    credentials: false,
    maxAge: 600,
    optionsSuccessStatus: 204,
  });
}
