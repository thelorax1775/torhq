import { httpJson, HttpError } from "./http.js";
import type { AdapterConfig, ArrActivity, ArrCandidate, ArrItem, HealthResult, ServiceAdapter } from "./types.js";

export type ArrFlavor = "radarr" | "sonarr" | "lidarr";

export type ArrCandidateWithService = ArrCandidate & { service: ArrFlavor };

const API_VERSION: Record<ArrFlavor, string> = { radarr: "v3", sonarr: "v3", lidarr: "v1" };
const RESOURCE: Record<ArrFlavor, string> = { radarr: "movie", sonarr: "series", lidarr: "artist" };

const QUEUE_PARAMS: Record<ArrFlavor, Record<string, boolean>> = {
  radarr: { includeUnknownMovieItems: true, includeMovie: true },
  sonarr: { includeUnknownSeriesItems: true, includeSeries: true, includeEpisode: true },
  lidarr: { includeUnknownArtistItems: true, includeArtist: true, includeAlbum: true },
};

const SCAN_COMMAND: Record<ArrFlavor, string> = {
  radarr: "DownloadedMoviesScan",
  sonarr: "DownloadedEpisodesScan",
  lidarr: "DownloadedAlbumsScan",
};

export interface ArrQueueItem {
  service: ArrFlavor;
  id: number;
  title: string;
  status: string;
  trackedDownloadStatus?: string;
  trackedDownloadState?: string;
  errorMessage?: string;
  statusMessages: string[];
  size: number;
  sizeleft: number;
  downloadId?: string;
  outputPath?: string;
  added?: string;
  libraryId?: number;
  mediaTitle?: string;
  poster?: string;
}

export interface ArrLibraryEntry {
  title: string;
  poster?: string;
  fileCount: number;
  monitored: boolean;
}

export interface ArrRelease {
  guid: string;
  indexerId: number;
  indexer: string;
  title: string;
  size: number;
  seeders: number | null;
  leechers: number | null;
  protocol: string;
  quality?: string;
  ageHours?: number;
  rejected: boolean;
  rejections: string[];
  infoUrl?: string;
}

export interface ArrParseResult {
  service: ArrFlavor;
  title: string;
  year?: number;
  quality?: string;
  seasonNumber?: number;
  matchedId: number | null;
  matchedTitle?: string;
}

export interface ArrLookupHit {
  selectionId: string;
  libraryId?: number;
  title: string;
  year?: number;
  subtitle?: string;
  poster?: string;
  backdrop?: string;
  overview?: string;
  monitored: boolean;
  fileCount: number;
  genres: string[];
  seasons?: ArrSeason[];
}

export interface ArrSeason {
  seasonNumber: number;
  monitored: boolean;
  episodeFileCount?: number;
  totalEpisodeCount?: number;
}

export interface ArrAlbum {
  id: number;
  title: string;
  year?: number;
  monitored: boolean;
}

export interface ReleaseTarget {
  id: number;
  seasonNumber?: number;
  albumId?: number;
}

export interface RemotePathMapping {
  id: number;
  host: string;
  remotePath: string;
  localPath: string;
}

export interface ArrDownloadClient {
  id: number;
  name: string;
  implementation: string;
  enable: boolean;
  fields: Record<string, unknown>;
}

export interface AddSelectedInput {
  term: string;
  selectionId: string;
  qualityProfileId: number;
  rootFolderPath: string;
  monitored?: boolean;
  searchNow?: boolean;
  metadataProfileId?: number;
}

export class ArrAdapter implements ServiceAdapter {
  readonly status = "functional" as const;
  constructor(readonly kind: ArrFlavor, private cfg: AdapterConfig) {}

  private hdr() { return { "X-Api-Key": this.cfg.secret }; }
  private api(path: string): string { return `/api/${API_VERSION[this.kind]}/${path.replace(/^\//, "")}`; }

