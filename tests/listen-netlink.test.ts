// Fastify 5 calls os.networkInterfaces() when listening on 0.0.0.0; under a
// sandbox without AF_NETLINK it throws ERR_SYSTEM_ERROR and used to crash.
import { describe, it, expect, afterEach } from "vitest";
import os from "node:os";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import Fastify from "fastify";
import { startListening } from "../server/src/listen.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const original = os.networkInterfaces;
afterEach(() => { os.networkInterfaces = original; });

describe("startListening", () => {
  it("serves on 0.0.0.0 when os.networkInterfaces throws, and warns once", async () => {
    os.networkInterfaces = (() => {
      const e = new Error("A system error occurred: uv_interface_addresses returned Unknown system error 97") as Error & { code: string };
      e.code = "ERR_SYSTEM_ERROR";
      throw e;
    }) as typeof os.networkInterfaces;
    const warnings: string[] = [];
    const app = Fastify({ logger: false });
    app.log.warn = ((_o: unknown, msg?: string) => { warnings.push(String(msg)); }) as typeof app.log.warn;
    app.get("/health", async () => ({ ok: true }));
    try {
      await startListening(app, "0.0.0.0", 0);
      const { port } = app.server.address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      expect(res.status).toBe(200);
    } finally {
      await app.close();
    }
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/network interfaces/);
    expect(os.networkInterfaces).toBeTypeOf("function");
  });
});

describe("deploy/torhq.service", () => {
  it("allows AF_NETLINK", () => {
    const unit = readFileSync(join(repoRoot, "deploy", "torhq.service"), "utf8");
    expect(unit).toMatch(/^RestrictAddressFamilies=.*\bAF_NETLINK\b/m);
  });
});
