import type { Config } from "jest";

// Integration suites only. Guard unit tests have their own infra-free config (jest.guard.config.ts).
const config: Config = {
    preset: "ts-jest",
    testEnvironment: "node",
    roots: ["<rootDir>/tests"],
    testPathIgnorePatterns: ["<rootDir>/tests/unit/"],
    // Both load .env.test and validate targets before anything else; dev env files are not loaded.
    globalSetup: "<rootDir>/tests/support/globalSetup.ts",
    setupFiles: ["<rootDir>/tests/support/setupEnv.ts"],
    setupFilesAfterEnv: ["<rootDir>/tests/setup.ts"],
    // Suites share one test database and Redis. This serialises one Jest process only; independent
    // concurrent integration test processes are unsupported.
    maxWorkers: 1,
    moduleFileExtensions: ["ts", "js"],
    transform: {
        "^.+\\.ts$": "ts-jest",
    },
};

export default config;
