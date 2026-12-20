// Runs once before the tests: makes the scratch database (DATABASE_URL in
// vitest.config.mts) with the project's migrations, and removes it afterwards.

import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import type { TestProject } from "vitest/node";

export default function setup(project: TestProject) {
  const url = String(project.config.env.DATABASE_URL);
  const database = url.replace(/^file:/, "");
  const directory = path.dirname(database);
  fs.mkdirSync(directory, { recursive: true });
  // The SQLite schema engine on Windows needs the database file to exist.
  fs.closeSync(fs.openSync(database, "a"));
  // Launch the installed CLI directly. Windows exposes npx as a shell script.
  const require = createRequire(import.meta.url);
  const manifest = require.resolve("prisma/package.json");
  const cli = path.resolve(path.dirname(manifest), require(manifest).bin.prisma);
  execFileSync(process.execPath, [cli, "migrate", "deploy"], { env: { ...process.env, DATABASE_URL: url }, stdio: "pipe" });
  // Workers may still be releasing their SQLite handles when teardown starts.
  // Yield to the event loop so they can exit before Windows retries deletion.
  return () => fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 5 });
}
