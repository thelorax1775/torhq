import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { getAdapter } from "../adapters/registry.js";
import type { TorrentSearchAdapter } from "../adapters/torrentsearch.js";
import type { ProwlarrAdapter } from "../adapters/prowlarr.js";
import { WebSearchAdapter } from "../adapters/websearch.js";
import type { QbittorrentAdapter } from "../adapters/qbittorrent.js";
import type { ArrAdapter } from "../adapters/arr.js";
import { logActivity } from "../lib/activity.js";
import type { AppContext } from "../lib/context.js";


const ARR_CATEGORY = { radarr: "radarr", sonarr: "sonarr", lidarr: "lidarr" } as const;

const SOURCES = ["prowlarr", "site", "web"] as const;

const IdList = z.string().max(256).transform((raw, ctx) => {
  const parts = raw.split(",").map((p) => p.trim()).filter(Boolean);
  const ids = parts.map(Number);
  if (ids.some((n) => !Number.isInteger(n) || n < 0)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "expected a comma-separated list of ids" });
    return z.NEVER;
  }
  return ids;
});

const SearchQuery = z.object({
  source: z.enum(SOURCES).default("prowlarr"),
  q: z.string().min(1).max(256),
  page: z.coerce.number().int().min(1).max(20).optional(),
  indexerIds: IdList.optional(),
  categories: IdList.optional(),
  limit: z.coerce.number().int().min(10).max(500).optional(),
});

const GRAB_CATEGORIES = ["torhq-manual", "torhq-games", "radarr", "sonarr", "lidarr"] as const;
const GRAB_TARGETS = ["qbittorrent", "games", "radarr", "sonarr", "lidarr"] as const;

const ReleaseLabel = z.string().max(8192)
  .transform((s) => s.replace(/\s+/g, " ").trim().slice(0, 512))
  .optional();

const GrabBody = z.object({
  source: z.enum(["prowlarr", "site"]).default("site"),
  magnet: z.string().regex(/^magnet:\?.*xt=urn:btih:[A-Za-z0-9]{32,40}(&|$)/i, "not a valid magnet link").max(4096).optional(),
  guid: z.string().min(1).max(2048).optional(),
  indexerId: z.coerce.number().int().nonnegative().optional(),
  downloadUrl: z.string().url().max(2048).optional(),
  title: ReleaseLabel,
  target: z.enum(GRAB_TARGETS).optional(),
  category: z.enum(GRAB_CATEGORIES).optional(),
}).superRefine((b, ctx) => {
  if (b.source === "site" && !b.magnet) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["magnet"], message: "a magnet link is required for site grabs" });
  }
  if (b.source === "prowlarr" && (!b.guid || b.indexerId === undefined)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["guid"], message: "guid and indexerId are required for prowlarr grabs" });
  }
});

type GrabTarget = (typeof GRAB_TARGETS)[number];

function resolveTarget(body: z.infer<typeof GrabBody>): GrabTarget {
  if (body.target) return body.target;
  if (body.category === "torhq-manual") return "qbittorrent";
  if (body.category === "torhq-games") return "games";
  return body.category ?? "qbittorrent";
}

function categoryFor(target: GrabTarget): string {
  if (target === "qbittorrent") return "torhq-manual";
  if (target === "games") return "torhq-games";
  return target;
}

function isArrTarget(target: GrabTarget): target is keyof typeof ARR_CATEGORY {
  return target in ARR_CATEGORY;
}