  async health(): Promise<HealthResult> {
    const start = Date.now();
    try {
      const s = await httpJson<{ version: string }>(this.cfg.baseUrl, this.api("system/status"), { headers: this.hdr() });
      return { healthy: true, version: s.version, latencyMs: Date.now() - start };
    } catch (e) {
      return { healthy: false, detail: (e as Error).message, latencyMs: Date.now() - start };
    }
  }

  async wantedMissing(pageSize = 50): Promise<ArrItem[]> {
    const res = await httpJson<{ records: any[] }>(this.cfg.baseUrl, this.api("wanted/missing"), {
      headers: this.hdr(),
      query: { pageSize, sortKey: "title" },
    });
    return (res.records ?? []).map((r) => ({
      id: r.id,
      title: r.title ?? r.artistName ?? r.seriesTitle ?? "unknown",
      year: r.year,
      monitored: r.monitored,
      hasFile: r.hasFile,
      status: r.status,
    }));
  }

  async history(pageSize = 30): Promise<ArrActivity[]> {
    const res = await httpJson<{ records: any[] }>(this.cfg.baseUrl, this.api("history"), {
      headers: this.hdr(),
      query: { pageSize, sortKey: "date", sortDirection: "descending" },
    });
    return (res.records ?? []).map((r) => ({
      id: r.id,
      eventType: r.eventType,
      title: r.sourceTitle ?? r.title ?? "",
      date: r.date,
    }));
  }

  async queue(pageSize = 200): Promise<ArrQueueItem[]> {
    const res = await httpJson<{ records?: any[] } | any[]>(this.cfg.baseUrl, this.api("queue"), {
      headers: this.hdr(),
      query: { page: 1, pageSize, ...QUEUE_PARAMS[this.kind] },
    });
    const records = Array.isArray(res) ? res : res?.records ?? [];
    return records.map((r) => this.normalizeQueueItem(r));
  }

  private normalizeQueueItem(r: any): ArrQueueItem {
    return {
      service: this.kind,
      id: r.id,
      title: r.title ?? r.movie?.title ?? r.series?.title ?? r.album?.title ?? r.artist?.artistName ?? "unknown",
      status: r.status ?? "unknown",
      trackedDownloadStatus: r.trackedDownloadStatus,
      trackedDownloadState: r.trackedDownloadState,
      errorMessage: r.errorMessage || undefined,
      statusMessages: flattenStatusMessages(r.statusMessages),
      size: r.size ?? 0,
      sizeleft: r.sizeleft ?? 0,
      downloadId: r.downloadId || undefined,
      outputPath: r.outputPath || undefined,
      added: r.added || undefined,
      libraryId: [r.movieId, r.seriesId, r.artistId].find((n) => typeof n === "number" && n > 0),
      mediaTitle: r.movie?.title ?? r.series?.title ?? r.artist?.artistName ?? undefined,
      poster: pickPoster((r.movie ?? r.series ?? r.artist)?.images),
    };
  }

  async libraryEntry(id: number): Promise<ArrLibraryEntry> {
    const r = await httpJson<any>(this.cfg.baseUrl, this.api(`${RESOURCE[this.kind]}/${id}`), { headers: this.hdr() });
    const stats = r?.statistics ?? {};
    const fileCount = this.kind === "radarr"
      ? (r?.hasFile ? 1 : 0)
      : this.kind === "sonarr" ? numberOrUndefined(stats.episodeFileCount) ?? 0
      : numberOrUndefined(stats.trackFileCount) ?? 0;
    return {
      title: r?.title ?? r?.artistName ?? "unknown",
      poster: pickPoster(r?.images),
      fileCount,
      monitored: !!r?.monitored,
    };
  }

  async removeFromQueue(id: number, opts: { removeFromClient: boolean; blocklist: boolean }): Promise<void> {
    await httpJson(this.cfg.baseUrl, this.api(`queue/${id}`), {
      method: "DELETE",
      headers: this.hdr(),
      query: {
        removeFromClient: opts.removeFromClient,
        blocklist: opts.blocklist,
        blacklist: opts.blocklist,
      },
    });
  }

