#!/usr/bin/env node
/**
 * Start the workbench with the mock app-server backend.
 * Works the same on PowerShell, cmd and bash (no env-prefix syntax needed).
 *
 *   npm run start:mock
 *   PORT=8800 npm run start:mock      # bash
 *   $env:PORT=8800; npm run start:mock   # PowerShell
 */
process.env.WORKBENCH_BACKEND = "mock";
if (!process.env.PORT) process.env.PORT = "8787";

await import("./workbench.ts");
