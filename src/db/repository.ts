import { and, count, desc, eq } from 'drizzle-orm';
import { db } from './index.ts';
import {
  adminAuditEvents,
  processingJobs,
  projectHistory,
  projectLayers,
  projects,
  storageAssets,
  userPreferences,
  users,
} from './schema.ts';

const DB_ERROR_MSG = 'Database query failed. Please try again later.';

export async function getOrCreateUser(uid: string, email: string, displayName?: string) {
  try {
    const safeEmail = email || '';
    const safeName = (displayName || '').slice(0, 120);
    const result = await db
      .insert(users)
      .values({ uid, email: safeEmail, displayName: safeName })
      .onConflictDoUpdate({
        target: users.uid,
        set: {
          email: safeEmail,
          ...(safeName ? { displayName: safeName } : {}),
          updatedAt: new Date(),
        },
      })
      .returning();
    return result[0];
  } catch (error) {
    console.error('Database user upsert failed:', error);
    throw new Error(DB_ERROR_MSG, { cause: error });
  }
}

export async function getUserPreferencesByUid(uid: string) {
  try {
    const rows = await db
      .select({
        performanceMode: userPreferences.performanceMode,
        theme: userPreferences.theme,
        autosaveIntervalSec: userPreferences.autosaveIntervalSec,
        preferencesJson: userPreferences.preferencesJson,
        updatedAt: userPreferences.updatedAt,
      })
      .from(userPreferences)
      .innerJoin(users, eq(userPreferences.userId, users.id))
      .where(eq(users.uid, uid))
      .limit(1);
    return rows[0] ?? null;
  } catch (error) {
    console.error('Failed to read user preferences:', error);
    throw new Error(DB_ERROR_MSG, { cause: error });
  }
}

export async function upsertUserPreferences(
  userId: number,
  input: {
    performanceMode?: string;
    theme?: string;
    autosaveIntervalSec?: number;
    preferencesJson?: Record<string, unknown>;
  }
) {
  try {
    const performanceMode = (input.performanceMode || 'balanced').slice(0, 32);
    const theme = (input.theme || 'dark').slice(0, 32);
    const autosaveIntervalSec = Math.max(10, Math.min(3600, Math.round(Number(input.autosaveIntervalSec) || 60)));
    const preferencesJson = input.preferencesJson ?? {};
    const rows = await db
      .insert(userPreferences)
      .values({ userId, performanceMode, theme, autosaveIntervalSec, preferencesJson })
      .onConflictDoUpdate({
        target: userPreferences.userId,
        set: {
          performanceMode,
          theme,
          autosaveIntervalSec,
          preferencesJson,
          updatedAt: new Date(),
        },
      })
      .returning();
    return rows[0];
  } catch (error) {
    console.error('Failed to upsert user preferences:', error);
    throw new Error(DB_ERROR_MSG, { cause: error });
  }
}

export async function listProjectsForUid(uid: string, limit = 50) {
  try {
    return await db
      .select({
        projectKey: projects.projectKey,
        name: projects.name,
        width: projects.width,
        height: projects.height,
        dpi: projects.dpi,
        colorMode: projects.colorMode,
        version: projects.version,
        sizeBytes: projects.sizeBytes,
        checksum: projects.checksum,
        thumbnailAssetId: projects.thumbnailAssetId,
        updatedAt: projects.updatedAt,
        createdAt: projects.createdAt,
      })
      .from(projects)
      .innerJoin(users, eq(projects.userId, users.id))
      .where(eq(users.uid, uid))
      .orderBy(desc(projects.updatedAt))
      .limit(Math.max(1, Math.min(100, limit)));
  } catch (error) {
    console.error('Failed to list projects:', error);
    throw new Error(DB_ERROR_MSG, { cause: error });
  }
}

