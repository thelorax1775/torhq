import { realpathSync, lstatSync } from "node:fs";
import { resolve, sep, isAbsolute, join, dirname, basename } from "node:path";

export class PathValidationError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = "PathValidationError";
  }
}

function withSep(p: string): string {
  return p.endsWith(sep) ? p : p + sep;
}

export function isWithinRoot(candidate: string, root: string): boolean {
  const c = resolve(candidate);
  const r = resolve(root);
  if (c === r) return true;
  return c.startsWith(withSep(r));
}

export function isWithinApprovedRoots(candidate: string, roots: string[]): boolean {
  return roots.some((r) => isWithinRoot(candidate, r));
}

export interface ResolveOptions {
  mustExist?: boolean;
  denySymlinks?: boolean;
}

export function safeResolve(
  inputPath: string,
  approvedRoots: string[],
  opts: ResolveOptions = {},
): string {
  const { mustExist = true, denySymlinks = true } = opts;

  if (!inputPath || typeof inputPath !== "string") {
    throw new PathValidationError("Empty path", "EMPTY");
  }
  if (inputPath.includes("\0")) {
    throw new PathValidationError("Null byte in path", "NULL_BYTE");
  }
  if (!isAbsolute(inputPath)) {
    throw new PathValidationError("Path must be absolute", "NOT_ABSOLUTE");
  }

  const lexical = resolve(inputPath);

  if (!isWithinApprovedRoots(lexical, approvedRoots)) {
    throw new PathValidationError(
      `Path escapes approved roots: ${lexical}`,
      "OUTSIDE_ROOT",
    );
  }

  let real: string;
  try {
    real = realpathSync(lexical);
  } catch (err: unknown) {
    if (mustExist) {
      throw new PathValidationError(`Path does not exist: ${lexical}`, "NOT_FOUND");
    }
    let ancestor = lexical;
    const rest: string[] = [];
    for (;;) {
      let present = true;
      try { lstatSync(ancestor); } catch { present = false; }
      if (present) {
        try {
          const realAncestor = realpathSync(ancestor);
          if (!isWithinApprovedRoots(realAncestor, approvedRoots)) {
            throw new PathValidationError(
              `Symlink target escapes approved roots: ${realAncestor}`,
              "SYMLINK_ESCAPE",
            );
          }
          return rest.length ? join(realAncestor, ...rest) : realAncestor;
        } catch (e) {
          if (e instanceof PathValidationError) throw e;
          throw new PathValidationError(`Broken symlink in path: ${ancestor}`, "SYMLINK_ESCAPE");
        }
      }
      const parent = dirname(ancestor);
      if (parent === ancestor) return lexical;
      rest.unshift(basename(ancestor));
      ancestor = parent;
    }
  }

  if (!isWithinApprovedRoots(real, approvedRoots)) {
    throw new PathValidationError(
      `Symlink target escapes approved roots: ${real}`,
      "SYMLINK_ESCAPE",
    );
  }

  if (denySymlinks) {
    try {
      if (lstatSync(lexical).isSymbolicLink() && real !== lexical) {
        throw new PathValidationError(`Symlink not allowed: ${lexical}`, "SYMLINK");
      }
    } catch (e) {
      if (e instanceof PathValidationError) throw e;
    }
  }

  return real;
}

export function safeFilename(name: string): string {
  const base = name.replace(/^.*[\\/]/, "");
  const cleaned = base
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/[<>:"|?*]/g, "_")
    .replace(/\s+/g, " ")
    .replace(/^\.+/, "")
    .trim();
  if (!cleaned || cleaned === "." || cleaned === "..") {
    throw new PathValidationError("Invalid filename", "BAD_FILENAME");
  }
  return cleaned.slice(0, 255);
}