  async downloadClients(): Promise<ArrDownloadClient[]> {
    const res = await httpJson<any[]>(this.cfg.baseUrl, this.api("downloadclient"), { headers: this.hdr() });
    return (Array.isArray(res) ? res : []).map((c) => ({
      id: c.id,
      name: c.name ?? "",
      implementation: c.implementation ?? "",
      enable: c.enable ?? false,
      fields: Object.fromEntries((c.fields ?? []).map((f: any) => [f.name, f.value])),
    }));
  }

  async downloadClientConfig(): Promise<{ enableCompletedDownloadHandling?: boolean; autoRedownloadFailed?: boolean }> {
    return httpJson(this.cfg.baseUrl, this.api("config/downloadclient"), { headers: this.hdr() });
  }

  async remotePathMappings(): Promise<RemotePathMapping[]> {
    const res = await httpJson<any[]>(this.cfg.baseUrl, this.api("remotepathmapping"), { headers: this.hdr() });
    return (Array.isArray(res) ? res : []).map((m) => ({
      id: m.id, host: m.host ?? "", remotePath: m.remotePath ?? "", localPath: m.localPath ?? "",
    }));
  }

  async listFolders(path: string): Promise<string[]> {
    const res = await httpJson<{ directories?: Array<{ path?: string }> }>(
      this.cfg.baseUrl, this.api("filesystem"),
      { headers: this.hdr(), query: { path, allowFoldersWithoutTrailingSlashes: true, includeFiles: false } },
    );
    return (res.directories ?? []).map((d) => d.path ?? "").filter(Boolean);
  }

  async libraryTmdbIds(): Promise<Set<number>> {
    if (this.kind === "lidarr") return new Set();
    const res = await httpJson<any[]>(this.cfg.baseUrl, this.api(RESOURCE[this.kind]), {
      headers: this.hdr(),
      timeoutMs: 20_000,
    });
    const ids = new Set<number>();
    for (const r of Array.isArray(res) ? res : []) {
      if (typeof r?.tmdbId === "number" && r.tmdbId > 0) ids.add(r.tmdbId);
    }
    return ids;
  }

  private lookupPath(): string { return this.api(`${RESOURCE[this.kind]}/lookup`); }

  private async lookup(term: string): Promise<any[]> {
    const res = await httpJson<any[]>(this.cfg.baseUrl, this.lookupPath(), { headers: this.hdr(), query: { term } });
    return Array.isArray(res) ? res : [];
  }

  private selectionIdOf(raw: any): string | null {
    switch (this.kind) {
      case "radarr": return raw?.tmdbId != null ? `tmdb:${raw.tmdbId}` : null;
      case "sonarr": return raw?.tvdbId != null ? `tvdb:${raw.tvdbId}` : null;
      case "lidarr": return raw?.foreignArtistId ? `mbid:${raw.foreignArtistId}` : null;
    }
  }

  async lookupHits(term: string): Promise<ArrLookupHit[]> {
    const out: ArrLookupHit[] = [];
    const found = await this.lookup(term);
    const library = await Promise.all(found.map(async (r) => {
      if (!(typeof r?.id === "number" && r.id > 0)) return null;
      try {
        return await httpJson<any>(this.cfg.baseUrl, this.api(`${RESOURCE[this.kind]}/${r.id}`), { headers: this.hdr() });
      } catch { return null; }
    }));
    for (const [i, lookupRow] of found.entries()) {
      const r = library[i] ? { ...lookupRow, ...library[i] } : lookupRow;
      const selectionId = this.selectionIdOf(r);
      if (!selectionId) continue;
      const stats = r.statistics ?? {};
      const fileCount = this.kind === "radarr"
        ? (r.hasFile ? 1 : 0)
        : this.kind === "sonarr" ? numberOrUndefined(stats.episodeFileCount) ?? 0
        : numberOrUndefined(stats.trackFileCount) ?? 0;
      out.push({
        selectionId,
        libraryId: typeof r.id === "number" && r.id > 0 ? r.id : undefined,
        title: r.title ?? r.artistName ?? "unknown",
        year: numberOrUndefined(r.year),
        subtitle: this.kind === "lidarr" ? (r.disambiguation || undefined)
          : this.kind === "sonarr" ? (r.network || undefined) : (r.studio || undefined),
        poster: pickPoster(r.images),
        backdrop: pickImage(r.images, "fanart"),
        overview: typeof r.overview === "string" && r.overview ? r.overview.slice(0, 600) : undefined,
        monitored: !!r.monitored,
        fileCount,
        genres: Array.isArray(r.genres) ? r.genres.filter((g: unknown) => typeof g === "string") : [],
        seasons: this.kind === "sonarr" && Array.isArray(r.seasons)
          ? r.seasons.map((x: any) => ({ seasonNumber: x.seasonNumber, monitored: !!x.monitored,
              episodeFileCount: x.statistics?.episodeFileCount, totalEpisodeCount: x.statistics?.totalEpisodeCount }))
          : undefined,
      });
    }
    return out;
  }

