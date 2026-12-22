import { httpJson, HttpError } from "./http.js";
import type { AdapterConfig, HealthResult, ServiceAdapter } from "./types.js";

export function geminiMessage(e: unknown): string {
  if (e instanceof HttpError && e.body) {
    try {
      const parsed = JSON.parse(e.body) as { error?: { message?: string; status?: string } };
      const msg = parsed.error?.message;
      if (msg) return parsed.error?.status ? `${msg} (${parsed.error.status})` : msg;
    } catch {
      const m = /"message"\s*:\s*"([^"]*)"/.exec(e.body);
      if (m?.[1]) return m[1];
      if (e.body.length < 300 && !e.body.trimStart().startsWith("<")) return e.body;
    }
  }
  return e instanceof Error ? e.message : String(e);
}


export interface ReleaseGuess {
  kind: "movie" | "tv" | "music" | "unknown";
  title: string;
  year?: number;
  season?: number;
  confidence: number;
  reasoning?: string;
}

const DEFAULT_MODEL = "gemini-flash-latest";
const DEFAULT_BASE = "https://generativelanguage.googleapis.com";

const MAX_CONCURRENT = 2;
let active = 0;
const waiting: Array<() => void> = [];

async function acquire(): Promise<void> {
  if (active < MAX_CONCURRENT) { active++; return; }
  await new Promise<void>((resolve) => waiting.push(resolve));
  active++;
}
function release(): void {
  active--;
  waiting.shift()?.();
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function retryDelayMs(e: unknown): number | null {
  if (!(e instanceof HttpError) || !e.body) return null;
  try {
    const details = (JSON.parse(e.body) as any)?.error?.details;
    for (const d of Array.isArray(details) ? details : []) {
      const m = /^(\d+(?:\.\d+)?)s$/.exec(String(d?.retryDelay ?? ""));
      const seconds = m?.[1] ? parseFloat(m[1]) : NaN;
      if (Number.isFinite(seconds)) return Math.ceil(seconds * 1000);
    }
  } catch {  }
  return null;
}

async function withRetry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      const status = e instanceof HttpError ? e.statusCode : 0;
      if (i >= attempts - 1 || (status !== 429 && status !== 503)) throw e;
      await sleep(retryDelayMs(e) ?? 1000 * 2 ** i);
    }
  }
}

const RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    kind: { type: "STRING", enum: ["movie", "tv", "music", "unknown"] },
    title: { type: "STRING" },
    year: { type: "INTEGER" },
    season: { type: "INTEGER" },
    confidence: { type: "NUMBER" },
    reasoning: { type: "STRING" },
  },
  required: ["kind", "title", "confidence"],
} as const;

const SYSTEM_PROMPT = [
  "You identify what a torrent release name refers to.",
  "",
  "The input may be a scene-formatted release name, or simply a title as a person",
  "would write it, in any language. Both are normal. A name carrying no",
  "resolution, codec or release group is not thereby unidentifiable.",
  "",
  "Return ONLY the work's title as it would be catalogued, plus its year when the",
  "name gives one. Strip resolution, source, codec, audio, language tags, release",
  "group, and any bracketed site name. When a name carries a transliterated or",
  "translated title alongside an English one, prefer the English one.",
  "",
  "kind: 'movie' for films, 'tv' for series (set season when the name gives one),",
  "'music' for albums or discographies. Use 'unknown' ONLY when the thing is not a",
  "film, series or album at all — software, a game, a book — or when the name is",
  "too mangled to read. Do not answer 'unknown' merely because you are unsure",
  "which title it is: give your best title and a low confidence instead, because a",
  "low-confidence answer can still be checked against the library and a refusal",
  "cannot.",
  "",
  "confidence is your own 0-1 estimate that the title is right. Be honest and use",
  "low values freely; a low-confidence answer is useful and a confident wrong one",
  "is not. Never invent a year you cannot see or infer.",
].join("\n");

export class GeminiAdapter implements ServiceAdapter {
  readonly status = "functional" as const;
  readonly kind = "gemini";

  constructor(private cfg: AdapterConfig) {}

  private get baseUrl(): string {
    return this.cfg.baseUrl?.trim() || DEFAULT_BASE;
  }

  get model(): string {
    const m = this.cfg.extra?.model;
    return typeof m === "string" && m.trim() ? m.trim() : DEFAULT_MODEL;
  }

