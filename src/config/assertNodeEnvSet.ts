/**
 * Imported first by src/server.ts. A server started with NODE_ENV unset would silently run with
 * development defaults and none of the production validation, so it refuses to start.
 */
if (!process.env.NODE_ENV) {
  throw new Error("NODE_ENV must be set (development, test or production) to start the server");
}