  async searchCandidates(term: string): Promise<ArrCandidate[]> {
    const raw = await this.lookup(term);
    const out: ArrCandidate[] = [];
    for (const r of raw) {
      const selectionId = this.selectionIdOf(r);
      if (!selectionId) continue;
      out.push({
        selectionId,
        title: r.title ?? r.artistName ?? "unknown",
        subtitle: this.kind === "lidarr" ? (r.disambiguation ?? undefined) : undefined,
        year: r.year,
        poster: pickPoster(r.images),
        overview: typeof r.overview === "string" ? r.overview.slice(0, 400) : undefined,
        alreadyAdded: typeof r.id === "number" && r.id > 0,
      });
    }
    return out;
  }

  async addSelected(input: AddSelectedInput): Promise<{ id: number; title: string }> {
    const raw = await this.lookup(input.term);
    const chosen = raw.find((r) => this.selectionIdOf(r) === input.selectionId);
    if (!chosen) {
      throw new Error(`Selected result is no longer available for "${input.term}"; search again.`);
    }
    if (typeof chosen.id === "number" && chosen.id > 0) {
      return { id: chosen.id, title: chosen.title ?? chosen.artistName ?? input.term };
    }

    const body = this.buildAddBody(chosen, input);
    const created = await httpJson<{ id: number; title?: string; artistName?: string }>(
      this.cfg.baseUrl, this.api(RESOURCE[this.kind]),
      { method: "POST", headers: this.hdr(), body },
    );
    return { id: created.id, title: created.title ?? created.artistName ?? input.term };
  }

  private buildAddBody(chosen: any, input: AddSelectedInput): Record<string, unknown> {
    const monitored = input.monitored ?? true;
    if (this.kind === "radarr") {
      return {
        ...chosen,
        qualityProfileId: input.qualityProfileId,
        rootFolderPath: input.rootFolderPath,
        monitored,
        minimumAvailability: "released",
        addOptions: { searchForMovie: input.searchNow ?? true },
      };
    }
    if (this.kind === "sonarr") {
      return {
        ...chosen,
        qualityProfileId: input.qualityProfileId,
        languageProfileId: chosen.languageProfileId ?? 1,
        rootFolderPath: input.rootFolderPath,
        monitored,
        seasonFolder: true,
        addOptions: { searchForMissingEpisodes: input.searchNow ?? true, monitor: "all" },
      };
    }
    if (input.metadataProfileId == null) {
      throw new Error("Lidarr requires a metadataProfileId; pass one from /options.");
    }
    return {
      ...chosen,
      qualityProfileId: input.qualityProfileId,
      metadataProfileId: input.metadataProfileId,
      rootFolderPath: input.rootFolderPath,
      monitored,
      addOptions: { monitor: "all", searchForMissingAlbums: input.searchNow ?? true },
    };
  }

