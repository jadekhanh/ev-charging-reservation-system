// Infra-free: CORS behaviour (Vary, preflight, denied origins), CORS/Swagger configuration parsing,
// and the Swagger toggle in a production-mode child process.
import { spawnSync } from "child_process";
import express from "express";
import path from "path";
import request from "supertest";
import { createCors } from "../../src/config/cors";
import { checkProductionEnv, parseCorsOrigins, parseEnableSwagger } from "../../src/config/productionConfig";

function appWith(options: { origins: string[]; production: boolean }) {
  const app = express();
  app.use(createCors(options));
  app.get("/x", (_req, res) => void res.json({ ok: true }));
  return app;
}

describe("CORS", () => {
  const prod = appWith({ origins: ["https://app.example.com"], production: true });

  it("allows only listed origins and adds Vary: Origin for allowed, denied and absent origins", async () => {
    const allowed = await request(prod).get("/x").set("Origin", "https://app.example.com");
    expect(allowed.headers["access-control-allow-origin"]).toBe("https://app.example.com");
    expect(allowed.headers.vary).toMatch(/Origin/i);

    for (const origin of ["https://evil.example.com", "http://app.example.com", "https://app.example.com.evil.io", "null", "*"]) {
      const denied = await request(prod).get("/x").set("Origin", origin);
      expect(denied.headers["access-control-allow-origin"]).toBeUndefined();
      expect(denied.headers.vary).toMatch(/Origin/i);
    }
    const none = await request(prod).get("/x");
    expect(none.headers["access-control-allow-origin"]).toBeUndefined();
    expect(none.headers.vary).toMatch(/Origin/i);
  });

  it("never enables credentials and never sends a wildcard", async () => {
    for (const origin of ["https://app.example.com", "https://evil.example.com"]) {
      const res = await request(prod).get("/x").set("Origin", origin);
      expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
      expect(res.headers["access-control-allow-origin"]).not.toBe("*");
    }
  });

  it("answers a preflight 204 with explicit methods, headers and max-age", async () => {
    const res = await request(prod).options("/x").set("Origin", "https://app.example.com")
      .set("Access-Control-Request-Method", "POST").set("Access-Control-Request-Headers", "authorization,x-evil");
    expect(res.status).toBe(204);
    expect(res.headers["access-control-allow-methods"]).toBe("GET,POST,PUT,PATCH,DELETE,OPTIONS");
    expect(res.headers["access-control-allow-headers"]).toBe("Authorization,Content-Type");
    expect(res.headers["access-control-max-age"]).toBe("600");
    expect(res.headers.vary).toMatch(/Origin/i);
  });

  it("gives a denied preflight no allow headers but still Vary: Origin", async () => {
    const res = await request(prod).options("/x").set("Origin", "https://evil.example.com")
      .set("Access-Control-Request-Method", "POST");
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    expect(res.headers.vary).toMatch(/Origin/i);
  });

  it("allows no cross-origin access in production when no origins are configured", async () => {
    const none = appWith({ origins: [], production: true });
    for (const origin of ["https://app.example.com", "http://localhost:3000"]) {
      const res = await request(none).get("/x").set("Origin", origin);
      expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    }
  });

  it("allows loopback origins on any port outside production only, anchored", async () => {
    const dev = appWith({ origins: [], production: false });
    expect((await request(dev).get("/x").set("Origin", "http://localhost:5173")).headers["access-control-allow-origin"]).toBe("http://localhost:5173");
    expect((await request(dev).get("/x").set("Origin", "http://127.0.0.1:3000")).headers["access-control-allow-origin"]).toBe("http://127.0.0.1:3000");
    for (const origin of ["http://localhost.evil.com", "http://evil.com/localhost", "https://notlocalhost:3000"]) {
      expect((await request(dev).get("/x").set("Origin", origin)).headers["access-control-allow-origin"]).toBeUndefined();
    }
  });
});

