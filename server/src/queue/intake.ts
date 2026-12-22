import { promises as fs } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { join, basename } from "node:path";
import type { Stats } from "node:fs";
import { Buffer } from "node:buffer";
import { getLibrary } from "../config/store.js";
import { getAdapter } from "../adapters/registry.js";
import { NavidromeAdapter } from "../adapters/navidrome.js";
import { KavitaAdapter } from "../adapters/kavita.js";
import { AudiobookshelfAdapter } from "../adapters/audiobookshelf.js";
import type { Library } from "../db/schema.js";
import { safeResolve, safeFilename, PathValidationError } from "../security/paths.js";
import { logActivity } from "../lib/activity.js";

export type ImportMode = "move" | "link";

export function importMode(lib: Pick<Library, "importMode">): ImportMode {
  return lib.importMode === "link" ? "link" : "move";
}

export interface IntakePayload {
  libraryKey: string;
  sourcePath: string;
  targetName?: string;
  destSubdir?: string;
}

export interface IntakePreview {
  libraryKey: string;
  sourcePath: string;
  destPath: string;
  importMode: ImportMode;
  entries: Array<{ name: string; size: number; isDir: boolean }>;
  totalBytes: number;
  warnings: string[];
}

interface ResolvedPaths {
  lib: Library;
  destBase: string;
  destPath: string;
  stagingBase: string;
  finalName: string;
  source: string | null;
}

function resolvePaths(
  payload: IntakePayload,
  approvedRoots: string[],
  opts: { requireSource: boolean },
): ResolvedPaths {
  const lib = getLibrary(payload.libraryKey);
  if (!lib) throw new Error(`Unknown library: ${payload.libraryKey}`);

  const destBase = safeResolve(lib.destPath, approvedRoots, { mustExist: false });
  const stagingBase = safeResolve(lib.stagingPath, approvedRoots, { mustExist: false });

  const finalName = safeFilename(payload.targetName ?? basename(payload.sourcePath));
  const subdirs = (payload.destSubdir ?? "").split("/").filter((s) => s.trim() !== "").map(safeFilename);
  const destDir = join(destBase, ...subdirs);
  const destPath = join(destDir, finalName);
  safeResolve(destPath, approvedRoots, { mustExist: false });

  let source: string | null = null;
  if (opts.requireSource) {
    source = safeResolve(payload.sourcePath, approvedRoots, { mustExist: true });
  } else {
    try {
      source = safeResolve(payload.sourcePath, approvedRoots, { mustExist: true });
    } catch {
      source = null;
    }
  }

  return { lib, destBase: destDir, destPath, stagingBase, finalName, source };
}

export async function previewIntake(
  payload: IntakePayload,
  approvedRoots: string[],
): Promise<IntakePreview> {
  const { lib, destPath, source } = resolvePaths(payload, approvedRoots, { requireSource: true });
  const src = source!;
  const mode = importMode(lib);
  const warnings: string[] = [];
  if (mode === "move") warnings.push("The source will be deleted once the import completes.");

  const entries: IntakePreview["entries"] = [];
  let totalBytes = 0;
  const stat = await fs.lstat(src);
  if (stat.isDirectory()) {
    for (const name of await fs.readdir(src)) {
      const p = join(src, name);
      const st = await fs.lstat(p);
      if (st.isSymbolicLink()) continue;
      entries.push({ name, size: st.size, isDir: st.isDirectory() });
      totalBytes += st.size;
    }
    const links = await findSymlinks(src);
    for (const rel of links.slice(0, 20)) warnings.push(`Skipping symlink: ${rel}`);
    if (links.length > 20) warnings.push(`and ${links.length - 20} more symlinks skipped`);
  } else {
    entries.push({ name: basename(src), size: stat.size, isDir: false });
    totalBytes = stat.size;
  }
  if (src !== destPath && await exists(destPath)) {
    warnings.push(
      await sameContent(src, destPath)
        ? `The destination already exists and holds the same files: ${destPath}. ` +
          `Nothing new will be imported` +
          (mode === "move" ? "; the source will be deleted as a duplicate." : ".")
        : `The destination already exists and holds different files: ${destPath}. ` +
          `This import will fail and nothing will be deleted. Choose another name, or ` +
          `move the existing item out of the library first.`,
    );
  }
  return { libraryKey: lib.key, sourcePath: src, destPath, importMode: mode, entries, totalBytes, warnings };
}

