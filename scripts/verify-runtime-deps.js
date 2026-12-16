// Build-time check of the runtime image tree (run from /app, never shipped). Exits non-zero, naming
// the problem, if build tooling is present or a production dependency, the Prisma client engine or
// bcrypt's native binding does not load. Usage: node verify-runtime-deps.js <path to package.json>
const fs = require("fs");
const path = require("path");
const { createRequire } = require("module");

const root = process.cwd();
const fail = (message) => {
  console.error(`verify-runtime-deps: ${message}`);
  process.exit(1);
};

const forbidden = ["prisma", "@prisma/engines", "effect", "typescript", "esbuild", "tsx", "jest", "ts-node"].filter(
  (name) => fs.existsSync(path.join(root, "node_modules", name)),
);
if (forbidden.length > 0) fail(`build tooling present in the runtime tree: ${forbidden.join(", ")}`);
for (const file of ["dist/server.js", "dist/scripts/bootstrapAdmin.js", "scripts/healthcheck.js"]) {
  if (!fs.existsSync(path.join(root, file))) fail(`missing ${file}`);
}

const manifest = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const load = createRequire(path.join(root, "noop.js"));
const broken = Object.keys(manifest.dependencies).filter((name) => {
  try {
    load(name);
    return false;
  } catch {
    return true;
  }
});
if (broken.length > 0) fail(`production dependencies that do not load: ${broken.join(", ")}`);

const bcrypt = load("bcrypt");
if (!bcrypt.compareSync("probe", bcrypt.hashSync("probe", 4))) fail("bcrypt native binding does not work");

// the generated client must find its engine for this platform: an unreachable database answers P1001
const { PrismaClient } = load("@prisma/client");
const prisma = new PrismaClient({ datasourceUrl: "postgresql://probe:probe@127.0.0.1:1/probe" });
prisma
  .$connect()
  .then(() => fail("unexpectedly connected to the probe database"))
  .catch((error) => {
    if (error && error.errorCode === "P1001") {
      console.log("verify-runtime-deps: ok");
      process.exit(0);
    }
    fail(`Prisma client engine did not load (${error && error.name})`);
  });