  private hdr() { return { "x-goog-api-key": this.cfg.secret }; }

  async models(timeoutMs = 15_000): Promise<string[]> {
    const res = await httpJson<{ models?: Array<{ name?: string; supportedGenerationMethods?: string[] }> }>(
      this.baseUrl, "/v1beta/models", { headers: this.hdr(), query: { pageSize: 200 }, timeoutMs },
    );
    return (res.models ?? [])
      .filter((m) => !m.supportedGenerationMethods || m.supportedGenerationMethods.includes("generateContent"))
      .map((m) => (m.name ?? "").replace(/^models\//, ""))
      .filter(Boolean);
  }

  async health(): Promise<HealthResult> {
    const start = Date.now();
    try {
      const available = await this.models(8_000);
      const latencyMs = Date.now() - start;
      if (!available.length) {
        return { healthy: false, detail: "the key reached Google but can use no models", latencyMs };
      }
      if (!available.includes(this.model)) {
        return {
          healthy: false,
          detail: `model "${this.model}" is not available to this key — try: ${available.slice(0, 3).join(", ")}`,
          latencyMs,
        };
      }
      try {
        await this.generate("Probe.2020.1080p");
      } catch (e) {
        return {
          healthy: false,
          detail: `${this.model} is listed but will not answer: ${geminiMessage(e)}`,
          latencyMs: Date.now() - start,
        };
      }
      return {
        healthy: true, version: this.model,
        detail: `${available.length} models available; ${this.model} answered`,
        latencyMs: Date.now() - start,
      };
    } catch (e) {
      return { healthy: false, detail: geminiMessage(e), latencyMs: Date.now() - start };
    }
  }

  async identify(releaseName: string): Promise<ReleaseGuess | null> {
    await acquire();
    try {
      return await withRetry(() => this.generate(releaseName));
    } catch (e) {
      throw new Error(`${this.model}: ${geminiMessage(e)}`);
    } finally {
      release();
    }
  }

  private async generate(releaseName: string): Promise<ReleaseGuess | null> {
    const res = await httpJson<any>(
      this.baseUrl, `/v1beta/models/${encodeURIComponent(this.model)}:generateContent`,
      {
        method: "POST",
        headers: this.hdr(),
        timeoutMs: 30_000,
        body: {
          systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
          contents: [{ role: "user", parts: [{ text: releaseName.slice(0, 512) }] }],
          generationConfig: {
            temperature: 0,
            responseMimeType: "application/json",
            responseSchema: RESPONSE_SCHEMA,
            maxOutputTokens: 256,
          },
        },
      },
    );
    return parseGuess(res);
  }
}

function extractJson(res: any): any {
  const parts = res?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return null;

  const texts: string[] = [];
  for (const p of parts) {
    if (p?.thought) continue;
    if (typeof p?.text === "string" && p.text.trim()) texts.push(p.text);
  }
  if (!texts.length) {
    for (const p of parts) {
      if (typeof p?.text === "string" && p.text.trim()) texts.push(p.text);
    }
  }

  for (const candidate of [...texts, texts.join("")]) {
    try {
      return JSON.parse(candidate);
    } catch {  }
    const brace = /\{[\s\S]*\}/.exec(candidate);
    if (brace) {
      try { return JSON.parse(brace[0]); } catch {  }
    }
  }
  return null;
}

export function parseGuess(res: any): ReleaseGuess | null {
  const raw = extractJson(res);
  if (!raw) return null;

  const title = typeof raw?.title === "string" ? raw.title.trim() : "";
  if (!title) return null;

  const kind = ["movie", "tv", "music", "unknown"].includes(raw?.kind) ? raw.kind : "unknown";
  if (kind === "unknown") return null;

  const year = Number.isInteger(raw?.year) && raw.year > 1870 && raw.year < 2200 ? raw.year : undefined;
  const season = Number.isInteger(raw?.season) && raw.season >= 0 && raw.season < 1000 ? raw.season : undefined;
  const confidence = typeof raw?.confidence === "number" && raw.confidence >= 0 && raw.confidence <= 1
    ? raw.confidence
    : 0.5;

  return {
    kind,
    title,
    year,
    season: kind === "tv" ? season : undefined,
    confidence,
    reasoning: typeof raw?.reasoning === "string" ? raw.reasoning.slice(0, 240) : undefined,
  };
}
