import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { getAdapter } from "../adapters/registry.js";
import type { ArrAdapter, ArrFlavor } from "../adapters/arr.js";
import type { GeminiAdapter } from "../adapters/gemini.js";
import { cachedIdentify, type IdentifyDeps } from "../lib/identify.js";
import type { AppContext } from "../lib/context.js";
import { ARR_SERVICES } from "./downloads.js";


const MAX_BATCH = 30;

const IdentifyBody = z.object({ release: z.string().min(1).max(512) });
const BatchBody = z.object({
  releases: z.array(z.string().min(1).max(512)).min(1).max(MAX_BATCH),
});

export function identifyRoutes(app: FastifyInstance, ctx: AppContext): void {
  const guard = { preHandler: [app.requireAuth, app.requireAdmin, app.requireCsrf] };

  function deps(): IdentifyDeps {
    const arrs: Partial<Record<ArrFlavor, ArrAdapter>> = {};
    for (const s of ARR_SERVICES) {
      const a = getAdapter(s, ctx.masterKey) as ArrAdapter | null;
      if (a) arrs[s] = a;
    }
    return { arrs, gemini: getAdapter("gemini", ctx.masterKey) as GeminiAdapter | null };
  }

  app.get("/api/identify/status", { preHandler: [app.requireAuth, app.requireAdmin] }, async () => {
    const d = deps();
    const parsers = Object.keys(d.arrs) as ArrFlavor[];
    return {
      parsers,
      geminiConfigured: !!d.gemini,
      model: d.gemini?.model ?? null,
      detail: parsers.length === 0
        ? "No *arr is configured, so nothing can be identified."
        : d.gemini
          ? `${parsers.join(", ")} parse first; Gemini only handles what they cannot read.`
          : `${parsers.join(", ")} parse first. Gemini is not configured, so names they cannot read stay unidentified.`,
    };
  });

  app.get("/api/identify/models", { preHandler: [app.requireAuth, app.requireAdmin] }, async (_req, reply) => {
    const gemini = getAdapter("gemini", ctx.masterKey) as GeminiAdapter | null;
    if (!gemini) return reply.code(409).send({ error: "Gemini is not configured" });
    try {
      const models = await gemini.models();
      return { models, current: gemini.model };
    } catch (e) {
      return reply.code(502).send({ error: (e as Error).message });
    }
  });

  app.post("/api/identify", guard, async (req) => {
    const { release } = IdentifyBody.parse(req.body);
    return cachedIdentify(release, deps());
  });

  app.post("/api/identify/batch", guard, async (req) => {
    const { releases } = BatchBody.parse(req.body);
    const d = deps();
    const unique = [...new Set(releases)];
    const results = await Promise.all(unique.map((r) => cachedIdentify(r, d)));
    return { results };
  });
}
