import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { initDb, getDb } = await import("../server/src/db/index.js");
const { runMigrations } = await import("../server/src/db/migrate.js");
const { upsertLibrary, deleteLibrary } = await import("../server/src/config/store.js");
const { wantedItems, jobs } = await import("../server/src/db/schema.js");
const { enqueue } = await import("../server/src/queue/queue.js");
const { eq } = await import("drizzle-orm");
const W = await import("../server/src/lib/wanted.js");

// Temp data dir + temp library dirs only; qBittorrent is a stub.
let root: string;
const torrent = (over: Record<string, unknown> = {}) => ({
  hash: "h1", name: "Dune", progress: 1, state: "uploading", tags: "", savePath: "", contentPath: "", addedOn: 1, ...over,
}) as any;
let torrents: any[] = [];
const deps = () => ({ qb: () => ({ torrents: async () => torrents }), approvedRoots: [root] });

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "torhq-wanted-"));
  for (const d of ["data", "dl", "library/books", "staging/books", "library/abs", "staging/abs"]) mkdirSync(join(root, d), { recursive: true });
  initDb(join(root, "data"));
  runMigrations();
  upsertLibrary(lib({}));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => { getDb().delete(wantedItems).run(); torrents = []; });

const lib = (over: Record<string, unknown>) => ({
  key: "books", label: "Books", kind: "books", targetService: "kavita",
  destPath: join(root, "library/books"), stagingPath: join(root, "staging/books"), rescan: false, importMode: "move", ...over,
}) as any;

describe("createWanted", () => {
  it("creates a requested item and logs it", () => {
    const { item, existing } = W.createWanted({ title: "Dune", author: "Frank Herbert", requestedBy: "alice" });
    expect(existing).toBe(false);
    expect(item).toMatchObject({ kind: "book", status: "requested", title: "Dune", author: "Frank Herbert", requestedBy: "alice" });
    expect(W.getWanted(item.id)?.id).toBe(item.id);
  });

  it("de-duplicates by normalised title+author and by external id, within a kind", () => {
    const a = W.createWanted({ title: "Dune", author: "Frank Herbert", requestedBy: "alice", externalId: "OL1W" }).item;
    const b = W.createWanted({ title: "  DUNE!! ", author: "frank  herbert", requestedBy: "bob" });
    expect(b).toMatchObject({ existing: true }); expect(b.item.id).toBe(a.id);
    const c = W.createWanted({ title: "Other title", requestedBy: "bob", externalId: "OL1W" });
    expect(c.item.id).toBe(a.id);
    const audio = W.createWanted({ kind: "audiobook", title: "Dune", author: "Frank Herbert", requestedBy: "bob" });
    expect(audio.existing).toBe(false);
  });

  it("allows a new request after the earlier one was declined", () => {
    const a = W.createWanted({ title: "Dune", requestedBy: "alice" }).item;
    W.declineWanted(a.id, "admin");
    expect(W.getWanted(a.id)!.status).toBe("declined");
    expect(W.createWanted({ title: "Dune", requestedBy: "alice" }).existing).toBe(false);
  });
});

describe("listing and lookups", () => {
  it("lists newest first, optionally per requester, and finds by external id and kind", () => {
    const a = W.createWanted({ title: "A", requestedBy: "alice", externalId: "X" }).item;
    getDb().update(wantedItems).set({ createdAt: 1000 }).run();
    const b = W.createWanted({ title: "B", requestedBy: "bob" }).item;
    expect(W.listWanted().map((w) => w.id)).toEqual([b.id, a.id]);
    expect(W.listWanted("alice").map((w) => w.id)).toEqual([a.id]);
    expect(W.wantedByExternalId("X")?.id).toBe(a.id);
    expect(W.wantedByExternalId("X", "game")).toBeUndefined();
  });

  it("tagFor is stable", () => { expect(W.tagFor("abc")).toBe("torhq-wanted-abc"); });
});

describe("markGrabbed", () => {
  it("records the grab and resets any earlier torrent/preview", () => {
    const a = W.createWanted({ title: "Dune", requestedBy: "alice" }).item;
    getDb().update(wantedItems).set({ torrentHash: "old", sourcePath: "/x", previewJson: "{}", libraryKey: "k", error: "boom" }).run();
    W.markGrabbed(a.id, { releaseTitle: "R".repeat(600), releaseFormat: "epub", category: "torhq-books" });
    expect(W.getWanted(a.id)).toMatchObject({
      status: "grabbed", releaseFormat: "epub", qbCategory: "torhq-books", torrentTag: W.tagFor(a.id),
      torrentHash: null, sourcePath: null, previewJson: null, libraryKey: null, error: null,
    });
    expect(W.getWanted(a.id)!.releaseTitle).toHaveLength(512);
  });
});

