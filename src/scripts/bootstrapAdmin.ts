/**
 * Operator-only CLI: creates the first ADMIN. See "First administrator" in README.md.
 * Nothing here may statically import @prisma/client: the safety checks must run first.
 */
import path from "path";
import type { PrismaClient } from "@prisma/client";
import { BootstrapRefused, EnvSource, prepareBootstrap } from "../config/bootstrapGuards";
import { bootstrapFirstAdmin } from "../modules/auth/bootstrapAdmin";

type Options = {
  env: EnvSource;
  projectRoot: string;
  cwd: string;
  createClient?: (datasourceUrl: string) => Promise<PrismaClient>;
  output?: Pick<Console, "log" | "error">;
};

async function createPrismaClient(datasourceUrl: string): Promise<PrismaClient> {
  const { PrismaClient } = await import("@prisma/client");
  return new PrismaClient({ datasourceUrl, errorFormat: "minimal" });
}

/** Returns the exit code. Never prints credentials, hashes, URLs or raw errors. */
export async function runBootstrapCli({
  env,
  projectRoot,
  cwd,
  createClient = createPrismaClient,
  output = console,
}: Options): Promise<number> {
  let client: PrismaClient | undefined;
  let exitCode = 0;
  try {
    const input = prepareBootstrap(env, { projectRoot, cwd });
    client = await createClient(input.datasourceUrl);
    await bootstrapFirstAdmin(client, input, input.target);
    output.log("Admin account created.");
  } catch (error) {
    exitCode = 1;
    output.error(
      error instanceof BootstrapRefused
        ? `Refused: ${error.message}`
        : "Admin bootstrap failed. Check connectivity and configuration, and whether an admin now exists, before retrying.",
    );
  } finally {
    try {
      await client?.$disconnect();
    } catch {
      exitCode = 1;
      output.error("Database client cleanup failed.");
    }
  }
  return exitCode;
}

if (require.main === module) {
  runBootstrapCli({
    env: process.env,
    projectRoot: path.resolve(__dirname, "../.."),
    cwd: process.cwd(),
  }).then((code) => {
    process.exitCode = code;
  });
}
