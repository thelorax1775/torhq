import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, type Server } from "node:http";
import { AddressInfo } from "node:net";
import { QbittorrentAdapter } from "../server/src/adapters/qbittorrent.js";

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  server = createServer(() => {  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function adapter() {
  return new QbittorrentAdapter(
    { baseUrl, secret: "u:p" } as never,
    { loginTimeoutMs: 50, postTimeoutMs: 50 },
  );
}

describe("QbittorrentAdapter timeouts", () => {
  it("reports an unhealthy client quickly when login never gets a reply", { timeout: 5_000 }, async () => {
    const start = Date.now();
    const h = await adapter().health();
    expect(h.healthy).toBe(false);
    expect(h.detail).toMatch(/timed out/i);
    expect(Date.now() - start).toBeLessThan(12_000);
  });

  it("times out a form POST action instead of hanging", { timeout: 5_000 }, async () => {
    const a = adapter();
    (a as unknown as { cookie: string }).cookie = "SID=test";
    await expect(a.pause(["abc123"])).rejects.toThrow(/timed out/i);
  });
});
