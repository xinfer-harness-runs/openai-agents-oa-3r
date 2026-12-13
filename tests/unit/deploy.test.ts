import { test, expect } from "vitest";
import { readFileSync } from "node:fs";
test("packaging includes the build inputs, shared database, proxy and operator instructions", () => {
  const read = (path: string) => readFileSync(path, "utf8");
  const compose = read("compose.yaml");
  for (const part of [
    "server:",
    "proxy:",
    "db:",
    "postgres:16",
    "8080:8080",
    "replicas: 2",
    "DATABASE_URL",
    "service_healthy",
  ])
    expect(compose).toContain(part);
  for (const part of ["pnpm-lock.yaml", "pnpm build", "dist/server.js"])
    expect(read("Dockerfile")).toContain(part);
  for (const part of [
    "HTTPS",
    "docker compose up",
    "--scale",
    "POSTGRES_PASSWORD",
    "upgrade",
  ])
    expect(read("DEPLOY.md")).toContain(part);
});
