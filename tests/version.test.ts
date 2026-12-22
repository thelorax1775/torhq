import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { initDb } from "../server/src/db/index.js";
import { runMigrations } from "../server/src/db/migrate.js";
import { loadEnv } from "../server/src/config/env.js";
import { makeContext } from "../server/src/lib/context.js";
import { buildApp } from "../server/src/app.js";
import { readVersion, VERSION_FILE } from "../server/src/lib/version.js";

const fileVersion = readFileSync(VERSION_FILE, "utf8").trim();

let app: FastifyInstance;
let dataDir: string;
beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "torhq-ver-"));
  const env = loadEnv({
    NODE_ENV: "test",
    TORHQ_MASTER_KEY: "test-master-key-0123456789",
    TORHQ_DATA_DIR: dataDir,
    TORHQ_APPROVED_ROOTS: dataDir,
  } as any);
  initDb(env.TORHQ_DATA_DIR);
  runMigrations();
  app = await buildApp(makeContext(env));
  await app.ready();
});
afterAll(async () => {
  await app.close();
  rmSync(dataDir, { recursive: true, force: true });
});

describe("VERSION", () => {
  it("is a YYYY.MM.DD date in the repo-root file", () => {
    expect(fileVersion).toMatch(/^\d{4}\.\d{2}\.\d{2}$/);
  });
  it("GET /health reports the VERSION file and keeps status ok", async () => {
    const r = await app.inject({ method: "GET", url: "/health" });
    const body = r.json();
    expect(r.statusCode).toBe(200);
    expect(body.status).toBe("ok");
    expect(typeof body.uptime).toBe("number");
    expect(body.version).toBe(fileVersion);
  });
  it("openapi info.version is the VERSION file, not a hardcoded value", async () => {
    const r = await app.inject({ method: "GET", url: "/api/openapi.json" });
    expect(r.json().info.version).toBe(fileVersion);
  });
  it("rejects a missing or malformed file instead of falling back", () => {
    const d = mkdtempSync(join(tmpdir(), "torhq-ver-bad-"));
    try {
      expect(() => readVersion(join(d, "VERSION"))).toThrow();
      writeFileSync(join(d, "VERSION"), "1.0.0\n");
      expect(() => readVersion(join(d, "VERSION"))).toThrow(/YYYY\.MM\.DD/);
      writeFileSync(join(d, "VERSION"), "2026.01.02\n");
      expect(readVersion(join(d, "VERSION"))).toBe("2026.01.02");
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});
