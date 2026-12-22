import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const VERSION_RE = /^\d{4}\.\d{2}\.\d{2}$/;

export const VERSION_FILE = resolve(dirname(fileURLToPath(import.meta.url)), "../../../VERSION");

export function readVersion(file: string = VERSION_FILE): string {
  const v = readFileSync(file, "utf8").trim();
  if (!VERSION_RE.test(v)) throw new Error(`${file}: expected YYYY.MM.DD, got "${v}"`);
  return v;
}

export const APP_VERSION = readVersion();