async function findSymlinks(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (abs: string, rel: string): Promise<void> => {
    for (const name of (await fs.readdir(abs)).sort()) {
      const p = join(abs, name);
      const r = rel ? `${rel}/${name}` : name;
      const st = await fs.lstat(p);
      if (st.isSymbolicLink()) out.push(r);
      else if (st.isDirectory()) await walk(p, r);
    }
  };
  await walk(root, "");
  return out;
}

async function exists(path: string): Promise<boolean> {
  try { await fs.lstat(path); return true; } catch { return false; }
}

async function fileInfos(path: string): Promise<Map<string, Stats>> {
  const out = new Map<string, Stats>();
  const walk = async (abs: string, rel: string): Promise<void> => {
    const st: Stats = await fs.lstat(abs);
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      for (const name of await fs.readdir(abs)) await walk(join(abs, name), rel ? `${rel}/${name}` : name);
      return;
    }
    out.set(rel, st);
  };
  await walk(path, "");
  return out;
}

async function sameBytes(a: string, b: string): Promise<boolean> {
  const [fa, fb] = [await fs.open(a, "r"), await fs.open(b, "r")];
  try {
    const bufA = Buffer.allocUnsafe(1 << 20);
    const bufB = Buffer.allocUnsafe(1 << 20);
    for (;;) {
      const [ra, rb] = [
        await readFull(fa, bufA),
        await readFull(fb, bufB),
      ];
      if (ra !== rb) return false;
      if (ra === 0) return true;
      if (!bufA.subarray(0, ra).equals(bufB.subarray(0, rb))) return false;
    }
  } finally {
    await fa.close();
    await fb.close();
  }
}

async function readFull(fh: FileHandle, buf: Buffer): Promise<number> {
  let n = 0;
  while (n < buf.length) {
    const { bytesRead } = await fh.read(buf, n, buf.length - n, null);
    if (bytesRead === 0) break;
    n += bytesRead;
  }
  return n;
}

async function sameContent(source: string, dest: string): Promise<boolean> {
  const [a, b] = await Promise.all([fileInfos(source), fileInfos(dest)]);
  if (a.size !== b.size) return false;
  for (const [rel, sa] of a) {
    const sb = b.get(rel);
    if (!sb || sb.size !== sa.size) return false;
  }
  for (const [rel, sa] of a) {
    const sb = b.get(rel)!;
    if (sa.dev === sb.dev && sa.ino === sb.ino) continue;
    const pa = rel ? join(source, rel) : source;
    const pb = rel ? join(dest, rel) : dest;
    if (!(await sameBytes(pa, pb))) return false;
  }
  return true;
}

async function linkTree(src: string, dest: string): Promise<void> {
  const st = await fs.lstat(src);
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    await fs.mkdir(dest, { recursive: true });
    for (const name of await fs.readdir(src)) await linkTree(join(src, name), join(dest, name));
    return;
  }
  if (!st.isFile()) throw new Error(`Cannot hardlink ${basename(src)}: not a regular file, directory, or symlink.`);
  await fs.link(src, dest);
}

function explainLinkFailure(err: unknown, source: string, stagingBase: string): Error {
  const code = (err as NodeJS.ErrnoException)?.code;
  if (code === "EXDEV") {
    return new Error(
      `Cannot hardlink ${source} into ${stagingBase}: they are on different filesystems. ` +
      `A hardlink import requires the source, the staging directory and the library to ` +
      `live on one filesystem. Either put them on the same one, or switch this library ` +
      `to move mode — but note that move mode deletes the source.`,
    );
  }
  if (code === "EPERM" || code === "EACCES") {
    return new Error(
      `Cannot hardlink ${source} into ${stagingBase}: permission denied. Hardlinking needs ` +
      `write access to the staging directory and read access to the source; some ` +
      `filesystems (and NFS exports without the right options) refuse links outright.`,
    );
  }
  if (code === "EMLINK") {
    return new Error(`Cannot hardlink ${source}: the file already has the maximum number of links this filesystem allows.`);
  }
  return err as Error;
}