  async command(name: string, extra: Record<string, unknown> = {}): Promise<{ id?: number }> {
    return httpJson(this.cfg.baseUrl, this.api("command"), {
      method: "POST", headers: this.hdr(), body: { name, ...extra },
    });
  }

  async automaticSearch(id: number): Promise<{ command: string }> {
    const spec = {
      radarr: { name: "MoviesSearch", body: { movieIds: [id] } },
      sonarr: { name: "SeriesSearch", body: { seriesId: id } },
      lidarr: { name: "ArtistSearch", body: { artistId: id } },
    }[this.kind];
    await this.command(spec.name, spec.body);
    return { command: spec.name };
  }

  async processDownloads(): Promise<void> {
    await this.command("RefreshMonitoredDownloads");
  }

  async rescanDownload(input: { outputPath?: string; downloadId?: string }): Promise<{ command: string }> {
    if (!input.outputPath) {
      await this.command("RefreshMonitoredDownloads");
      return { command: "RefreshMonitoredDownloads" };
    }
    const name = SCAN_COMMAND[this.kind];
    await this.command(name, { path: input.outputPath, downloadClientId: input.downloadId });
    return { command: name };
  }

  async releases(target: ReleaseTarget): Promise<ArrRelease[]> {
    const res = await httpJson<any[]>(this.cfg.baseUrl, this.api("release"), {
      headers: this.hdr(),
      query: this.releaseQuery(target),
      timeoutMs: 180_000,
    });
    return (Array.isArray(res) ? res : []).map((r) => this.normalizeRelease(r));
  }

  private releaseQuery(target: ReleaseTarget): Record<string, string | number> {
    switch (this.kind) {
      case "radarr":
        return { movieId: target.id };
      case "sonarr":
        if (target.seasonNumber == null) {
          throw new Error("Sonarr searches a season at a time — choose one first.");
        }
        return { seriesId: target.id, seasonNumber: target.seasonNumber };
      case "lidarr":
        return target.albumId != null ? { albumId: target.albumId } : { artistId: target.id };
    }
  }

  private normalizeRelease(r: any): ArrRelease {
    const rejections: string[] = Array.isArray(r?.rejections)
      ? r.rejections.map((x: any) => (typeof x === "string" ? x : x?.reason)).filter(Boolean)
      : [];
    return {
      guid: r.guid ?? "",
      indexerId: r.indexerId ?? 0,
      indexer: r.indexer ?? "unknown",
      title: r.title ?? "untitled",
      size: r.size ?? 0,
      seeders: typeof r.seeders === "number" ? r.seeders : null,
      leechers: typeof r.leechers === "number" ? r.leechers : null,
      protocol: r.protocol ?? "unknown",
      quality: r.quality?.quality?.name ?? undefined,
      ageHours: typeof r.ageHours === "number" ? r.ageHours : undefined,
      rejected: typeof r.rejected === "boolean" ? r.rejected : rejections.length > 0,
      rejections,
      infoUrl: r.infoUrl || undefined,
    };
  }

  async grabRelease(guid: string, indexerId: number): Promise<void> {
    await httpJson(this.cfg.baseUrl, this.api("release"), {
      method: "POST",
      headers: this.hdr(),
      body: { guid, indexerId },
      timeoutMs: 120_000,
    });
  }

  async seasons(seriesId: number): Promise<ArrSeason[]> {
    if (this.kind !== "sonarr") return [];
    const s = await httpJson<{ seasons?: any[] }>(this.cfg.baseUrl, this.api(`series/${seriesId}`), {
      headers: this.hdr(),
    });
    return (s.seasons ?? []).map((x) => ({
      seasonNumber: x.seasonNumber,
      monitored: !!x.monitored,
      episodeFileCount: x.statistics?.episodeFileCount,
      totalEpisodeCount: x.statistics?.totalEpisodeCount,
    }));
  }

