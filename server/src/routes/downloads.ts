import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { getAdapter } from "../adapters/registry.js";
import type { QbittorrentAdapter } from "../adapters/qbittorrent.js";
import type { ArrAdapter, ArrFlavor, ArrQueueItem } from "../adapters/arr.js";
import { logActivity } from "../lib/activity.js";
import type { AppContext } from "../lib/context.js";

export const ARR_SERVICES = ["radarr", "sonarr", "lidarr"] as const;

const HASH_RE = /^(?:[A-Fa-f0-9]{40}|[A-Fa-f0-9]{64})$/;

const ACTIONS = [
  "pause", "resume", "recheck", "delete", "deleteWithFiles",
  "topPriority", "bottomPriority", "setCategory",
] as const;
type Action = (typeof ACTIONS)[number];

const KNOWN_CATEGORIES = ["torhq-manual", "torhq-games", ...ARR_SERVICES] as const;

const ActionBody = z.object({
  hashes: z.array(z.string().regex(HASH_RE, "not a valid torrent hash")).min(1).max(200),
  action: z.enum(ACTIONS),
  category: z.string().min(1).max(64).optional(),
});

const RemoveBody = z.object({
  removeFromClient: z.boolean().default(false),
  blocklist: z.boolean().default(false),
});

const RemoveParams = z.object({
  service: z.enum(ARR_SERVICES),
  id: z.coerce.number().int().positive(),
});

export function downloadRoutes(app: FastifyInstance, ctx: AppContext): void {
  const guard = { preHandler: [app.requireAuth, app.requireAdmin, app.requireCsrf] };
  const qbAdapter = () => getAdapter("qbittorrent", ctx.masterKey) as QbittorrentAdapter | null;
  const arrAdapter = (kind: ArrFlavor) => getAdapter(kind, ctx.masterKey) as ArrAdapter | null;

  app.get("/api/downloads", { preHandler: app.requireAuth }, async (req, reply) => {
    const qb = qbAdapter();
    if (!qb) return reply.code(409).send({ error: "qBittorrent is not configured" });
    try {
      const isAdmin = req.session!.role === "admin";
      if (!isAdmin) {
        const t = await qb.transferInfo();
        return {
          torrents: [],
          transfer: { dlspeed: t.dl_info_speed, upspeed: t.up_info_speed },
          categories: {},
        };
      }
      const [torrents, transfer, categories] = await Promise.all([
        qb.torrents(), qb.transferInfo(), qb.categories(),
      ]);
      return {
        torrents,
        transfer: { dlspeed: transfer.dl_info_speed, upspeed: transfer.up_info_speed },
        categories,
      };
    } catch (e) {
      return reply.code(502).send({ error: (e as Error).message });
    }
  });

  app.post("/api/downloads/action", guard, async (req, reply) => {
    const qb = qbAdapter();
    if (!qb) return reply.code(409).send({ error: "qBittorrent is not configured" });
    const body = ActionBody.parse(req.body);

    try {
      if (body.action === "setCategory") {
        if (!body.category) {
          return reply.code(400).send({ error: "category is required for setCategory" });
        }
        const existing = await qb.categories();
        if (!KNOWN_CATEGORIES.includes(body.category as never) && !(body.category in existing)) {
          return reply.code(400).send({ error: `unknown category "${body.category}"` });
        }
      }

      if (body.action === "deleteWithFiles") {
        const names = await torrentNames(qb, body.hashes);
        await qb.deleteWithFiles(body.hashes);
        logActivity({
          kind: "info",
          service: "qbittorrent",
          message: `Deleted ${body.hashes.length} torrent(s) AND their downloaded files: ${names.join(", ")}`,
          data: { action: body.action, hashes: body.hashes, names },
        });
        return { ok: true, action: body.action, count: body.hashes.length };
      }

      await applyAction(qb, body.action, body.hashes, body.category);
      return { ok: true, action: body.action, count: body.hashes.length };
    } catch (e) {
      return reply.code(502).send({ error: (e as Error).message });
    }
  });

  app.get("/api/queue", { preHandler: [app.requireAuth, app.requireAdmin] }, async () => {
    const items: ArrQueueItem[] = [];
    const unavailable: Array<{ service: ArrFlavor; detail: string }> = [];
    await Promise.all(ARR_SERVICES.map(async (service) => {
      const arr = arrAdapter(service);
      if (!arr) { unavailable.push({ service, detail: "not configured" }); return; }
      try {
        items.push(...await arr.queue());
      } catch (e) {
        unavailable.push({ service, detail: (e as Error).message });
      }
    }));
    items.sort((a, b) => a.service.localeCompare(b.service) || a.id - b.id);
    unavailable.sort((a, b) => a.service.localeCompare(b.service));
    return { items, unavailable };
  });

  app.post("/api/queue/refresh", guard, async () => {
    const refreshed: ArrFlavor[] = [];
    const unavailable: Array<{ service: ArrFlavor; detail: string }> = [];
    await Promise.all(ARR_SERVICES.map(async (service) => {
      const arr = arrAdapter(service);
      if (!arr) { unavailable.push({ service, detail: "not configured" }); return; }
      try {
        await arr.processDownloads();
        refreshed.push(service);
      } catch (e) {
        unavailable.push({ service, detail: (e as Error).message });
      }
    }));
    refreshed.sort();
    unavailable.sort((a, b) => a.service.localeCompare(b.service));
    return { refreshed, unavailable };
  });

  app.post("/api/queue/:service/:id/remove", guard, async (req, reply) => {
    const { service, id } = RemoveParams.parse(req.params);
    const body = RemoveBody.parse(req.body ?? {});
    const arr = arrAdapter(service);
    if (!arr) return reply.code(409).send({ error: `${service} is not configured` });
    try {
      await arr.removeFromQueue(id, body);
      logActivity({
        kind: "info",
        service,
        message: `Removed queue item ${id} from ${service}`
          + (body.removeFromClient ? " and from the download client" : "")
          + (body.blocklist ? " (release blocklisted)" : ""),
        data: { id, ...body },
      });
      return { ok: true };
    } catch (e) {
      return reply.code(502).send({ error: (e as Error).message });
    }
  });
}

async function applyAction(
  qb: QbittorrentAdapter, action: Exclude<Action, "deleteWithFiles">, hashes: string[], category?: string,
): Promise<void> {
  switch (action) {
    case "pause": return qb.pause(hashes);
    case "resume": return qb.resume(hashes);
    case "recheck": return qb.recheck(hashes);
    case "delete": return qb.delete(hashes);
    case "topPriority": return qb.topPriority(hashes);
    case "bottomPriority": return qb.bottomPriority(hashes);
    case "setCategory": return qb.setCategory(hashes, category!);
  }
}

async function torrentNames(qb: QbittorrentAdapter, hashes: string[]): Promise<string[]> {
  try {
    const wanted = new Set(hashes.map((h) => h.toLowerCase()));
    const matched = (await qb.torrents())
      .filter((t) => wanted.has(t.hash.toLowerCase()))
      .map((t) => t.name);
    return matched.length ? matched : hashes;
  } catch {
    return hashes;
  }
}
