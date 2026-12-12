import type { Config } from "jest";

// Infra-free guard tests: no globalSetup, no setupFiles, no Redis/Postgres connections.
const config: Config = {
    preset: "ts-jest",
    testEnvironment: "node",
    roots: ["<rootDir>/tests/unit"],
    moduleFileExtensions: ["ts", "js"],
    transform: {
        "^.+\\.ts$": "ts-jest",
    },
};

export default config;
