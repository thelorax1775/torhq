import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { getAdapter } from "../adapters/registry.js";
import type { QbittorrentAdapter } from "../adapters/qbittorrent.js";
import type { ArrAdapter, ArrFlavor } from "../adapters/arr.js";
import { logActivity } from "../lib/activity.js";
import {
  buildPipelineChecks, extractFailedImports, type ArrSnapshot, type FailedImport, type QbSnapshot,
} from "../lib/pipeline.js";
import type { AppContext } from "../lib/context.js";
import { ARR_SERVICES } from "./downloads.js";

const ManualImportBody = z.object({
  service: z.enum(ARR_SERVICES),
  downloadId: z.string().min(1).max(128),
});

export function pipelineRoutes(app: FastifyInstance, ctx: AppContext): void {
  const guard = { preHandler: [app.requireAuth, app.requireAdmin, app.requireCsrf] };
  const arrAdapter = (kind: ArrFlavor) => getAdapter(kind, ctx.masterKey) as ArrAdapter | null;

  app.get("/api/pipeline/check", { preHandler: [app.requireAuth, app.requireAdmin] }, async () => {
    const qb = await qbSnapshot(getAdapter("qbittorrent", ctx.masterKey) as QbittorrentAdapter | null);
    const savePaths = downloadPaths(qb);
    const arrs = await Promise.all(ARR_SERVICES.map((s) => arrSnapshot(s, arrAdapter(s), savePaths)));
    return { checks: buildPipelineChecks({ qb, arrs }) };
  });

  app.get("/api/pipeline/failed-imports", { preHandler: [app.requireAuth, app.requireAdmin] }, async () => {
    const items: FailedImport[] = [];
    const unavailable: Array<{ service: ArrFlavor; detail: string }> = [];
    await Promise.all(ARR_SERVICES.map(async (service) => {
      const arr = arrAdapter(service);
      if (!arr) { unavailable.push({ service, detail: "not configured" }); return; }
      try {
        items.push(...extractFailedImports(await arr.queue()));
      } catch (e) {
        unavailable.push({ service, detail: (e as Error).message });
      }
    }));
    items.sort((a, b) => a.service.localeCompare(b.service) || a.id - b.id);
    unavailable.sort((a, b) => a.service.localeCompare(b.service));
    return { items, unavailable };
  });

  app.post("/api/pipeline/manual-import", guard, async (req, reply) => {
    const body = ManualImportBody.parse(req.body);
    const arr = arrAdapter(body.service);
    if (!arr) return reply.code(409).send({ error: `${body.service} is not configured` });
    try {
      const wanted = body.downloadId.toLowerCase();
      const item = (await arr.queue()).find((q) => q.downloadId?.toLowerCase() === wanted);
      if (!item) {
        return reply.code(404).send({ error: `${body.service} has no queue item for that downloadId` });
      }
      const { command } = await arr.rescanDownload({ outputPath: item.outputPath, downloadId: item.downloadId });
      logActivity({
        kind: "importing",
        service: body.service,
        message: `Asked ${body.service} to import "${item.title}" (${command})`,
        data: { downloadId: item.downloadId, outputPath: item.outputPath, command },
      });
      return { ok: true, service: body.service, command, path: item.outputPath ?? null };
    } catch (e) {
      return reply.code(502).send({ error: (e as Error).message });
    }
  });
}

async function qbSnapshot(qb: QbittorrentAdapter | null): Promise<QbSnapshot> {
  if (!qb) return { configured: false };
  const [categories, prefs, torrents] = await Promise.allSettled([
    qb.categories(), qb.preferences(), qb.torrents(),
  ]);
  if (categories.status === "rejected") {
    return { configured: true, error: reason(categories.reason) };
  }
  const savePath = prefs.status === "fulfilled" ? prefs.value.save_path : undefined;
  return {
    configured: true,
    categories: categories.value,
    defaultSavePath: typeof savePath === "string" ? savePath : undefined,
    torrents: torrents.status === "fulfilled" ? torrents.value : undefined,
  };
}

async function arrSnapshot(
  service: ArrFlavor, arr: ArrAdapter | null, savePaths: string[],
): Promise<ArrSnapshot> {
  if (!arr) return { service, configured: false };
  const results = await Promise.allSettled([
    arr.downloadClients(), arr.downloadClientConfig(), arr.rootFolders(), arr.queue(),
  ]);
  const [clients, config, roots, queue] = results;
  if (results.every((r) => r.status === "rejected")) {
    return { service, configured: true, error: reason((clients as PromiseRejectedResult).reason) };
  }
  return {
    service,
    configured: true,
    downloadClients: clients.status === "fulfilled" ? clients.value : undefined,
    config: config.status === "fulfilled" ? config.value : undefined,
    rootFolders: roots.status === "fulfilled" ? roots.value : undefined,
    queue: queue.status === "fulfilled" ? queue.value : undefined,
    visiblePaths: await probeVisibility(arr, savePaths),
  };
}

function downloadPaths(qb: QbSnapshot): string[] {
  const paths = Object.values(qb.categories ?? {}).map((c) => c.savePath);
  if (qb.defaultSavePath) paths.push(qb.defaultSavePath);
  return [...new Set(paths.filter((p): p is string => typeof p === "string" && p.trim().length > 0))];
}

async function probeVisibility(
  arr: ArrAdapter, savePaths: string[],
): Promise<Array<{ path: string; visible: boolean; parentVisible: boolean }> | undefined> {
  if (savePaths.length === 0) return [];
  try {
    return await Promise.all(savePaths.map(async (path) => {
      const trimmed = path.replace(/\/+$/, "");
      const parent = trimmed.slice(0, trimmed.lastIndexOf("/")) || "/";
      const grandparent = parent === "/" ? "/" : parent.slice(0, parent.lastIndexOf("/")) || "/";
      const [siblings, parentSiblings] = await Promise.all([
        arr.listFolders(parent),
        parent === "/" ? Promise.resolve<string[]>([]) : arr.listFolders(grandparent),
      ]);
      const has = (list: string[], want: string) =>
        list.some((c) => c.replace(/\/+$/, "").toLowerCase() === want.toLowerCase());
      return {
        path,
        visible: has(siblings, trimmed),
        parentVisible: parent === "/" || has(parentSiblings, parent),
      };
    }));
  } catch {
    return undefined;
  }
}

function reason(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
