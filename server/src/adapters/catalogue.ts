import type { HealthResult } from "./types.js";


export type CatalogueKind = "movie" | "tv" | "game";

export const CATALOGUE_LISTS = {
  movie: ["trending", "popular", "top_rated", "upcoming", "now_playing"],
  tv: ["trending", "popular", "top_rated", "on_the_air"],
  game: ["trending", "popular", "top_rated", "new", "upcoming"],
} as const satisfies Record<CatalogueKind, readonly string[]>;

export type CatalogueList = (typeof CATALOGUE_LISTS)[CatalogueKind][number];

export interface CatalogueItem {
  kind: CatalogueKind;
  id: string;
  title: string;
  year?: number;
  released?: string;
  overview?: string;
  poster?: string;
  backdrop?: string;
  rating?: number;
  votes?: number;
  genres: string[];
  platforms?: string[];
  selectionId?: string;
  inLibrary?: boolean;
}

export interface CataloguePage {
  items: CatalogueItem[];
  page: number;
  totalPages: number;
}

export interface CatalogueGenre {
  id: string;
  name: string;
}

export interface CatalogueDetail extends CatalogueItem {
  runtime?: number;
  seasons?: number;
  status?: string;
  homepage?: string;
  developers?: string[];
  sourceUrl?: string;
}

export interface BrowseOptions {
  list?: CatalogueList;
  genre?: string;
  platform?: number;
  page?: number;
}

const HEALTH_TTL_MS = 10 * 60 * 1000;
const healthCache = new Map<string, { at: number; result: HealthResult }>();

export async function cachedHealth(key: string, check: () => Promise<HealthResult>): Promise<HealthResult> {
  const hit = healthCache.get(key);
  if (hit && Date.now() - hit.at < HEALTH_TTL_MS) return hit.result;
  const result = await check();
  if (result.healthy) healthCache.set(key, { at: Date.now(), result });
  else healthCache.delete(key);
  return result;
}

export function yearOf(date: unknown): number | undefined {
  if (typeof date !== "string") return undefined;
  const y = Number(date.slice(0, 4));
  return Number.isInteger(y) && y > 1800 ? y : undefined;
}

export function clip(s: unknown, max = 600): string | undefined {
  if (typeof s !== "string") return undefined;
  const t = s.trim();
  if (!t) return undefined;
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

export function finite(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}