export async function upsertProjectMetadata(
  userId: number,
  input: {
    projectKey: string;
    name: string;
    width: number;
    height: number;
    dpi: number;
    colorMode: string;
    version: number;
    sizeBytes: number;
    checksum: string;
    thumbnailAssetId?: string | null;
    summary?: string;
    layers?: Array<{
      id: string;
      name: string;
      type: string;
      visible: boolean;
      opacity: number;
      fillOpacity: number;
      blendMode: string;
      parentId?: string | null;
      transform?: Record<string, unknown>;
      pixelAssetId?: string | null;
      maskAssetId?: string | null;
    }>;
  }
) {
  try {
    const projectRows = await db
      .insert(projects)
      .values({
        userId,
        projectKey: input.projectKey.slice(0, 80),
        name: input.name.slice(0, 140),
        width: Math.max(1, Math.min(180000, Math.round(input.width))),
        height: Math.max(1, Math.min(180000, Math.round(input.height))),
        dpi: Math.max(1, Math.min(1200, Math.round(input.dpi))),
        colorMode: input.colorMode.slice(0, 16),
        version: Math.max(1, Math.round(input.version)),
        sizeBytes: Math.max(0, Math.round(input.sizeBytes)),
        checksum: input.checksum.slice(0, 64),
        thumbnailAssetId: input.thumbnailAssetId ?? null,
      })
      .onConflictDoUpdate({
        target: [projects.userId, projects.projectKey],
        set: {
          name: input.name.slice(0, 140),
          width: Math.max(1, Math.min(180000, Math.round(input.width))),
          height: Math.max(1, Math.min(180000, Math.round(input.height))),
          dpi: Math.max(1, Math.min(1200, Math.round(input.dpi))),
          colorMode: input.colorMode.slice(0, 16),
          version: Math.max(1, Math.round(input.version)),
          sizeBytes: Math.max(0, Math.round(input.sizeBytes)),
          checksum: input.checksum.slice(0, 64),
          thumbnailAssetId: input.thumbnailAssetId ?? null,
          updatedAt: new Date(),
        },
      })
      .returning();

    const proj = projectRows[0];
    if (proj && Array.isArray(input.layers)) {
      await db.delete(projectLayers).where(eq(projectLayers.projectId, proj.id));
      const trimmed = input.layers.slice(0, 500);
      if (trimmed.length > 0) {
        await db.insert(projectLayers).values(
          trimmed.map((l, idx) => ({
            projectId: proj.id,
            layerKey: String(l.id).slice(0, 80),
            name: String(l.name || 'Layer').slice(0, 140),
            layerType: String(l.type || 'pixel').slice(0, 32),
            visible: Boolean(l.visible),
            opacity: Math.max(0, Math.min(100, Math.round(Number(l.opacity) ?? 100))),
            fillOpacity: Math.max(0, Math.min(100, Math.round(Number(l.fillOpacity) ?? 100))),
            blendMode: String(l.blendMode || 'normal').slice(0, 32),
            sortOrder: idx,
            parentKey: l.parentId ? String(l.parentId).slice(0, 80) : null,
            transformJson: l.transform ?? {},
            pixelAssetId: l.pixelAssetId ?? null,
            maskAssetId: l.maskAssetId ?? null,
          }))
        );
      }
      await db.insert(projectHistory).values({
        projectId: proj.id,
        version: proj.version,
        summary: String(input.summary || `Snapshot v${proj.version}`).slice(0, 120),
        opCount: trimmed.length,
        sizeBytes: proj.sizeBytes,
        checksum: proj.checksum,
      });
    }
    return proj;
  } catch (error) {
    console.error('Failed to upsert project metadata:', error);
    throw new Error(DB_ERROR_MSG, { cause: error });
  }
}

