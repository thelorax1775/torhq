import { request } from "undici";
import { httpJson, HttpError } from "./http.js";
import type { AdapterConfig, HealthResult, ServiceAdapter } from "./types.js";

export interface QbTorrent {
  hash: string;
  name: string;
  category: string;
  state: string;
  progress: number;
  dlspeed: number;
  upspeed: number;
  size: number;
  eta: number;
  savePath: string;
  contentPath: string;
  ratio: number;
  addedOn: number;
  completionOn?: number;
  lastActivity?: number;
  tags: string[];
}

export interface QbittorrentTimeouts {
  loginTimeoutMs?: number;
  postTimeoutMs?: number;
}

const DEFAULT_LOGIN_TIMEOUT_MS = 8_000;
const DEFAULT_POST_TIMEOUT_MS = 8_000;

export class QbittorrentAdapter implements ServiceAdapter {
  readonly kind = "qbittorrent";
  readonly status = "functional" as const;
  private cookie: string | null = null;
  private readonly loginTimeoutMs: number;
  private readonly postTimeoutMs: number;
  constructor(private cfg: AdapterConfig, timeouts: QbittorrentTimeouts = {}) {
    this.loginTimeoutMs = timeouts.loginTimeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS;
    this.postTimeoutMs = timeouts.postTimeoutMs ?? DEFAULT_POST_TIMEOUT_MS;
  }

  private creds() {
    const [username, ...rest] = this.cfg.secret.split(":");
    return { username: username ?? "", password: rest.join(":") };
  }

  private async login(): Promise<void> {
    const { username, password } = this.creds();
    const base = this.cfg.baseUrl.endsWith("/") ? this.cfg.baseUrl : this.cfg.baseUrl + "/";
    const res = await request(new URL("api/v2/auth/login", base).toString(), {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", referer: this.cfg.baseUrl },
      body: new URLSearchParams({ username, password }).toString(),
      headersTimeout: this.loginTimeoutMs,
      bodyTimeout: this.loginTimeoutMs,
    }).catch((e) => { throw timeoutError("qBittorrent login", e); });
    const setCookie = res.headers["set-cookie"];
    const raw = Array.isArray(setCookie) ? setCookie[0] : setCookie;
    if (!raw) throw new Error("qBittorrent login failed (no SID cookie)");
    this.cookie = raw.split(";")[0]!;
  }

  private async authed<T>(path: string, query?: Record<string, string | number>): Promise<T> {
    if (!this.cookie) await this.login();
    try {
      return await httpJson<T>(this.cfg.baseUrl, path, { headers: { cookie: this.cookie! }, query });
    } catch (e) {
      this.cookie = null;
      await this.login();
      return httpJson<T>(this.cfg.baseUrl, path, { headers: { cookie: this.cookie! }, query });
    }
  }

  async health(): Promise<HealthResult> {
    const start = Date.now();
    try {
      const v = await this.authed<string>("/api/v2/app/version");
      return { healthy: true, version: String(v).replace(/^v/i, ""), latencyMs: Date.now() - start };
    } catch (e) {
      return { healthy: false, detail: (e as Error).message, latencyMs: Date.now() - start };
    }
  }

