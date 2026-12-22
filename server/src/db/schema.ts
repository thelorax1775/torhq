import { sql } from "drizzle-orm";
import {
  sqliteTable,
  text,
  integer,
  index,
} from "drizzle-orm/sqlite-core";


export const users = sqliteTable("users", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  username: text("username").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  role: text("role").notNull().default("admin"),
  createdAt: integer("created_at").notNull().default(sql`(unixepoch() * 1000)`),
});

export const sessions = sqliteTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    userId: integer("user_id").notNull().references(() => users.id),
    csrfToken: text("csrf_token").notNull(),
    createdAt: integer("created_at").notNull().default(sql`(unixepoch() * 1000)`),
    expiresAt: integer("expires_at").notNull(),
  },
  (t) => ({ byUser: index("sessions_user_idx").on(t.userId) }),
);

export const services = sqliteTable("services", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind").notNull().unique(),
  label: text("label").notNull(),
  baseUrl: text("base_url").notNull(),
  secretEnc: text("secret_enc"),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  extraJson: text("extra_json"),
  lastHealthy: integer("last_healthy"),
  lastStatus: text("last_status"),
  updatedAt: integer("updated_at").notNull().default(sql`(unixepoch() * 1000)`),
});

export const libraries = sqliteTable("libraries", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  key: text("key").notNull().unique(),
  label: text("label").notNull(),
  kind: text("kind").notNull(),
  targetService: text("target_service").notNull(),
  destPath: text("dest_path").notNull(),
  stagingPath: text("staging_path").notNull(),
  rescan: integer("rescan", { mode: "boolean" }).notNull().default(true),
  importMode: text("import_mode").notNull().default("move"),
});

export const jobs = sqliteTable(
  "jobs",
  {
    id: text("id").primaryKey(),
    type: text("type").notNull(),
    status: text("status").notNull().default("queued"),
    idempotencyKey: text("idempotency_key").unique(),
    libraryKey: text("library_key"),
    sourcePath: text("source_path").notNull(),
    payloadJson: text("payload_json"),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(5),
    nextRunAt: integer("next_run_at").notNull().default(sql`(unixepoch() * 1000)`),
    lastError: text("last_error"),
    createdAt: integer("created_at").notNull().default(sql`(unixepoch() * 1000)`),
    updatedAt: integer("updated_at").notNull().default(sql`(unixepoch() * 1000)`),
  },
  (t) => ({
    byStatus: index("jobs_status_idx").on(t.status),
    byNext: index("jobs_next_idx").on(t.nextRunAt),
  }),
);

export const activity = sqliteTable(
  "activity",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    jobId: text("job_id"),
    kind: text("kind").notNull(),
    service: text("service"),
    message: text("message").notNull(),
    dataJson: text("data_json"),
    createdAt: integer("created_at").notNull().default(sql`(unixepoch() * 1000)`),
  },
  (t) => ({
    byJob: index("activity_job_idx").on(t.jobId),
    byCreated: index("activity_created_idx").on(t.createdAt),
  }),
);

export const wantedItems = sqliteTable(
  "wanted_items",
  {
    id: text("id").primaryKey(),
    kind: text("kind").notNull().default("book"),
    title: text("title").notNull(),
    author: text("author"),
    externalId: text("external_id"),
    status: text("status").notNull().default("requested"),
    requestedBy: text("requested_by").notNull(),
    releaseTitle: text("release_title"),
    releaseFormat: text("release_format"),
    qbCategory: text("qb_category"),
    torrentTag: text("torrent_tag"),
    torrentHash: text("torrent_hash"),
    libraryKey: text("library_key"),
    sourcePath: text("source_path"),
    previewJson: text("preview_json"),
    jobId: text("job_id"),
    error: text("error"),
    createdAt: integer("created_at").notNull().default(sql`(unixepoch() * 1000)`),
    updatedAt: integer("updated_at").notNull().default(sql`(unixepoch() * 1000)`),
  },
  (t) => ({
    byStatus: index("wanted_status_idx").on(t.status),
    byExternal: index("wanted_external_idx").on(t.externalId),
  }),
);

export const schemaMigrations = sqliteTable("schema_migrations", {
  version: integer("version").primaryKey(),
  name: text("name").notNull(),
  appliedAt: integer("applied_at").notNull().default(sql`(unixepoch() * 1000)`),
});

export type User = typeof users.$inferSelect;
export type Service = typeof services.$inferSelect;
export type Library = typeof libraries.$inferSelect;
export type Job = typeof jobs.$inferSelect;
export type WantedItem = typeof wantedItems.$inferSelect;
export type ActivityRow = typeof activity.$inferSelect;
