import { once } from "events";
import http from "http";

/**
 * Stops accepting connections and resolves once every in-flight request has finished and the
 * server has closed. Idle keep-alive connections are closed as we wait; busy ones are left to
 * finish (the shutdown deadline cuts them off if they never do).
 */
export async function closeHttpServer(server: http.Server | undefined): Promise<void> {
  if (!server || !server.listening) return;
  const sweep = setInterval(() => server.closeIdleConnections(), 250);
  try {
    const closed = once(server, "close");
    server.close();
    server.closeIdleConnections();
    await closed;
  } finally {
    clearInterval(sweep);
  }
}
