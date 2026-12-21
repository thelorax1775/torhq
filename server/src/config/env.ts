import { z } from "zod";

const envBool = z.preprocess(
  (v) => (typeof v === "string" ? ["1", "true", "yes", "on"].includes(v.trim().toLowerCase()) : v ?? false),
  z.boolean(),
);

const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("production"),
  TORHQ_HOST: z.string().default("127.0.0.1"),
  TORHQ_PORT: z.coerce.number().int().positive().default(8787),
  TORHQ_DATA_DIR: z.string().default("/srv/torhq/data"),
  TORHQ_MASTER_KEY: z.string().min(16),
  TORHQ_APPROVED_ROOTS: z.string().default("/srv/torhq"),
  TORHQ_TRUST_PROXY: envBool,
  TORHQ_METRICS_ENABLED: envBool,
  TORHQ_COOKIE_SECURE: envBool,
  TORHQ_UPDATE_UNIT: z.string().default("/etc/systemd/system/torhq-update.path"),
  TORHQ_LOG_LEVEL: z.enum(["fatal","error","warn","info","debug","trace"]).default("info"),
});

export type Env = z.infer<typeof EnvSchema> & {
  approvedRoots: string[];
};

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = EnvSchema.parse(source);
  const approvedRoots = parsed.TORHQ_APPROVED_ROOTS.split(":")
    .map((s) => s.trim())
    .filter(Boolean);
  if (approvedRoots.length === 0) {
    throw new Error("TORHQ_APPROVED_ROOTS must contain at least one path");
  }
  return { ...parsed, approvedRoots };
}
