import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  SESSION_COOKIE, adminExists, authenticate, createAdmin,
  createSession, destroySession,
} from "../auth/session.js";
import type { AppContext } from "../lib/context.js";

const Credentials = z.object({
  username: z.string().min(1).max(64),
  password: z.string().min(8).max(256),
});

export function authRoutes(app: FastifyInstance, ctx: AppContext): void {
  const credentialLimit = {
    config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
  };

  const cookieOpts = {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: ctx.env.TORHQ_COOKIE_SECURE,
    path: "/",
  };

  app.post("/api/auth/register", credentialLimit, async (req, reply) => {
    if (adminExists()) return reply.code(409).send({ error: "admin already exists" });
    const body = Credentials.parse(req.body);
    try {
      const user = await createAdmin(body.username, body.password);
      const s = createSession(user);
      reply.setCookie(SESSION_COOKIE, s.sessionId, cookieOpts);
      return { username: user.username, csrfToken: s.csrfToken };
    } catch (err: any) {
      if (err.message === "ADMIN_EXISTS") {
        return reply.code(409).send({ error: "admin already exists" });
      }
      throw err;
    }
  });

  app.post("/api/auth/login", credentialLimit, async (req, reply) => {
    const body = Credentials.parse(req.body);
    const user = await authenticate(body.username, body.password);
    if (!user) return reply.code(401).send({ error: "invalid credentials" });
    const s = createSession(user);
    reply.setCookie(SESSION_COOKIE, s.sessionId, cookieOpts);
    return { username: user.username, csrfToken: s.csrfToken };
  });

  app.post("/api/auth/logout", { preHandler: [app.requireAuth, app.requireCsrf] }, async (req, reply) => {
    if (req.session) destroySession(req.session.sessionId);
    reply.clearCookie(SESSION_COOKIE, cookieOpts);
    return { ok: true };
  });

  app.get("/api/auth/me", async (req) => {
    return {
      authenticated: !!req.session,
      needsSetup: !adminExists(),
      csrfToken: req.session?.csrfToken ?? null,
      role: req.session?.role ?? null,
    };
  });
}
