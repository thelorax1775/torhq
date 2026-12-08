import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isBusy, readUpdateView, requestUpdate, updateDir } from "../server/src/lib/updater.js";

// lib/updater.ts only reads/writes files under <data>/update; everything here lives in temp dirs.
const roots: string[] = [];
afterAll(() => { for (const d of roots) rmSync(d, { recursive: true, force: true }); });

function fixture(opts: { unit?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "torhq-updater-"));
  roots.push(root);
  const unit = join(root, "torhq-update.path");
  if (opts.unit !== false) writeFileSync(unit, "[Path]\n");
  const dir = updateDir(root);
  return { root, unit, dir };
}
const NOW = 1_800_000_000_000;
const setMtime = (file: string, ms: number) => utimesSync(file, ms / 1000, ms / 1000);

describe("updater: readUpdateView", () => {
  it("is idle with no log and nothing pending when the update dir does not exist", () => {
    const f = fixture();
    expect(readUpdateView(f.root, f.unit, NOW)).toEqual({
      available: true, pending: null, status: { state: "idle" }, log: [],
    });
  });

  it("reports the updater unavailable when the unit file is missing", () => {
    const f = fixture({ unit: false });
    expect(readUpdateView(f.root, f.unit, NOW).available).toBe(false);
  });

  it("reads status.json and falls back to idle on corrupt or non-object content", () => {
    const f = fixture();
    mkdirSync(f.dir, { recursive: true });
    writeFileSync(join(f.dir, "status.json"), JSON.stringify({ state: "done", behind: 2 }));
    expect(readUpdateView(f.root, f.unit, NOW).status).toEqual({ state: "done", behind: 2 });
    writeFileSync(join(f.dir, "status.json"), "{not json");
    expect(readUpdateView(f.root, f.unit, NOW).status).toEqual({ state: "idle" });
    writeFileSync(join(f.dir, "status.json"), "null");
    expect(readUpdateView(f.root, f.unit, NOW).status).toEqual({ state: "idle" });
  });

  it("returns only the last 60 log lines without trailing blanks", () => {
    const f = fixture();
    mkdirSync(f.dir, { recursive: true });
    const lines = Array.from({ length: 100 }, (_, i) => `line ${i}`);
    writeFileSync(join(f.dir, "update.log"), lines.join("\n") + "\n\n");
    const log = readUpdateView(f.root, f.unit, NOW).log;
    expect(log).toHaveLength(60);
    expect(log[0]).toBe("line 40");
    expect(log[59]).toBe("line 99");
  });

  it("reads a pending request and marks it stale after two minutes", () => {
    const f = fixture();
    mkdirSync(f.dir, { recursive: true });
    const req = join(f.dir, "request");
    writeFileSync(req, "apply\n");
    setMtime(req, NOW - 30_000);
    expect(readUpdateView(f.root, f.unit, NOW).pending).toMatchObject({ action: "apply", stale: false });
    setMtime(req, NOW - 3 * 60_000);
    expect(readUpdateView(f.root, f.unit, NOW).pending).toMatchObject({ action: "apply", stale: true });
  });

  it("ignores a request file with an unknown action", () => {
    const f = fixture();
    mkdirSync(f.dir, { recursive: true });
    writeFileSync(join(f.dir, "request"), "rm -rf /\n");
    expect(readUpdateView(f.root, f.unit, NOW).pending).toBeNull();
  });
});

describe("updater: isBusy", () => {
  it("is busy only while running/restarting and recently updated", () => {
    expect(isBusy({ state: "running", updatedAt: NOW - 1000 }, NOW)).toBe(true);
    expect(isBusy({ state: "restarting", startedAt: NOW - 1000 }, NOW)).toBe(true);
    expect(isBusy({ state: "idle", updatedAt: NOW }, NOW)).toBe(false);
    expect(isBusy({ state: "done", updatedAt: NOW }, NOW)).toBe(false);
    expect(isBusy({ state: "failed", updatedAt: NOW }, NOW)).toBe(false);
  });

  it("treats a run silent for 45+ minutes as dead, and one with no timestamps as dead", () => {
    expect(isBusy({ state: "running", updatedAt: NOW - 46 * 60_000 }, NOW)).toBe(false);
    expect(isBusy({ state: "running", updatedAt: NOW - 44 * 60_000 }, NOW)).toBe(true);
    expect(isBusy({ state: "running" }, NOW)).toBe(false);
  });
});

describe("updater: requestUpdate", () => {
  it("refuses when the updater is not installed and writes nothing", () => {
    const f = fixture({ unit: false });
    expect(requestUpdate(f.root, f.unit, "check", NOW)).toMatch(/not installed/);
    expect(readdirSync(f.root)).not.toContain("update");
  });

  it("writes the request atomically (no temp file left) and then refuses a duplicate", () => {
    const f = fixture();
    expect(requestUpdate(f.root, f.unit, "check", Date.now())).toBeNull();
    expect(readFileSync(join(f.dir, "request"), "utf8")).toBe("check\n");
    expect(readdirSync(f.dir)).toEqual(["request"]);
    expect(requestUpdate(f.root, f.unit, "apply", Date.now())).toBe("a check is already queued");
    expect(readFileSync(join(f.dir, "request"), "utf8")).toBe("check\n");
  });

  it("replaces a stale request", () => {
    const f = fixture();
    mkdirSync(f.dir, { recursive: true });
    const req = join(f.dir, "request");
    writeFileSync(req, "check\n");
    setMtime(req, NOW - 10 * 60_000);
    expect(requestUpdate(f.root, f.unit, "apply", NOW)).toBeNull();
    expect(readFileSync(req, "utf8")).toBe("apply\n");
  });

  it("refuses while a run is in progress, but allows one after it went stale", () => {
    const f = fixture();
    mkdirSync(f.dir, { recursive: true });
    writeFileSync(join(f.dir, "status.json"), JSON.stringify({ state: "running", action: "apply", updatedAt: NOW - 1000 }));
    expect(requestUpdate(f.root, f.unit, "check", NOW)).toBe("an update apply is already in progress");
    expect(readdirSync(f.dir)).not.toContain("request");
    writeFileSync(join(f.dir, "status.json"), JSON.stringify({ state: "running", action: "apply", updatedAt: NOW - 60 * 60_000 }));
    expect(requestUpdate(f.root, f.unit, "check", NOW)).toBeNull();
  });
});
