#!/usr/bin/env node
/**
 * Start the workbench against the real codex app-server.
 *   npm run start:real
 */
process.env.WORKBENCH_BACKEND = "real";
if (!process.env.PORT) process.env.PORT = "8787";

await import("./workbench.ts");