  async torrents(category?: string): Promise<QbTorrent[]> {
    const list = await this.authed<any[]>("/api/v2/torrents/info", category ? { category } : undefined);
    return list.map((t) => ({
      hash: t.hash, name: t.name, category: t.category, state: t.state,
      progress: t.progress, dlspeed: t.dlspeed, upspeed: t.upspeed, size: t.size, eta: t.eta,
      savePath: t.save_path ?? "", contentPath: t.content_path ?? "", ratio: t.ratio ?? 0, addedOn: t.added_on ?? 0,
      completionOn: t.completion_on > 0 ? t.completion_on : 0,
      lastActivity: t.last_activity > 0 ? t.last_activity : 0,
      tags: String(t.tags ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    }));
  }

  async transferInfo(): Promise<{ dl_info_speed: number; up_info_speed: number }> {
    return this.authed("/api/v2/transfer/info");
  }

  async categories(): Promise<Record<string, { name: string; savePath: string }>> {
    return this.authed("/api/v2/torrents/categories");
  }

  async preferences(): Promise<Record<string, unknown> & { save_path?: string }> {
    return this.authed("/api/v2/app/preferences");
  }

  async ensureCategory(name: string, savePath: string): Promise<void> {
    await this.postForm("api/v2/torrents/createCategory", { category: name, savePath });
  }

  async addTorrent(input: { url: string; category?: string; paused?: boolean; tags?: string[] }): Promise<void> {
    const form: Record<string, string> = { urls: input.url };
    if (input.category) form.category = input.category;
    if (input.tags?.length) form.tags = input.tags.join(",");
    if (input.paused) form.paused = "true";
    const res = await this.postForm("api/v2/torrents/add", form);
    if (res.trim().toLowerCase().startsWith("fails")) {
      throw new Error("qBittorrent rejected the torrent (Fails.)");
    }
  }


  async pause(hashes: string[]): Promise<void> {
    await this.torrentPost("pause", { hashes: hashList(hashes) }, "stop");
  }

  async resume(hashes: string[]): Promise<void> {
    await this.torrentPost("resume", { hashes: hashList(hashes) }, "start");
  }

  async recheck(hashes: string[]): Promise<void> {
    await this.torrentPost("recheck", { hashes: hashList(hashes) });
  }

  async delete(hashes: string[]): Promise<void> {
    await this.torrentPost("delete", { hashes: hashList(hashes), deleteFiles: "false" });
  }

  async deleteWithFiles(hashes: string[]): Promise<void> {
    await this.torrentPost("delete", { hashes: hashList(hashes), deleteFiles: "true" });
  }

  async topPriority(hashes: string[]): Promise<void> {
    await this.torrentPost("topPrio", { hashes: hashList(hashes) });
  }

  async bottomPriority(hashes: string[]): Promise<void> {
    await this.torrentPost("bottomPrio", { hashes: hashList(hashes) });
  }

  async setCategory(hashes: string[], category: string): Promise<void> {
    await this.torrentPost("setCategory", { hashes: hashList(hashes), category });
  }

  private async torrentPost(action: string, fields: Record<string, string>, alias?: string): Promise<void> {
    try {
      await this.postForm(`api/v2/torrents/${action}`, fields);
    } catch (e) {
      if (!alias || !(e instanceof HttpError) || e.statusCode !== 404) throw e;
      await this.postForm(`api/v2/torrents/${alias}`, fields);
    }
  }

  private async postForm(path: string, fields: Record<string, string>): Promise<string> {
    if (!this.cookie) await this.login();
    const base = this.cfg.baseUrl.endsWith("/") ? this.cfg.baseUrl : this.cfg.baseUrl + "/";
    const url = new URL(path, base).toString();
    const send = async () => request(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie: this.cookie!, referer: this.cfg.baseUrl },
      body: new URLSearchParams(fields).toString(),
      headersTimeout: this.postTimeoutMs,
      bodyTimeout: this.postTimeoutMs,
    }).catch((e) => { throw timeoutError(`qBittorrent POST ${path}`, e); });
    let res = await send();
    if (res.statusCode === 403) {
      this.cookie = null;
      await this.login();
      res = await send();
    }
    const text = await res.body.text();
    if (res.statusCode >= 400) {
      throw new HttpError(`qBittorrent HTTP ${res.statusCode} for ${path}`, res.statusCode, text.slice(0, 500));
    }
    return text;
  }
}

function hashList(hashes: string[]): string {
  return hashes.join("|");
}

function timeoutError(what: string, e: unknown): Error {
  const message = e instanceof Error ? e.message : String(e);
  if (/timeout/i.test(message)) return new Error(`${what} timed out`);
  return e instanceof Error ? e : new Error(String(e));
}
