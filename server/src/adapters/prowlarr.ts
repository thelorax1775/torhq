import { httpJson } from "./http.js";
import type { AdapterConfig, HealthResult, ServiceAdapter } from "./types.js";

export interface ProwlarrCategory {
  id: number;
  name: string;
}

export interface ProwlarrIndexer {
  id: number;
  name: string;
  enable: boolean;
  protocol: string;
  categories: ProwlarrCategory[];
}

export interface ProwlarrRelease {
  guid: string;
  indexerId: number;
  indexer: string;
  title: string;
  size: number | null;
  seeders: number | null;
  leechers: number | null;
  protocol: "torrent" | "usenet";
  publishDate: string | null;
  categories: ProwlarrCategory[];
  infoUrl?: string;
  magnetUrl?: string;
  downloadUrl?: string;
}

export interface ProwlarrSearchOptions {
  indexerIds?: number[];
  categories?: number[];
  limit?: number;
}

const DEFAULT_SEARCH_LIMIT = 100;

export class ProwlarrAdapter implements ServiceAdapter {
  readonly kind = "prowlarr";
  readonly status = "functional" as const;
  readonly defaultIndexerIds: number[];
  readonly searchLimit: number;

  constructor(private cfg: AdapterConfig) {
    const extra = (cfg.extra ?? {}) as Record<string, unknown>;
    this.defaultIndexerIds = parseIdList(extra.defaultIndexerIds);
    const limit = Number(extra.searchLimit);
    this.searchLimit = Number.isFinite(limit) && limit > 0 ? Math.min(500, Math.max(10, Math.trunc(limit))) : DEFAULT_SEARCH_LIMIT;
  }

  private hdr() { return { "X-Api-Key": this.cfg.secret }; }

  async health(): Promise<HealthResult> {
    const start = Date.now();
    try {
      const s = await httpJson<{ version: string }>(this.cfg.baseUrl, "/api/v1/system/status", { headers: this.hdr() });
      return { healthy: true, version: s.version, latencyMs: Date.now() - start };
    } catch (e) {
      return { healthy: false, detail: (e as Error).message, latencyMs: Date.now() - start };
    }
  }

  async indexers(): Promise<ProwlarrIndexer[]> {
    const list = await httpJson<any[]>(this.cfg.baseUrl, "/api/v1/indexer", { headers: this.hdr() });
    return (Array.isArray(list) ? list : []).map(normalizeIndexer);
  }

  async search(query: string, opts: ProwlarrSearchOptions = {}): Promise<ProwlarrRelease[]> {
    const indexerIds = opts.indexerIds?.length ? opts.indexerIds : this.defaultIndexerIds;
    const params = new URLSearchParams({
      query: query.trim(),
      type: "search",
      limit: String(opts.limit ?? this.searchLimit),
    });
    for (const id of indexerIds) params.append("indexerIds", String(id));
    for (const c of opts.categories ?? []) params.append("categories", String(c));

    const raw = await httpJson<any[]>(this.cfg.baseUrl, `/api/v1/search?${params.toString()}`, {
      headers: this.hdr(),
      timeoutMs: 45000,
    });
    return sortBySeeders(normalizeReleases(raw));
  }

  async grab(guid: string, indexerId: number): Promise<void> {
    await httpJson(this.cfg.baseUrl, "/api/v1/search", {
      method: "POST",
      headers: this.hdr(),
      body: { guid, indexerId },
      timeoutMs: 30000,
    });
  }

  signDownloadUrl(downloadUrl: string, indexerId: number): string {
    let url: URL;
    let base: URL;
    try {
      url = new URL(downloadUrl);
      base = new URL(this.cfg.baseUrl);
    } catch {
      throw new Error("not a valid Prowlarr download URL");
    }
    if (url.origin !== base.origin || !url.pathname.endsWith(`/${indexerId}/download`)) {
      throw new Error("download URL does not belong to this Prowlarr indexer");
    }
    url.searchParams.set("apikey", this.cfg.secret);
    return url.toString();
  }
}