export async function deleteProjectForUid(uid: string, projectKey: string): Promise<boolean> {
  try {
    const owner = await db.select({ id: users.id }).from(users).where(eq(users.uid, uid)).limit(1);
    if (!owner[0]) return false;
    const deleted = await db
      .delete(projects)
      .where(and(eq(projects.userId, owner[0].id), eq(projects.projectKey, projectKey)))
      .returning({ id: projects.id });
    return deleted.length > 0;
  } catch (error) {
    console.error('Failed to delete project:', error);
    throw new Error(DB_ERROR_MSG, { cause: error });
  }
}

export async function listProjectHistoryForUid(uid: string, projectKey: string, limit = 30) {
  try {
    return await db
      .select({
        version: projectHistory.version,
        summary: projectHistory.summary,
        opCount: projectHistory.opCount,
        sizeBytes: projectHistory.sizeBytes,
        checksum: projectHistory.checksum,
        createdAt: projectHistory.createdAt,
      })
      .from(projectHistory)
      .innerJoin(projects, eq(projectHistory.projectId, projects.id))
      .innerJoin(users, eq(projects.userId, users.id))
      .where(and(eq(users.uid, uid), eq(projects.projectKey, projectKey)))
      .orderBy(desc(projectHistory.version))
      .limit(Math.max(1, Math.min(100, limit)));
  } catch (error) {
    console.error('Failed to list project history:', error);
    throw new Error(DB_ERROR_MSG, { cause: error });
  }
}

export async function recordStorageAsset(
  userId: number,
  input: {
    assetKey: string;
    name: string;
    mimeType: string;
    namespace?: string;
    sizeBytes: number;
    width?: number;
    height?: number;
    checksum: string;
    storageBackend: string;
    storagePath: string;
  }
) {
  try {
    const rows = await db
      .insert(storageAssets)
      .values({
        userId,
        assetKey: input.assetKey.slice(0, 80),
        name: input.name.slice(0, 140),
        mimeType: input.mimeType.slice(0, 80),
        namespace: (input.namespace || 'assets').slice(0, 32),
        sizeBytes: Math.max(0, Math.round(input.sizeBytes)),
        width: input.width ? Math.round(input.width) : null,
        height: input.height ? Math.round(input.height) : null,
        checksum: input.checksum.slice(0, 64),
        storageBackend: input.storageBackend.slice(0, 48),
        storagePath: input.storagePath.slice(0, 260),
      })
      .onConflictDoUpdate({
        target: [storageAssets.userId, storageAssets.assetKey],
        set: {
          name: input.name.slice(0, 140),
          sizeBytes: Math.max(0, Math.round(input.sizeBytes)),
          checksum: input.checksum.slice(0, 64),
        },
      })
      .returning();
    return rows[0];
  } catch (error) {
    console.error('Failed to record storage asset:', error);
    throw new Error(DB_ERROR_MSG, { cause: error });
  }
}

export async function listStorageAssetsForUid(uid: string, limit = 50) {
  try {
    return await db
      .select({
        assetKey: storageAssets.assetKey,
        name: storageAssets.name,
        mimeType: storageAssets.mimeType,
        namespace: storageAssets.namespace,
        sizeBytes: storageAssets.sizeBytes,
        width: storageAssets.width,
        height: storageAssets.height,
        checksum: storageAssets.checksum,
        storageBackend: storageAssets.storageBackend,
        createdAt: storageAssets.createdAt,
      })
      .from(storageAssets)
      .innerJoin(users, eq(storageAssets.userId, users.id))
      .where(eq(users.uid, uid))
      .orderBy(desc(storageAssets.createdAt))
      .limit(Math.max(1, Math.min(100, limit)));
  } catch (error) {
    console.error('Failed to list storage assets:', error);
    throw new Error(DB_ERROR_MSG, { cause: error });
  }
}