describe("CORS_ORIGINS and ENABLE_SWAGGER parsing", () => {
  it("accepts canonical origins and dedupes", () => {
    expect(parseCorsOrigins(undefined, true)).toEqual([]);
    expect(parseCorsOrigins("", true)).toEqual([]);
    expect(parseCorsOrigins("https://a.example.com, https://b.example.com:8443,https://a.example.com", true)).toEqual([
      "https://a.example.com",
      "https://b.example.com:8443",
    ]);
    expect(parseCorsOrigins("http://localhost:5173", false)).toEqual(["http://localhost:5173"]);
  });

  it.each([
    ["*"], ["https://*.example.com"], ["https://a.example.com/"], ["https://a.example.com/path"],
    ["https://A.example.com"], ["https://a.example.com:443"], ["https://user:pw@a.example.com"],
    ["https://a.example.com?x=1"], ["not an origin"], ["https://a.example.com,,https://b.example.com"],
    ["http://a.example.com"], ["ftp://a.example.com"], ["null"],
  ])("rejects %s in production without echoing it", (entry) => {
    let message = "";
    try {
      parseCorsOrigins(entry, true);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("CORS_ORIGINS");
    expect(message).not.toContain("example.com");
  });

  it("limits the list to 20 origins", () => {
    const many = Array.from({ length: 21 }, (_v, i) => `https://h${i}.example.com`).join(",");
    expect(() => parseCorsOrigins(many, true)).toThrow("at most 20");
  });

  it("parses ENABLE_SWAGGER strictly with production default off", () => {
    expect(parseEnableSwagger(undefined, false)).toBe(true);
    expect(parseEnableSwagger(undefined, true)).toBe(false);
    expect(parseEnableSwagger("true", true)).toBe(true);
    expect(parseEnableSwagger("false", false)).toBe(false);
    expect(() => parseEnableSwagger("yes", true)).toThrow("ENABLE_SWAGGER");
    expect(() => parseEnableSwagger("TRUE", true)).toThrow("ENABLE_SWAGGER");
  });

  it("reports both in the production check, with a warning when Swagger is on", () => {
    const base = {
      NODE_ENV: "production", DATABASE_URL: "postgresql://app_user:Xk39vPq28LmZ@db.internal:5432/ev_prod",
      REDIS_URL: "rediss://default:Hq82Lz@cache.internal:6380/0", JWT_SECRET: "Zq8vLm3TnXa91RcPw5YdKe7HbUs2JfGo",
      PAYMENT_PROVIDER: "mock",
    };
    expect(checkProductionEnv({ ...base, CORS_ORIGINS: "https://a.example.com" })).toEqual({ errors: [], warnings: [] });
    expect(checkProductionEnv({ ...base, CORS_ORIGINS: "*" }).errors.join()).toContain("CORS_ORIGINS");
    expect(checkProductionEnv({ ...base, ENABLE_SWAGGER: "maybe" }).errors.join()).toContain("ENABLE_SWAGGER");
    expect(checkProductionEnv({ ...base, ENABLE_SWAGGER: "true" }).warnings.join()).toContain("ENABLE_SWAGGER");
  });
});

describe("Swagger toggle (production-mode child process)", () => {
  const ROOT = path.resolve(__dirname, "../..");
  const env = {
    PATH: process.env.PATH,
    NODE_ENV: "production",
    DATABASE_URL: "postgresql://app_user:Xk39vPq28LmZ@db.internal:5432/ev_prod",
    REDIS_URL: "rediss://default:Hq82Lz@cache.internal:6380/0",
    JWT_SECRET: "Zq8vLm3TnXa91RcPw5YdKe7HbUs2JfGo",
    PAYMENT_PROVIDER: "mock",
  };
  const script = `
    const app = require('./src/app').default;
    require('./src/lifecycle/state').setStateForTests('ready');
    const loaded = Object.keys(require.cache).some((k) => k.includes('swagger-jsdoc'));
    require('supertest')(app).get('/api-docs/').then((r) => { console.log(JSON.stringify({ loaded, status: r.status })); process.exit(0); });
  `;
  const run = (extra: Record<string, string>) => {
    const result = spawnSync(process.execPath, ["-r", "ts-node/register/transpile-only", "-e", script], {
      cwd: ROOT, encoding: "utf8", timeout: 60000, env: { ...env, ...extra },
    });
    return JSON.parse(result.stdout.trim().split("\n").pop() ?? "{}");
  };

  it("does not load or serve the docs in production by default", () => {
    expect(run({})).toEqual({ loaded: false, status: 404 });
  });

  it("serves the docs in production only with ENABLE_SWAGGER=true", () => {
    const result = run({ ENABLE_SWAGGER: "true" });
    expect(result.loaded).toBe(true);
    expect(result.status).not.toBe(404);
  });
});
