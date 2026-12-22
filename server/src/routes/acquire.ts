import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { getAdapter } from "../adapters/registry.js";
import { HttpError } from "../adapters/http.js";
import type { ArrAdapter, ArrCandidateWithService, ArrFlavor } from "../adapters/arr.js";
import { getServiceDecrypted, upsertService } from "../config/store.js";
import { logActivity } from "../lib/activity.js";
import { getSearch, startSearch, viewOf } from "../lib/releaseSearch.js";
import type { AppContext } from "../lib/context.js";
import { ARR_SERVICES } from "./downloads.js";


const Service = z.enum(ARR_SERVICES);

const LookupQuery = z.object({ q: z.string().min(1).max(256) });

const PrepareBody = z.object({
  service: Service,
  term: z.string().min(1).max(256),
  selectionId: z.string().min(1).max(128),
  rootFolderPath: z.string().min(1).max(512).optional(),
  qualityProfileId: z.number().int().positive().optional(),
  metadataProfileId: z.number().int().positive().optional(),
  remember: z.boolean().optional(),
});

const SearchBody = z.object({
  service: Service,
  id: z.number().int().positive(),
  label: z.string().max(256).optional(),
  seasonNumber: z.number().int().min(0).max(999).optional(),
  albumId: z.number().int().positive().optional(),
});

const ReleaseLabel = z.string().max(8192)
  .transform((s) => s.replace(/\s+/g, " ").trim().slice(0, 512))
  .optional();

const GrabBody = z.object({
  service: Service,
  guid: z.string().min(1).max(4096),
  indexerId: z.number().int().nonnegative(),
  title: ReleaseLabel,
  override: z.boolean().optional(),
});

const DefaultsBody = z.object({
  service: Service,
  rootFolderPath: z.string().min(1).max(512).optional(),
  qualityProfileId: z.number().int().positive().optional(),
  metadataProfileId: z.number().int().positive().optional(),
});

const AutoSearchBody = z.object({ service: Service, id: z.number().int().positive() });

const TargetsQuery = z.object({ service: Service, id: z.coerce.number().int().positive() });

interface ArrDefaults {
  rootFolderPath?: string;
  qualityProfileId?: number;
  metadataProfileId?: number;
}

export function arrMessage(e: unknown): string {
  if (e instanceof HttpError && e.body) {
    try {
      const parsed = JSON.parse(e.body) as { message?: string; errorMessage?: string };
      const msg = parsed.message ?? parsed.errorMessage;
      if (msg) return msg;
    } catch {
      if (e.body.length < 200 && !e.body.trimStart().startsWith("<")) return e.body;
    }
  }
  return e instanceof Error ? e.message : String(e);
}

