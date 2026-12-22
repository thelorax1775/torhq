import type { ProwlarrRelease } from "../adapters/prowlarr.js";
import { titleMatches } from "./books.js";

export const GAME_CATEGORIES = [4000, 4050] as const;
export const GAMES_QB_CATEGORY = "torhq-games";

export interface RankedGameRelease {
  guid: string; indexerId: number; indexer: string; title: string;
  size: number | null; seeders: number | null; leechers: number | null; publishDate: string | null;
  infoUrl?: string; magnetUrl?: string; downloadUrl?: string;
  format: null;
  matches: boolean;
  alive: boolean;
}

export function rankGameReleases(releases: ProwlarrRelease[], want: { title: string }): RankedGameRelease[] {
  return releases
    .filter((r) => r.protocol === "torrent")
    .map((r): RankedGameRelease => ({
      guid: r.guid, indexerId: r.indexerId, indexer: r.indexer, title: r.title,
      size: r.size, seeders: r.seeders, leechers: r.leechers, publishDate: r.publishDate,
      ...(r.infoUrl ? { infoUrl: r.infoUrl } : {}),
      ...(r.magnetUrl ? { magnetUrl: r.magnetUrl } : {}),
      ...(r.downloadUrl ? { downloadUrl: r.downloadUrl } : {}),
      format: null,
      matches: titleMatches(r.title, want.title),
      alive: (r.seeders ?? 0) > 0,
    }))
    .sort((a, b) =>
      Number(b.matches) - Number(a.matches)
      || Number(b.alive) - Number(a.alive)
      || (b.seeders ?? -1) - (a.seeders ?? -1));
}

export function bestGameRelease(ranked: RankedGameRelease[]): RankedGameRelease | null {
  const top = ranked[0];
  return top && top.matches && top.alive ? top : null;
}

export function gameQuery(title: string): string {
  return title.replace(/[:\u2019'"!?\u2122\u00ae\u00a9]/g, "").replace(/\s+/g, " ").trim();
}