export function normalizeIndexer(raw: any): ProwlarrIndexer {
  return {
    id: Number(raw?.id),
    name: String(raw?.name ?? "unknown"),
    enable: raw?.enable === true,
    protocol: typeof raw?.protocol === "string" ? raw.protocol : "torrent",
    categories: dedupeCategories(flattenCategories(raw?.capabilities?.categories)),
  };
}

export function normalizeReleases(raw: unknown): ProwlarrRelease[] {
  if (!Array.isArray(raw)) return [];
  const out: ProwlarrRelease[] = [];
  for (const r of raw as any[]) {
    const guid = typeof r?.guid === "string" ? r.guid : "";
    const title = typeof r?.title === "string" ? r.title.trim() : "";
    const indexerId = Number(r?.indexerId);
    if (!guid || !title || !Number.isInteger(indexerId)) continue;
    const infoUrl = httpUrl(r?.infoUrl);
    const magnet = magnetUrl(r?.magnetUrl) ?? magnetUrl(guid);
    const downloadUrl = stripApiKey(r?.downloadUrl) ?? (magnet ? undefined : stripApiKey(r?.magnetUrl));
    out.push({
      guid,
      indexerId,
      indexer: typeof r?.indexer === "string" ? r.indexer : "unknown",
      title,
      size: numOrNull(r?.size),
      seeders: numOrNull(r?.seeders),
      leechers: numOrNull(r?.leechers),
      protocol: r?.protocol === "usenet" ? "usenet" : "torrent",
      publishDate: typeof r?.publishDate === "string" ? r.publishDate : null,
      categories: dedupeCategories(topLevelCategories(r?.categories)),
      ...(infoUrl ? { infoUrl } : {}),
      ...(magnet ? { magnetUrl: magnet } : {}),
      ...(downloadUrl ? { downloadUrl } : {}),
    });
  }
  return out;
}

export function sortBySeeders(releases: ProwlarrRelease[]): ProwlarrRelease[] {
  return releases.sort((a, b) => (b.seeders ?? -1) - (a.seeders ?? -1));
}

export function parseIdList(value: unknown): number[] {
  if (typeof value !== "string") return [];
  return value
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p !== "")
    .map((p) => Number(p))
    .filter((n) => Number.isInteger(n) && n >= 0);
}


function topLevelCategories(cats: unknown): ProwlarrCategory[] {
  if (!Array.isArray(cats)) return [];
  return cats
    .filter((c: any) => Number.isInteger(Number(c?.id)))
    .map((c: any) => ({ id: Number(c.id), name: String(c?.name ?? c.id) }));
}

function flattenCategories(cats: unknown): ProwlarrCategory[] {
  const out: ProwlarrCategory[] = [];
  const walk = (list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const c of list as any[]) {
      if (Number.isInteger(Number(c?.id))) out.push({ id: Number(c.id), name: String(c?.name ?? c.id) });
      walk(c?.subCategories);
    }
  };
  walk(cats);
  return out;
}

function dedupeCategories(cats: ProwlarrCategory[]): ProwlarrCategory[] {
  const byId = new Map<number, ProwlarrCategory>();
  for (const c of cats) if (!byId.has(c.id)) byId.set(c.id, c);
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

function numOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function httpUrl(v: unknown): string | undefined {
  if (typeof v !== "string" || !v) return undefined;
  try {
    const u = new URL(v);
    return u.protocol === "http:" || u.protocol === "https:" ? v : undefined;
  } catch {
    return undefined;
  }
}

function magnetUrl(v: unknown): string | undefined {
  return typeof v === "string" && v.startsWith("magnet:?") ? v : undefined;
}

function stripApiKey(v: unknown): string | undefined {
  const url = httpUrl(v);
  if (!url) return undefined;
  const u = new URL(url);
  u.searchParams.delete("apikey");
  return u.toString();
}
