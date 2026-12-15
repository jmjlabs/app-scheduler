import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { SchedulerApp } from "./app";

const port = Number.parseInt(process.env.PORT ?? "3003", 10) || 3003;
const dbPath = process.env.DB_PATH ?? "data/scheduler.db";

if (dbPath !== ":memory:") {
  mkdirSync(dirname(dbPath), { recursive: true });
}

const app = new SchedulerApp(dbPath);
const server = Bun.serve({
  port,
  fetch: (req) => app.handleRequest(req),
});

console.log(`app-scheduler listening on http://localhost:${server.port}`);