export function acquireRoutes(app: FastifyInstance, ctx: AppContext): void {
  const guard = { preHandler: [app.requireAuth, app.requireAdmin, app.requireCsrf] };
  const arr = (kind: ArrFlavor) => getAdapter(kind, ctx.masterKey) as ArrAdapter | null;

  function defaultsOf(service: ArrFlavor): ArrDefaults {
    const svc = getServiceDecrypted(service, ctx.masterKey);
    const extra = (svc?.extra ?? {}) as Record<string, unknown>;
    return {
      rootFolderPath: typeof extra.rootFolderPath === "string" ? extra.rootFolderPath : undefined,
      qualityProfileId: typeof extra.qualityProfileId === "number" ? extra.qualityProfileId : undefined,
      metadataProfileId: typeof extra.metadataProfileId === "number" ? extra.metadataProfileId : undefined,
    };
  }

  function saveDefaults(service: ArrFlavor, next: ArrDefaults): void {
    const svc = getServiceDecrypted(service, ctx.masterKey);
    if (!svc) throw new Error(`${service} is not configured`);
    upsertService(
      {
        kind: service,
        label: svc.label,
        baseUrl: svc.baseUrl,
        enabled: svc.enabled,
        extra: { ...svc.extra, ...next },
      },
      ctx.masterKey,
    );
  }

  app.get("/api/acquire/lookup", { preHandler: [app.requireAuth, app.requireAdmin] }, async (req) => {
    const { q } = LookupQuery.parse(req.query);
    const candidates: ArrCandidateWithService[] = [];
    const unavailable: Array<{ service: ArrFlavor; detail: string }> = [];

    await Promise.all(ARR_SERVICES.map(async (service) => {
      const a = arr(service);
      if (!a) { unavailable.push({ service, detail: "not configured" }); return; }
      try {
        for (const c of await a.searchCandidates(q)) candidates.push({ ...c, service });
      } catch (e) {
        unavailable.push({ service, detail: arrMessage(e) });
      }
    }));

    candidates.sort((a, b) => {
      if (a.alreadyAdded !== b.alreadyAdded) return a.alreadyAdded ? -1 : 1;
      return (b.year ?? 0) - (a.year ?? 0);
    });
    unavailable.sort((a, b) => a.service.localeCompare(b.service));
    return { candidates, unavailable };
  });

  app.get("/api/acquire/defaults", { preHandler: [app.requireAuth, app.requireAdmin] }, async () => {
    const services = await Promise.all(ARR_SERVICES.map(async (service) => {
      const a = arr(service);
      if (!a) return { service, configured: false as const, detail: "not configured" };
      try {
        const [profiles, roots, metadataProfiles] = await Promise.all([
          a.qualityProfiles(), a.rootFolders(), a.metadataProfiles(),
        ]);
        return {
          service, configured: true as const,
          defaults: defaultsOf(service), profiles, roots, metadataProfiles,
        };
      } catch (e) {
        return { service, configured: false as const, detail: arrMessage(e) };
      }
    }));
    return { services };
  });

  app.put("/api/acquire/defaults", guard, async (req, reply) => {
    const body = DefaultsBody.parse(req.body);
    try {
      saveDefaults(body.service, {
        rootFolderPath: body.rootFolderPath,
        qualityProfileId: body.qualityProfileId,
        metadataProfileId: body.metadataProfileId,
      });
      return { ok: true, defaults: defaultsOf(body.service) };
    } catch (e) {
      return reply.code(409).send({ error: arrMessage(e) });
    }
  });

  app.post("/api/acquire/prepare", guard, async (req, reply) => {
    const body = PrepareBody.parse(req.body);
    const a = arr(body.service);
    if (!a) return reply.code(409).send({ error: `${body.service} is not configured` });

    const saved = defaultsOf(body.service);
    try {
      const rootFolderPath = body.rootFolderPath
        ?? saved.rootFolderPath
        ?? (await a.rootFolders())[0]?.path;
      if (!rootFolderPath) {
        return reply.code(409).send({ error: `${body.service} has no root folder configured` });
      }
      const qualityProfileId = body.qualityProfileId
        ?? saved.qualityProfileId
        ?? (await a.qualityProfiles())[0]?.id;
      if (qualityProfileId == null) {
        return reply.code(409).send({ error: `${body.service} has no quality profile configured` });
      }

      let metadataProfileId = body.metadataProfileId ?? saved.metadataProfileId;
      if (body.service === "lidarr" && metadataProfileId == null) {
        metadataProfileId = (await a.metadataProfiles())[0]?.id;
        if (metadataProfileId == null) {
          return reply.code(409).send({ error: "Lidarr has no metadata profile configured" });
        }
      }

      const created = await a.addSelected({
        term: body.term,
        selectionId: body.selectionId,
        qualityProfileId,
        rootFolderPath,
        monitored: true,
        searchNow: false,
        metadataProfileId,
      });

      if (body.remember) {
        saveDefaults(body.service, { rootFolderPath, qualityProfileId, metadataProfileId });
      }

      logActivity({
        kind: "requested",
        service: body.service,
        message: `Prepared "${created.title}" in ${body.service} (${rootFolderPath})`,
        data: { id: created.id, title: created.title, by: req.session!.username, searched: false, rootFolderPath, qualityProfileId },
      });
      return {
        ok: true, id: created.id, title: created.title,
        service: body.service, rootFolderPath, qualityProfileId, metadataProfileId,
      };
    } catch (e) {
      return reply.code(502).send({ error: arrMessage(e) });
    }
  });

  app.post("/api/acquire/auto-search", guard, async (req, reply) => {
    const body = AutoSearchBody.parse(req.body);
    const a = arr(body.service);
    if (!a) return reply.code(409).send({ error: `${body.service} is not configured` });
    try {
      const { command } = await a.automaticSearch(body.id);
      logActivity({
        kind: "queued",
        service: body.service,
        message: `Asked ${body.service} to search automatically (#${body.id})`,
        data: { id: body.id, command },
      });
      return { ok: true, service: body.service, command };
    } catch (e) {
      return reply.code(502).send({ error: arrMessage(e) });
    }
  });

  app.get("/api/acquire/targets", { preHandler: [app.requireAuth, app.requireAdmin] }, async (req, reply) => {
    const { service, id } = TargetsQuery.parse(req.query);
    const a = arr(service);
    if (!a) return reply.code(409).send({ error: `${service} is not configured` });
    try {
      if (service === "sonarr") return { kind: "season" as const, seasons: await a.seasons(id) };
      if (service === "lidarr") return { kind: "album" as const, albums: await a.albums(id) };
      return { kind: "none" as const };
    } catch (e) {
      return reply.code(502).send({ error: arrMessage(e) });
    }
  });

  app.post("/api/acquire/search", guard, async (req, reply) => {
    const body = SearchBody.parse(req.body);
    const a = arr(body.service);
    if (!a) return reply.code(409).send({ error: `${body.service} is not configured` });
    if (body.service === "sonarr" && body.seasonNumber == null) {
      return reply.code(400).send({ error: "Sonarr searches one season at a time — choose a season." });
    }
    const job = startSearch(body.service, body.label ?? `#${body.id}`, () =>
      a.releases({ id: body.id, seasonNumber: body.seasonNumber, albumId: body.albumId }));
    return { ok: true, ...viewOf(job) };
  });

  app.get("/api/acquire/search/:id", { preHandler: [app.requireAuth, app.requireAdmin] }, async (req, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const job = getSearch(id);
    if (!job) return reply.code(404).send({ error: "that search has expired — run it again" });
    return viewOf(job);
  });

  app.post("/api/acquire/grab", guard, async (req, reply) => {
    const body = GrabBody.parse(req.body);
    const a = arr(body.service);
    if (!a) return reply.code(409).send({ error: `${body.service} is not configured` });
    try {
      await a.grabRelease(body.guid, body.indexerId);
      logActivity({
        kind: "queued",
        service: body.service,
        message: `${body.service} is grabbing "${body.title ?? "release"}"`
          + (body.override ? " (profile rejection overridden)" : ""),
        data: { indexerId: body.indexerId, override: !!body.override },
      });
      return { ok: true, service: body.service };
    } catch (e) {
      return reply.code(502).send({ error: arrMessage(e) });
    }
  });
}
