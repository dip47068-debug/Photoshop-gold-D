import { relations } from 'drizzle-orm';
import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

export const users = pgTable(
  'users',
  {
    id: serial('id').primaryKey(),
    uid: text('uid').notNull().unique(), // Firebase Auth UID
    email: text('email').notNull(),
    displayName: text('display_name').default(''),
    role: text('role').notNull().default('user'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => [uniqueIndex('users_uid_idx').on(table.uid)]
);

export const userPreferences = pgTable('user_preferences', {
  id: serial('id').primaryKey(),
  userId: integer('user_id')
    .references(() => users.id, { onDelete: 'cascade' })
    .notNull()
    .unique(),
  performanceMode: text('performance_mode').notNull().default('balanced'),
  theme: text('theme').notNull().default('dark'),
  autosaveIntervalSec: integer('autosave_interval_sec').notNull().default(60),
  preferencesJson: jsonb('preferences_json').$type<Record<string, unknown>>().default({}),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const projects = pgTable(
  'projects',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    projectKey: text('project_key').notNull(),
    name: text('name').notNull(),
    width: integer('width').notNull().default(1920),
    height: integer('height').notNull().default(1080),
    dpi: integer('dpi').notNull().default(72),
    colorMode: text('color_mode').notNull().default('RGB'),
    version: integer('version').notNull().default(1),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull().default(0),
    checksum: text('checksum').notNull().default(''),
    thumbnailAssetId: text('thumbnail_asset_id'),
    settingsJson: jsonb('settings_json').$type<Record<string, unknown>>().default({}),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('projects_user_key_idx').on(table.userId, table.projectKey),
    index('projects_user_updated_idx').on(table.userId, table.updatedAt),
  ]
);

export const projectLayers = pgTable(
  'project_layers',
  {
    id: serial('id').primaryKey(),
    projectId: integer('project_id')
      .references(() => projects.id, { onDelete: 'cascade' })
      .notNull(),
    layerKey: text('layer_key').notNull(),
    name: text('name').notNull(),
    layerType: text('layer_type').notNull().default('pixel'),
    visible: boolean('visible').notNull().default(true),
    opacity: integer('opacity').notNull().default(100),
    fillOpacity: integer('fill_opacity').notNull().default(100),
    blendMode: text('blend_mode').notNull().default('normal'),
    sortOrder: integer('sort_order').notNull().default(0),
    parentKey: text('parent_key'),
    transformJson: jsonb('transform_json').$type<Record<string, unknown>>().default({}),
    metadataJson: jsonb('metadata_json').$type<Record<string, unknown>>().default({}),
    pixelAssetId: text('pixel_asset_id'),
    maskAssetId: text('mask_asset_id'),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('project_layers_project_key_idx').on(table.projectId, table.layerKey),
    index('project_layers_sort_idx').on(table.projectId, table.sortOrder),
  ]
);

export const projectHistory = pgTable(
  'project_history',
  {
    id: serial('id').primaryKey(),
    projectId: integer('project_id')
      .references(() => projects.id, { onDelete: 'cascade' })
      .notNull(),
    version: integer('version').notNull(),
    summary: text('summary').notNull().default(''),
    opCount: integer('op_count').notNull().default(0),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull().default(0),
    checksum: text('checksum').notNull().default(''),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [index('project_history_project_ver_idx').on(table.projectId, table.version)]
);

export const storageAssets = pgTable(
  'storage_assets',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    assetKey: text('asset_key').notNull(),
    name: text('name').notNull(),
    mimeType: text('mime_type').notNull().default('application/octet-stream'),
    namespace: text('namespace').notNull().default('assets'),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull().default(0),
    width: integer('width'),
    height: integer('height'),
    checksum: text('checksum').notNull().default(''),
    storageBackend: text('storage_backend').notNull().default('local-disk-chunked'),
    storagePath: text('storage_path').notNull().default(''),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('storage_assets_user_key_idx').on(table.userId, table.assetKey),
    index('storage_assets_user_created_idx').on(table.userId, table.createdAt),
  ]
);

export const processingJobs = pgTable(
  'processing_jobs',
  {
    id: serial('id').primaryKey(),
    jobKey: text('job_key').notNull().unique(),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    jobType: text('job_type').notNull(),
    priority: text('priority').notNull().default('normal'),
    status: text('status').notNull().default('queued'),
    backend: text('backend').notNull().default('in-process'),
    progress: integer('progress').notNull().default(0),
    attempts: integer('attempts').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(3),
    durationMs: integer('duration_ms'),
    errorMessage: text('error_message'),
    resultMetaJson: jsonb('result_meta_json').$type<Record<string, unknown>>().default({}),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => [
    index('processing_jobs_status_created_idx').on(table.status, table.createdAt),
    index('processing_jobs_user_created_idx').on(table.userId, table.createdAt),
  ]
);

export const adminAuditEvents = pgTable(
  'admin_audit_events',
  {
    id: serial('id').primaryKey(),
    actorUid: text('actor_uid').notNull(),
    action: text('action').notNull(),
    targetType: text('target_type').notNull().default('system'),
    targetId: text('target_id').default(''),
    detailsJson: jsonb('details_json').$type<Record<string, unknown>>().default({}),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [index('admin_audit_events_created_idx').on(table.createdAt)]
);

export const usersRelations = relations(users, ({ one, many }) => ({
  preferences: one(userPreferences, {
    fields: [users.id],
    references: [userPreferences.userId],
  }),
  projects: many(projects),
  assets: many(storageAssets),
  jobs: many(processingJobs),
}));

export const projectsRelations = relations(projects, ({ one, many }) => ({
  owner: one(users, {
    fields: [projects.userId],
    references: [users.id],
  }),
  layers: many(projectLayers),
  history: many(projectHistory),
}));

export const projectLayersRelations = relations(projectLayers, ({ one }) => ({
  project: one(projects, {
    fields: [projectLayers.projectId],
    references: [projects.id],
  }),
}));

export const projectHistoryRelations = relations(projectHistory, ({ one }) => ({
  project: one(projects, {
    fields: [projectHistory.projectId],
    references: [projects.id],
  }),
}));

export const storageAssetsRelations = relations(storageAssets, ({ one }) => ({
  owner: one(users, {
    fields: [storageAssets.userId],
    references: [users.id],
  }),
}));

export const processingJobsRelations = relations(processingJobs, ({ one }) => ({
  owner: one(users, {
    fields: [processingJobs.userId],
    references: [users.id],
  }),
}));