export async function runIntake(
  jobId: string,
  payload: IntakePayload,
  approvedRoots: string[],
  masterKey: Buffer,
): Promise<{ destPath: string; alreadyImported: boolean }> {
  const { lib, destBase, destPath, stagingBase, finalName, source } =
    resolvePaths(payload, approvedRoots, { requireSource: false });
  const mode = importMode(lib);

  if (await exists(destPath)) {
    if (source && source !== destPath && !(await sameContent(source, destPath))) {
      const message =
        `Cannot import ${finalName}: the library already has a different item at ${destPath}. ` +
        `The import was stopped and nothing was deleted; the download is still at ${source}. ` +
        `Import it under another name, or move the existing item out of the library first.`;
      logActivity({ kind: "failed", jobId, service: lib.targetService, message });
      throw new Error(message);
    }
    logActivity({ kind: "info", jobId, service: lib.targetService, message: `Destination already present, skipping import: ${finalName}` });
    if (mode === "move" && source && source !== destPath) {
      await fs.rm(source, { recursive: true, force: true }).catch(() => {});
    }
    await maybeRescan(lib, jobId, masterKey);
    logActivity({ kind: "imported", jobId, service: lib.targetService, message: `Imported ${finalName} (already present)` });
    return { destPath, alreadyImported: true };
  }

  if (!source) {
    throw new PathValidationError(`Source not found and destination absent: ${payload.sourcePath}`, "NOT_FOUND");
  }

  const workDir = join(stagingBase, `.intake-${jobId}`);
  const staged = join(workDir, finalName);
  logActivity({
    kind: "importing", jobId, service: lib.targetService,
    message: mode === "link" ? `Linking ${finalName}` : `Staging ${finalName}`,
  });
  await fs.rm(workDir, { recursive: true, force: true });
  await fs.mkdir(workDir, { recursive: true });
  try {
    if (mode === "link") {
      try {
        await linkTree(source, staged);
      } catch (err) {
        throw explainLinkFailure(err, source, stagingBase);
      }
    } else {
      await fs.cp(source, staged, {
        recursive: true,
        filter: async (from) => !(await fs.lstat(from)).isSymbolicLink(),
      });
    }

    await fs.mkdir(destBase, { recursive: true });
    logActivity({ kind: "importing", jobId, service: lib.targetService, message: `Committing to ${destPath}` });
    try {
      await fs.rename(staged, destPath);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "EXDEV") {
        throw new Error(
          `Staging directory and destination are on different filesystems, so the ` +
          `import cannot be revealed atomically. Put the library's staging path on the ` +
          `same filesystem as its destination (both inside an approved root).`,
        );
      }
      throw err;
    }
  } finally {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }

  if (mode === "move") await fs.rm(source, { recursive: true, force: true }).catch(() => {});

  await maybeRescan(lib, jobId, masterKey);

  logActivity({
    kind: "imported", jobId, service: lib.targetService,
    message: mode === "link" ? `Imported ${finalName} (source kept)` : `Imported ${finalName}`,
  });
  return { destPath, alreadyImported: false };
}

async function maybeRescan(lib: Library, jobId: string, masterKey: Buffer): Promise<void> {
  if (!lib.rescan) return;
  try {
    await requestRescan(lib, masterKey);
  } catch (e) {
    logActivity({ kind: "info", jobId, service: lib.targetService, message: `Rescan request failed: ${(e as Error).message}` });
  }
}

async function requestRescan(lib: Library, masterKey: Buffer): Promise<void> {
  if (lib.targetService === "navidrome") {
    const a = getAdapter("navidrome", masterKey) as NavidromeAdapter | null;
    if (a) await a.startScan();
  } else if (lib.targetService === "audiobookshelf") {
    const a = getAdapter("audiobookshelf", masterKey) as AudiobookshelfAdapter | null;
    if (a) await a.scanLibrary();
  } else if (lib.targetService === "kavita") {
    const a = getAdapter("kavita", masterKey) as KavitaAdapter | null;
    if (a) await a.scanLibrary();
  }
}

export { PathValidationError };