  async albums(artistId: number): Promise<ArrAlbum[]> {
    if (this.kind !== "lidarr") return [];
    const res = await httpJson<any[]>(this.cfg.baseUrl, this.api("album"), {
      headers: this.hdr(),
      query: { artistId },
    });
    return (Array.isArray(res) ? res : []).map((a) => ({
      id: a.id,
      title: a.title ?? "untitled",
      year: a.releaseDate ? new Date(a.releaseDate).getUTCFullYear() : undefined,
      monitored: !!a.monitored,
    }));
  }

  async parse(releaseName: string): Promise<ArrParseResult | null> {
    let res: any;
    try {
      res = await httpJson<any>(this.cfg.baseUrl, this.api("parse"), {
        headers: this.hdr(),
        query: { title: releaseName },
        timeoutMs: 20_000,
      });
    } catch (e) {
      if (e instanceof HttpError && e.statusCode === 404) return null;
      throw e;
    }
    return this.normalizeParse(res);
  }

  private normalizeParse(res: any): ArrParseResult | null {
    if (!res || typeof res !== "object") return null;

    if (this.kind === "radarr") {
      const info = res.parsedMovieInfo;
      const movie = res.movie;
      if (!info && !movie) return null;
      return {
        service: this.kind,
        title: info?.primaryMovieTitle ?? info?.movieTitle ?? movie?.title ?? "",
        year: numberOrUndefined(info?.year ?? movie?.year),
        quality: info?.quality?.quality?.name,
        matchedId: typeof movie?.id === "number" && movie.id > 0 ? movie.id : null,
        matchedTitle: movie?.title,
      };
    }

    if (this.kind === "sonarr") {
      const info = res.parsedEpisodeInfo;
      const series = res.series;
      if (!info && !series) return null;
      return {
        service: this.kind,
        title: info?.seriesTitle ?? series?.title ?? "",
        year: numberOrUndefined(info?.year ?? series?.year),
        quality: info?.quality?.quality?.name,
        seasonNumber: numberOrUndefined(info?.seasonNumber),
        matchedId: typeof series?.id === "number" && series.id > 0 ? series.id : null,
        matchedTitle: series?.title,
      };
    }

    const info = res.parsedAlbumInfo ?? res.parsedTrackInfo;
    const artist = res.artist;
    if (!info && !artist) return null;
    return {
      service: this.kind,
      title: info?.artistName ?? artist?.artistName ?? "",
      year: numberOrUndefined(info?.releaseYear),
      quality: info?.quality?.quality?.name,
      matchedId: typeof artist?.id === "number" && artist.id > 0 ? artist.id : null,
      matchedTitle: artist?.artistName,
    };
  }

  async qualityProfiles(): Promise<Array<{ id: number; name: string }>> {
    return httpJson(this.cfg.baseUrl, this.api("qualityprofile"), { headers: this.hdr() });
  }

  async rootFolders(): Promise<Array<{ id: number; path: string; accessible?: boolean; freeSpace?: number }>> {
    return httpJson(this.cfg.baseUrl, this.api("rootfolder"), { headers: this.hdr() });
  }

  async metadataProfiles(): Promise<Array<{ id: number; name: string }>> {
    if (this.kind !== "lidarr") return [];
    return httpJson(this.cfg.baseUrl, this.api("metadataprofile"), { headers: this.hdr() });
  }
}

function flattenStatusMessages(raw: any): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const m of raw) {
    const messages = Array.isArray(m?.messages) ? m.messages.filter((s: unknown) => typeof s === "string" && s) : [];
    if (messages.length) out.push(...messages);
    else if (typeof m?.title === "string" && m.title) out.push(m.title);
  }
  return [...new Set(out)];
}

function pickImage(images: any, coverType: string): string | undefined {
  if (!Array.isArray(images)) return undefined;
  const img = images.find((i) => i?.coverType === coverType);
  return img?.remoteUrl ?? img?.url ?? undefined;
}

function pickPoster(images: any): string | undefined {
  if (!Array.isArray(images)) return undefined;
  const poster = images.find((i) => i?.coverType === "poster") ?? images[0];
  return poster?.remoteUrl ?? poster?.url ?? undefined;
}

function numberOrUndefined(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}
