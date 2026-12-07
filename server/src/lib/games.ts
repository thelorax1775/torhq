import type { ProwlarrRelease } from "../adapters/prowlarr.js";
import { titleMatches } from "./books.js";

/**
 * Game release ranking. Pure, no I/O. Prowlarr's newznab categories: 4000 PC,
 * 4050 PC/Games. Games have no *arr and no library: a finished download simply
 * stays in qBittorrent's `torhq-games` category.
 */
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

/** Matches the title, then seeded, then most seeders. Usenet is dropped: games go to qBittorrent. */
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

/** The Prowlarr query for a game: the title with punctuation indexers choke on removed. */
export function gameQuery(title: string): string {
  return title.replace(/[:\u2019'"!?\u2122\u00ae\u00a9]/g, "").replace(/\s+/g, " ").trim();
}