const PROBE_TIMEOUT_MS = 8000;
async function withTimeout<T>(work: Promise<T>, ms = PROBE_TIMEOUT_MS): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${Math.round(ms / 1000)}s`)), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer!);
  }
}

export function searchRoutes(app: FastifyInstance, ctx: AppContext): void {
  const guard = { preHandler: [app.requireAuth, app.requireAdmin, app.requireCsrf] };

  const prowlarr = () => getAdapter("prowlarr", ctx.masterKey) as ProwlarrAdapter | null;
  const site = () => getAdapter("torrentsearch", ctx.masterKey) as TorrentSearchAdapter | null;
  const qbittorrent = () => getAdapter("qbittorrent", ctx.masterKey) as QbittorrentAdapter | null;
  const web = () =>
    (getAdapter("websearch", ctx.masterKey) as WebSearchAdapter | null)
    ?? new WebSearchAdapter({ baseUrl: "", secret: "" });

  app.get("/api/search/sources", { preHandler: [app.requireAuth, app.requireAdmin] }, async () => {
    const probe = async (
      id: string, label: string, work: () => Promise<{ available: boolean; detail: string }>,
      timeoutMs?: number,
    ) => {
      try {
        return { id, label, ...(await withTimeout(work(), timeoutMs)) };
      } catch (e) {
        return { id, label, available: false, detail: (e as Error).message };
      }
    };

    const sources = await Promise.all([
      probe("prowlarr", "Prowlarr", async () => {
        const p = prowlarr();
        if (!p) return { available: false, detail: "not configured" };
        const indexers = await p.indexers();
        const enabled = indexers.filter((i) => i.enable).length;
        return enabled > 0
          ? { available: true, detail: `${enabled} indexer${enabled === 1 ? "" : "s"}` }
          : { available: false, detail: "no enabled indexers" };
      }),
      probe("site", "Torrent site", async () => {
        const s = site();
        if (!s) return { available: false, detail: "not configured" };
        const h = await s.health();
        return { available: h.healthy, detail: h.detail ?? (h.healthy ? "reachable" : "unreachable") };
      }),
      probe("web", "Web", async () => {
        const w = web();
        const h = await w.health();
        return {
          available: true,
          detail: h.healthy ? (h.detail ?? w.provider) : `${w.provider} unavailable (${h.detail}) — links only`,
        };
      }),
    ]);
    return { sources };
  });

  app.get("/api/search/indexers", { preHandler: [app.requireAuth, app.requireAdmin] }, async (_req, reply) => {
    const p = prowlarr();
    if (!p) return reply.code(409).send({ error: "Prowlarr is not configured" });
    try {
      return { indexers: await p.indexers() };
    } catch (e) {
      return reply.code(502).send({ error: (e as Error).message });
    }
  });

  app.get("/api/search", { preHandler: [app.requireAuth, app.requireAdmin] }, async (req, reply) => {
    const query = SearchQuery.parse(req.query);

    if (query.source === "web") {
      return { source: "web", ...(await web().search(query.q)) };
    }

    if (query.source === "site") {
      const s = site();
      if (!s) return reply.code(409).send({ error: "torrent search is not configured" });
      try {
        const results = await s.search(query.q, query.page ?? 1);
        results.sort((x, y) => (y.seeders ?? 0) - (x.seeders ?? 0));
        return { source: "site", results };
      } catch (e) {
        return reply.code(502).send({ error: (e as Error).message });
      }
    }

    const p = prowlarr();
    if (!p) return reply.code(409).send({ error: "Prowlarr is not configured" });
    try {
      const results = await p.search(query.q, {
        indexerIds: query.indexerIds,
        categories: query.categories,
        limit: query.limit,
      });
      return { source: "prowlarr", results };
    } catch (e) {
      return reply.code(502).send({ error: (e as Error).message });
    }
  });

  app.post("/api/search/grab", guard, async (req, reply) => {
    const body = GrabBody.parse(req.body);
    const target = resolveTarget(body);
    const category = categoryFor(target);

    const nudgeArr = async (name: string): Promise<boolean> => {
      if (!(name in ARR_CATEGORY)) return false;
      const arr = getAdapter(name, ctx.masterKey) as ArrAdapter | null;
      if (!arr) return false;
      try {
        await arr.processDownloads();
        return true;
      } catch (e) {
        req.log.warn({ err: e, category: name }, "arr import trigger failed");
        return false;
      }
    };

    const finish = (via: "prowlarr" | "qbittorrent", importTriggered: boolean, detail: string) => {
      logActivity({
        kind: "queued",
        service: via,
        message: `Sent "${body.title ?? "release"}" to ${detail}`
          + (importTriggered ? ` and triggered ${category} import` : ""),
        data: { source: body.source, via, category, importTriggered },
      });
      return { ok: true, via, category, importTriggered };
    };

    if (body.source === "prowlarr") {
      const p = prowlarr();
      if (!p) return reply.code(409).send({ error: "Prowlarr is not configured" });

      if (isArrTarget(target)) {
        try {
          await p.grab(body.guid!, body.indexerId!);
          return finish("prowlarr", await nudgeArr(target), `Prowlarr (${target})`);
        } catch (e) {
          return reply.code(502).send({ error: (e as Error).message });
        }
      }

      const qb = qbittorrent();
      if (!qb) return reply.code(409).send({ error: "qBittorrent is not configured" });
      let url: string;
      try {
        if (body.magnet) url = body.magnet;
        else if (body.downloadUrl) url = p.signDownloadUrl(body.downloadUrl, body.indexerId!);
        else throw new Error("this release has no magnet or download URL — grab it to an *arr instead");
      } catch (e) {
        return reply.code(400).send({ error: (e as Error).message });
      }
      try {
        await qb.addTorrent({ url, category });
        return finish("qbittorrent", false, `qBittorrent (${category})`);
      } catch (e) {
        return reply.code(502).send({ error: (e as Error).message });
      }
    }

    const qb = qbittorrent();
    if (!qb) return reply.code(409).send({ error: "qBittorrent is not configured" });
    try {
      await qb.addTorrent({ url: body.magnet!, category });
      return finish("qbittorrent", await nudgeArr(category), `qBittorrent (${category})`);
    } catch (e) {
      return reply.code(502).send({ error: (e as Error).message });
    }
  });
}