export async function recordProcessingJob(input: {
  jobKey: string;
  userId?: number | null;
  jobType: string;
  priority: string;
  status: string;
  backend: string;
  progress: number;
  attempts: number;
  maxAttempts: number;
  durationMs?: number;
  errorMessage?: string;
  resultMetaJson?: Record<string, unknown>;
}) {
  try {
    await db
      .insert(processingJobs)
      .values({
        jobKey: input.jobKey.slice(0, 64),
        userId: input.userId ?? null,
        jobType: input.jobType.slice(0, 32),
        priority: input.priority.slice(0, 16),
        status: input.status.slice(0, 24),
        backend: input.backend.slice(0, 48),
        progress: Math.max(0, Math.min(100, Math.round(input.progress))),
        attempts: Math.max(0, Math.round(input.attempts)),
        maxAttempts: Math.max(1, Math.round(input.maxAttempts)),
        durationMs: input.durationMs !== undefined ? Math.round(input.durationMs) : null,
        errorMessage: input.errorMessage ? input.errorMessage.slice(0, 500) : null,
        resultMetaJson: input.resultMetaJson ?? {},
      })
      .onConflictDoUpdate({
        target: processingJobs.jobKey,
        set: {
          status: input.status.slice(0, 24),
          backend: input.backend.slice(0, 48),
          progress: Math.max(0, Math.min(100, Math.round(input.progress))),
          attempts: Math.max(0, Math.round(input.attempts)),
          durationMs: input.durationMs !== undefined ? Math.round(input.durationMs) : null,
          errorMessage: input.errorMessage ? input.errorMessage.slice(0, 500) : null,
          resultMetaJson: input.resultMetaJson ?? {},
          updatedAt: new Date(),
        },
      });
  } catch (error) {
    console.error('Failed to record processing job:', error);
    // Keep job execution resilient even if audit logging encounters a transient error
  }
}

export async function listProcessingJobsForUid(uid: string, limit = 30) {
  try {
    return await db
      .select({
        jobKey: processingJobs.jobKey,
        jobType: processingJobs.jobType,
        priority: processingJobs.priority,
        status: processingJobs.status,
        backend: processingJobs.backend,
        progress: processingJobs.progress,
        attempts: processingJobs.attempts,
        durationMs: processingJobs.durationMs,
        errorMessage: processingJobs.errorMessage,
        updatedAt: processingJobs.updatedAt,
      })
      .from(processingJobs)
      .innerJoin(users, eq(processingJobs.userId, users.id))
      .where(eq(users.uid, uid))
      .orderBy(desc(processingJobs.updatedAt))
      .limit(Math.max(1, Math.min(100, limit)));
  } catch (error) {
    console.error('Failed to list processing jobs:', error);
    throw new Error(DB_ERROR_MSG, { cause: error });
  }
}

export async function getAdminOverview() {
  try {
    const [uCount, pCount, aCount, jCount, recentEvents] = await Promise.all([
      db.select({ total: count() }).from(users),
      db.select({ total: count() }).from(projects),
      db.select({ total: count() }).from(storageAssets),
      db.select({ total: count() }).from(processingJobs),
      db.select().from(adminAuditEvents).orderBy(desc(adminAuditEvents.createdAt)).limit(20),
    ]);
    return {
      userCount: uCount[0]?.total ?? 0,
      projectCount: pCount[0]?.total ?? 0,
      assetCount: aCount[0]?.total ?? 0,
      jobCount: jCount[0]?.total ?? 0,
      recentEvents,
    };
  } catch (error) {
    console.error('Failed to fetch admin overview:', error);
    throw new Error(DB_ERROR_MSG, { cause: error });
  }
}

export async function logAdminAuditEvent(
  actorUid: string,
  action: string,
  targetType: string,
  targetId: string,
  detailsJson: Record<string, unknown> = {}
) {
  try {
    await db.insert(adminAuditEvents).values({
      actorUid: actorUid.slice(0, 128),
      action: action.slice(0, 80),
      targetType: targetType.slice(0, 48),
      targetId: targetId.slice(0, 120),
      detailsJson,
    });
  } catch (error) {
    console.error('Failed to log admin audit event:', error);
  }
}
