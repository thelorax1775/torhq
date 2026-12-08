import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { initDb } from "../server/src/db/index.js";
import { runMigrations } from "../server/src/db/migrate.js";
import { loadEnv } from "../server/src/config/env.js";
import { makeContext } from "../server/src/lib/context.js";
import { buildApp } from "../server/src/app.js";

let app: FastifyInstance;
let dataDir: string;

const PW = "supersecret1";

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "torhq-authroute-"));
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

const login = (username: string, password: string) =>
  app.inject({ method: "POST", url: "/api/auth/login", payload: { username, password } });
const cookieOf = (r: any) => `${r.cookies[0].name}=${r.cookies[0].value}`;

describe("auth routes", () => {
  it("logged-out /me reports unauthenticated and needsSetup before any admin", async () => {
    const r = await app.inject({ method: "GET", url: "/api/auth/me" });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ authenticated: false, needsSetup: true, csrfToken: null, role: null });
  });

  it("register validates credentials (short password is rejected)", async () => {
    const r = await app.inject({ method: "POST", url: "/api/auth/register", payload: { username: "admin", password: "short" } });
    expect(r.statusCode).toBeGreaterThanOrEqual(400);
    expect(r.statusCode).toBeLessThan(500);
  });

  it("register creates the admin and sets an httpOnly lax session cookie", async () => {
    const r = await app.inject({ method: "POST", url: "/api/auth/register", payload: { username: "admin", password: PW } });
    expect(r.statusCode).toBe(200);
    expect(r.json().username).toBe("admin");
    expect(r.json().csrfToken).toBeTruthy();
    expect(r.cookies).toHaveLength(1);
    expect(r.cookies[0]).toMatchObject({ httpOnly: true, path: "/", sameSite: "Lax" });
  });

  it("login success returns username + csrf token and a working session", async () => {
    const r = await login("admin", PW);
    expect(r.statusCode).toBe(200);
    expect(r.json().username).toBe("admin");
    const csrf = r.json().csrfToken as string;
    expect(csrf).toBeTruthy();
    const me = await app.inject({ method: "GET", url: "/api/auth/me", headers: { cookie: cookieOf(r) } });
    expect(me.json()).toEqual({ authenticated: true, needsSetup: false, csrfToken: csrf, role: "admin" });
  });

  it("login with a wrong password is 401 and sets no cookie", async () => {
    const r = await login("admin", "not-the-password");
    expect(r.statusCode).toBe(401);
    expect(r.json()).toEqual({ error: "invalid credentials" });
    expect(r.cookies).toHaveLength(0);
  });

  it("login with an unknown user is 401 with the same error", async () => {
    const r = await login("ghost", PW);
    expect(r.statusCode).toBe(401);
    expect(r.json()).toEqual({ error: "invalid credentials" });
  });

  it("login with a malformed body is a client error, not a session", async () => {
    const r = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "admin" } });
    expect(r.statusCode).toBeGreaterThanOrEqual(400);
    expect(r.statusCode).toBeLessThan(500);
    expect(r.cookies).toHaveLength(0);
  });

  it("logged-out logout is rejected (401)", async () => {
    const r = await app.inject({ method: "POST", url: "/api/auth/logout" });
    expect(r.statusCode).toBe(401);
  });

  it("logout without CSRF is 403 and keeps the session; with CSRF it destroys it", async () => {
    const l = await login("admin", PW);
    const cookie = cookieOf(l);
    const csrf = l.json().csrfToken as string;

    const noCsrf = await app.inject({ method: "POST", url: "/api/auth/logout", headers: { cookie } });
    expect(noCsrf.statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: "/api/auth/me", headers: { cookie } })).json().authenticated).toBe(true);

    const out = await app.inject({ method: "POST", url: "/api/auth/logout", headers: { cookie, "x-csrf-token": csrf } });
    expect(out.statusCode).toBe(200);
    expect(out.json()).toEqual({ ok: true });

    const after = await app.inject({ method: "GET", url: "/api/auth/me", headers: { cookie } });
    expect(after.json().authenticated).toBe(false);
    expect(after.json().csrfToken).toBeNull();
    const again = await app.inject({ method: "POST", url: "/api/auth/logout", headers: { cookie, "x-csrf-token": csrf } });
    expect(again.statusCode).toBe(401);
  });

  it("register after an admin exists is 409", async () => {
    const r = await app.inject({ method: "POST", url: "/api/auth/register", payload: { username: "other", password: PW } });
    expect(r.statusCode).toBe(409);
  });
});
