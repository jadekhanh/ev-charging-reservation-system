// Container liveness check: GET /healthz on the local port. Exit 0 only for a 2xx answer.
const port = process.env.PORT || "5000";

fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(4000) })
  .then((response) => process.exit(response.ok ? 0 : 1))
  .catch(() => process.exit(1));