describe("library lookup", () => {
  it("picks the first kavita books library and the first audiobookshelf audiobooks library", () => {
    const libs = [
      lib({ key: "m", kind: "movies", targetService: "radarr" }),
      lib({ key: "b-other", targetService: "calibreweb" }),
      lib({ key: "b", }),
      lib({ key: "ab", kind: "audiobooks", targetService: "audiobookshelf" }),
    ];
    expect(W.findBooksLibrary(libs)?.key).toBe("b");
    expect(W.findAudiobooksLibrary(libs)?.key).toBe("ab");
    expect(W.findBooksLibrary([])).toBeUndefined();
    expect(W.findAudiobooksLibrary(libs.slice(0, 3))).toBeUndefined();
  });
});

function grabbed(over: Record<string, unknown> = {}) {
  const a = W.createWanted({ title: "Dune", author: "Frank Herbert", requestedBy: "alice", ...over } as any).item;
  W.markGrabbed(a.id, { releaseTitle: "Dune epub", releaseFormat: "epub", category: "torhq-books" });
  return a;
}

describe("reconcileWanted", () => {
  it("does nothing when qBittorrent is not configured", async () => {
    const a = grabbed();
    expect(await W.reconcileWanted({ qb: () => null, approvedRoots: [root] })).toEqual({ ready: 0, imported: 0, failed: 0 });
    expect(W.getWanted(a.id)!.status).toBe("grabbed");
  });

  it("keeps waiting while the download is incomplete or still moving, and pins the hash", async () => {
    const a = grabbed();
    torrents = [torrent({ progress: 0.5, tags: W.tagFor(a.id) })];
    await W.reconcileWanted(deps());
    expect(W.getWanted(a.id)).toMatchObject({ status: "grabbed", torrentHash: "h1" });
    torrents = [torrent({ state: "moving", tags: W.tagFor(a.id) })];
    await W.reconcileWanted(deps());
    expect(W.getWanted(a.id)!.status).toBe("grabbed");
  });

  it("builds a dry-run preview for a finished single-file download without moving it", async () => {
    const a = grabbed();
    const file = join(root, "dl", "dune.epub");
    writeFileSync(file, "x");
    torrents = [torrent({ tags: W.tagFor(a.id), contentPath: file })];
    expect(await W.reconcileWanted(deps())).toEqual({ ready: 1, imported: 0, failed: 0 });
    const w = W.getWanted(a.id)!;
    expect(w).toMatchObject({ status: "ready", libraryKey: "books", sourcePath: file });
    expect(W.previewOf(w)).toMatchObject({ targetName: "Dune - Frank Herbert.epub" });
    expect(existsSync(file)).toBe(true);
    expect(existsSync(join(root, "library/books", "Dune - Frank Herbert.epub"))).toBe(false);
  });

  it("names a finished folder download without an extension", async () => {
    const a = grabbed();
    const dir = join(root, "dl", "dune-folder");
    mkdirSync(dir); writeFileSync(join(dir, "a.epub"), "x");
    torrents = [torrent({ tags: W.tagFor(a.id), contentPath: dir })];
    await W.reconcileWanted(deps());
    expect(W.previewOf(W.getWanted(a.id)!)!.targetName).toBe("Dune - Frank Herbert");
  });

  it("lays audiobooks out as Author/Title", async () => {
    upsertLibrary(lib({ key: "abs", kind: "audiobooks", targetService: "audiobookshelf", destPath: join(root, "library/abs"), stagingPath: join(root, "staging/abs") }));
    const a = grabbed({ kind: "audiobook" });
    const dir = join(root, "dl", "ab-folder");
    mkdirSync(dir); writeFileSync(join(dir, "1.mp3"), "x");
    torrents = [torrent({ tags: W.tagFor(a.id), contentPath: dir })];
    await W.reconcileWanted(deps());
    expect(W.getWanted(a.id)).toMatchObject({ status: "ready", libraryKey: "abs" });
    expect(W.previewOf(W.getWanted(a.id)!)).toMatchObject({ targetName: "Dune", destSubdir: "Frank Herbert" });
  });

  it("marks a finished game download imported without any library", async () => {
    const a = grabbed({ kind: "game" });
    torrents = [torrent({ tags: W.tagFor(a.id) })];
    expect(await W.reconcileWanted(deps())).toMatchObject({ imported: 1 });
    expect(W.getWanted(a.id)!.status).toBe("imported");
  });

  it("records an explanatory error and stays grabbed when no books library is set up", async () => {
    deleteLibrary("books");
    try {
      const a = grabbed();
      const file = join(root, "dl", "nolib.epub"); writeFileSync(file, "x");
      torrents = [torrent({ tags: W.tagFor(a.id), contentPath: file })];
      await W.reconcileWanted(deps());
      expect(W.getWanted(a.id)).toMatchObject({ status: "grabbed" });
      expect(W.getWanted(a.id)!.error).toMatch(/No books library/);
    } finally { upsertLibrary(lib({})); }
  });

  it("fails a grab whose torrent vanished, but only after five minutes", async () => {
    const a = grabbed();
    torrents = [];
    await W.reconcileWanted(deps());
    expect(W.getWanted(a.id)!.status).toBe("grabbed");
    getDb().update(wantedItems).set({ updatedAt: Date.now() - 6 * 60_000 }).run();
    expect(await W.reconcileWanted(deps())).toMatchObject({ failed: 1 });
    expect(W.getWanted(a.id)).toMatchObject({ status: "failed", error: "the torrent is no longer in qBittorrent" });
  });

  it("follows the newest torrent carrying the tag when no hash is pinned", async () => {
    const a = grabbed();
    torrents = [torrent({ hash: "old", tags: W.tagFor(a.id), addedOn: 1, progress: 0.1 }), torrent({ hash: "new", tags: W.tagFor(a.id), addedOn: 9, progress: 0.2 })];
    await W.reconcileWanted(deps());
    expect(W.getWanted(a.id)!.torrentHash).toBe("new");
  });

  it("moves an importing item to imported or failed from its job status, and leaves running jobs alone", async () => {
    const mk = (title: string, status: string, lastError?: string) => {
      const w = grabbed({ title });
      const j = enqueue({ type: "manual_intake", payload: { libraryKey: "books", sourcePath: join(root, "dl", title) }, idempotencyKey: `t:${title}` });
      getDb().update(jobs).set({ status, lastError: lastError ?? null } as any).where(eq(jobs.id, j.id)).run();
      getDb().update(wantedItems).set({ status: "importing", jobId: j.id }).where(eq(wantedItems.id, w.id)).run();
      return w.id;
    };
    const done = mk("Done", "completed"), dead = mk("Dead", "dead", "disk full"), busy = mk("Busy", "running");
    expect(await W.reconcileWanted(deps())).toEqual({ ready: 0, imported: 1, failed: 1 });
    expect(W.getWanted(done)!.status).toBe("imported");
    expect(W.getWanted(dead)).toMatchObject({ status: "failed", error: "disk full" });
    expect(W.getWanted(busy)!.status).toBe("importing");
  });
});

