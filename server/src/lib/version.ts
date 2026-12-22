import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The app version. The repo-root `VERSION` file (YYYY.MM.DD) is the single
 * source; this module only reads it. server/src/lib and server/dist/lib are the
 * same depth, so the path is identical in dev (tsx) and in the built server.
 * There is deliberately no fallback constant: a missing or malformed file is a
 * broken install and must fail loudly at startup.
 */
const VERSION_RE = /^\d{4}\.\d{2}\.\d{2}$/;

export const VERSION_FILE = resolve(dirname(fileURLToPath(import.meta.url)), "../../../VERSION");

export function readVersion(file: string = VERSION_FILE): string {
  const v = readFileSync(file, "utf8").trim();
  if (!VERSION_RE.test(v)) throw new Error(`${file}: expected YYYY.MM.DD, got "${v}"`);
  return v;
}

export const APP_VERSION = readVersion();
