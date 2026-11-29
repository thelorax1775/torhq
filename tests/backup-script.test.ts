import { describe, it, expect, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, readdirSync, statSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";

const REPO = resolve(__dirname, "..");
const SCRIPT = join(REPO, "scripts", "backup.sh");
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

function setup(users: number, withEnv = true, pathPrefix = "") {
  const root = mkdtempSync(join(tmpdir(), "torhq-bk-"));
  dirs.push(root);
  mkdirSync(join(root, "data"));
  const dbPath = join(root, "data", "torhq.db");
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.exec("create table users (id integer primary key, name text)");
  for (let i = 0; i < users; i++) db.prepare("insert into users (name) values (?)").run(`user${i}`);
  db.close();
  const envFile = join(root, "torhq.env");
  if (withEnv) writeFileSync(envFile, "TORHQ_MASTER_KEY=dummy-not-a-real-key\n");
  const dest = join(root, "bk");
  const PATH = pathPrefix ? `${pathPrefix}:${process.env.PATH}` : process.env.PATH;
  const r = spawnSync("bash", ["-c", 'umask 022; exec bash "$0" "$1"', SCRIPT, dest], {
    env: { ...process.env, PATH, TORHQ_APP_DIR: REPO, TORHQ_DB: dbPath, TORHQ_ENV_FILE: envFile },
    encoding: "utf8",
  });
  return { root, dest, r };
}
const mode = (p: string) => statSync(p).mode & 0o777;
const list = (d: string) => readdirSync(d);

describe("scripts/backup.sh", () => {
  it("sets umask 077 before the first write", () => {
    const text = readFileSync(SCRIPT, "utf8");
    const u = text.indexOf("umask 077");
    expect(u).toBeGreaterThan(-1);
    expect(u).toBeLessThan(text.indexOf("mkdir"));
    expect(u).toBeLessThan(text.indexOf("cp "));
  });

  it("writes one private tarball and nothing else", () => {
    const { dest, r, root } = setup(1);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/Backup written: .*torhq-\d{8}-\d{6}\.tar\.gz \(1 user account\(s\)\)/);
    const files = list(dest);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^torhq-\d{8}-\d{6}\.tar\.gz$/);
    expect(mode(join(dest, files[0]))).toBe(0o600);
    expect(mode(dest)).toBe(0o700);

    const out = join(root, "x");
    mkdirSync(out);
    const t = spawnSync("tar", ["-xzf", join(dest, files[0]), "-C", out], { encoding: "utf8" });
    expect(t.status, t.stderr).toBe(0);
    const members = list(out).sort();
    expect(members).toHaveLength(2);
    expect(members[0]).toMatch(/\.db$/);
    expect(members[1]).toMatch(/\.env$/);
    const db = new Database(join(out, members[0]), { readonly: true });
    const row = db.prepare("select count(*) c from users").get() as { c: number };
    db.close();
    expect(row.c).toBe(1);
  });

  it("refuses a backup with no user accounts and leaves nothing behind", () => {
    const { dest, r } = setup(0);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("contains no user accounts");
    expect(list(dest)).toEqual([]);
  });

  it("leaves no loose files when it fails midway", () => {
    const { dest, r } = setup(1, false);
    expect(r.status).not.toBe(0);
    expect(list(dest)).toEqual([]);
  });

  it("keeps both backups when two runs land in the same second", () => {
    // Pin the clock to one second so a collision is deterministic: whatever
    // argument it is given, `date` answers 20260101-000000.
    const root = mkdtempSync(join(tmpdir(), "torhq-bk-date-"));
    dirs.push(root);
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "date"), "#!/bin/sh\necho 20260101-000000\n", { mode: 0o755 });

    // setup() builds the fixture and runs the script once; discard that run's
    // destination so the two runs below start from an empty directory.
    const fixture = setup(1, true, bin);
    const dest = fixture.dest;
    rmSync(dest, { recursive: true, force: true });
    mkdirSync(dest);
    const env: Record<string, string> = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      TORHQ_APP_DIR: REPO,
      TORHQ_DB: join(fixture.root, "data", "torhq.db"),
      TORHQ_ENV_FILE: join(fixture.root, "torhq.env"),
    };
    const run = () =>
      spawnSync("bash", ["-c", 'umask 022; exec bash "$0" "$1"', SCRIPT, dest], { env, encoding: "utf8" });
    const r1 = run();
    const r2 = run();
    expect(r1.status, r1.stderr).toBe(0);
    expect(r2.status, r2.stderr).toBe(0);
    expect(list(dest).sort()).toEqual([
      "torhq-20260101-000000-2.tar.gz",
      "torhq-20260101-000000.tar.gz",
    ]);
    expect(r1.stdout).toContain("torhq-20260101-000000.tar.gz");
    expect(r2.stdout).toContain("torhq-20260101-000000-2.tar.gz");

    // Both archives are usable, each with its own db/env pair, so neither was
    // silently overwritten by the other run's tarball.
    const archives = ["torhq-20260101-000000.tar.gz", "torhq-20260101-000000-2.tar.gz"];
    const stamps = ["torhq-20260101-000000", "torhq-20260101-000000-2"];
    for (const [i, stamp] of stamps.entries()) {
      const out = join(root, `out${i}`);
      mkdirSync(out);
      const t = spawnSync("tar", ["-xzf", join(dest, archives[i]), "-C", out], { encoding: "utf8" });
      expect(t.status, t.stderr).toBe(0);
      expect(list(out).sort()).toEqual([`${stamp}.db`, `${stamp}.env`]);
      const db = new Database(join(out, `${stamp}.db`), { readonly: true });
      const row = db.prepare("select count(*) c from users").get() as { c: number };
      db.close();
      expect(row.c).toBe(1);
    }
  });
});