describe("approveWanted", () => {
  it("404s on an unknown id and 409s unless the item is ready", async () => {
    await expect(W.approveWanted("nope", [root], "admin")).rejects.toMatchObject({ statusCode: 404 });
    const a = grabbed();
    await expect(W.approveWanted(a.id, [root], "admin")).rejects.toMatchObject({ statusCode: 409 });
  });

  it("queues one intake job for a ready item and marks it importing", async () => {
    const a = grabbed();
    const file = join(root, "dl", "approve.epub"); writeFileSync(file, "x");
    torrents = [torrent({ tags: W.tagFor(a.id), contentPath: file })];
    await W.reconcileWanted(deps());
    const { jobId } = await W.approveWanted(a.id, [root], "admin");
    expect(W.getWanted(a.id)).toMatchObject({ status: "importing", jobId, error: null });
    await expect(W.approveWanted(a.id, [root], "admin")).rejects.toMatchObject({ statusCode: 409 });
    expect(existsSync(file)).toBe(true); // approval queues; it does not move anything itself
  });

  it("422s and falls back to grabbed when the source vanished after the preview", async () => {
    const a = grabbed();
    const file = join(root, "dl", "gone.epub"); writeFileSync(file, "x");
    torrents = [torrent({ tags: W.tagFor(a.id), contentPath: file })];
    await W.reconcileWanted(deps());
    rmSync(file);
    await expect(W.approveWanted(a.id, [root], "admin")).rejects.toMatchObject({ statusCode: 422 });
    expect(W.getWanted(a.id)!.status).toBe("grabbed");
  });
});
