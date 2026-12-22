import { z } from "zod";

const KavitaExtra = z.object({
  libraryId: z.coerce.number().int().positive().optional(),
});

const AudiobookshelfExtra = z.object({
  libraryId: z.string().trim().max(64).optional(),
});

const SlskdExtra = z.object({
  webhookToken: z.string().min(8).max(256).optional(),
});

const TorrentSearchExtra = z.object({
  searchPath: z.string().max(256).optional(),
  rowSelector: z.string().max(256).optional(),
  titleSelector: z.string().max(256).optional(),
  magnetSelector: z.string().max(256).optional(),
  seedersSelector: z.string().max(256).optional(),
  leechersSelector: z.string().max(256).optional(),
  sizeSelector: z.string().max(256).optional(),
  detailLinkSelector: z.string().max(256).optional(),
  magnetOnDetailPage: z.coerce.boolean().optional(),
  flaresolverrUrl: z.string().url().max(512).optional(),
  solverTimeoutMs: z.coerce.number().int().min(10_000).max(300_000).optional(),
});

const ProwlarrExtra = z.object({
  defaultIndexerIds: z.string().max(256).optional(),
  searchLimit: z.coerce.number().int().min(10).max(500).optional(),
});

const WebSearchExtra = z.object({
  provider: z.enum(["link", "widget", "google", "searxng"]).optional(),
  googleCx: z.string().max(128).optional(),
  googleApiKey: z.string().min(8).max(256).optional(),
  searxngUrl: z.string().url().max(512).optional(),
  linkTemplates: z.string().max(2048).optional(),
});

const ArrExtra = z.object({
  rootFolderPath: z.string().max(512).optional(),
  qualityProfileId: z.coerce.number().int().positive().optional(),
  metadataProfileId: z.coerce.number().int().positive().optional(),
});

const GeminiExtra = z.object({
  model: z.string().max(128).optional(),
});

const EXTRA_SCHEMAS: Partial<Record<string, z.ZodTypeAny>> = {
  gemini: GeminiExtra,
  radarr: ArrExtra,
  sonarr: ArrExtra,
  lidarr: ArrExtra,
  kavita: KavitaExtra,
  audiobookshelf: AudiobookshelfExtra,
  slskd: SlskdExtra,
  torrentsearch: TorrentSearchExtra,
  prowlarr: ProwlarrExtra,
  websearch: WebSearchExtra,
};

const SECRET_EXTRA_KEYS: Record<string, string[]> = {
  slskd: ["webhookToken"],
  websearch: ["googleApiKey"],
};

export function hasExtraConfig(kind: string): boolean {
  return kind in EXTRA_SCHEMAS;
}

export function mergeExtra(
  kind: string,
  submitted: Record<string, unknown> | undefined,
  existing: Record<string, unknown>,
): Record<string, unknown> {
  const schema = EXTRA_SCHEMAS[kind];
  if (!schema) return {};
  if (submitted === undefined) return existing;
  const secretKeys = SECRET_EXTRA_KEYS[kind] ?? [];
  const toParse: Record<string, unknown> = { ...submitted };
  for (const k of secretKeys) if (toParse[k] === "") delete toParse[k];
  const parsed = schema.parse(toParse) as Record<string, unknown>;
  const merged: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (secretKeys.includes(k)) continue;
    if (v !== undefined) merged[k] = v;
  }
  for (const k of secretKeys) {
    const pv = parsed[k];
    if (pv !== undefined && pv !== "") merged[k] = pv;
    else if (existing[k] !== undefined) merged[k] = existing[k];
  }
  return merged;
}

export function safeExtra(kind: string, extra: Record<string, unknown>): Record<string, unknown> {
  const secretKeys = SECRET_EXTRA_KEYS[kind] ?? [];
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(extra)) {
    if (!secretKeys.includes(k)) out[k] = v;
  }
  for (const k of secretKeys) out[`${k}Set`] = !!extra[k];
  return out;
}
