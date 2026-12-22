import { httpJson, basicAuth, HttpError } from "./http.js";
import type { AdapterConfig, HealthResult, ServiceAdapter } from "./types.js";

export class CalibreWebAdapter implements ServiceAdapter {
  readonly kind = "calibreweb";
  readonly status = "functional" as const;
  constructor(private cfg: AdapterConfig) {}

  private hdr() { return { authorization: basicAuth(this.cfg.secret), accept: "application/atom+xml" }; }

  async health(): Promise<HealthResult> {
    const start = Date.now();
    try {
      await httpJson(this.cfg.baseUrl, "/opds/", { headers: this.hdr() });
      return { healthy: true, detail: "OPDS reachable", latencyMs: Date.now() - start };
    } catch (e) {
      const detail = e instanceof HttpError && e.statusCode === 401
        ? "the username:password was rejected (is OPDS enabled for this account?)"
        : (e as Error).message;
      return { healthy: false, detail, latencyMs: Date.now() - start };
    }
  }

  async searchTitles(term: string): Promise<string[]> {
    const feed = await httpJson<string>(this.cfg.baseUrl, `/opds/search/${encodeURIComponent(term)}`, { headers: this.hdr() });
    return parseOpdsTitles(typeof feed === "string" ? feed : "");
  }
}

const decode = (s: string) => s
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'")
  .replace(/&#(x[0-9a-fA-F]+|[0-9]+);/g, (ref, code: string) => {
    const cp = code[0] === "x" ? parseInt(code.slice(1), 16) : parseInt(code, 10);
    if (!Number.isInteger(cp) || cp < 0 || cp > 0x10ffff) return ref;
    try {
      return String.fromCodePoint(cp);
    } catch {
      return ref;
    }
  })
  .replace(/&amp;/g, "&");

export function parseOpdsTitles(xml: string): string[] {
  const out: string[] = [];
  for (const entry of xml.matchAll(/<entry[\s>][\s\S]*?<\/entry>/g)) {
    const t = /<title[^>]*>([\s\S]*?)<\/title>/.exec(entry[0]);
    if (t?.[1]) out.push(decode(t[1].trim()));
  }
  return out;
}
