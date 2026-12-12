// Jest `setupFiles` entry: runs in every worker before any test module (and thus src/config/env.ts) loads.
import { loadTestEnv } from "./loadTestEnv";

loadTestEnv();
