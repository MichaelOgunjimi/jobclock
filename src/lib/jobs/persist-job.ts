import { and, desc, eq, isNull } from "drizzle-orm"
import { db } from "@/lib/db"
import { applicationStatusEvents, applications, jobsCache, profiles } from "@/lib/db/schema"
import { enqueueGeneration } from "@/lib/generation/enqueue"
import type { UserPreferences } from "@/lib/ai"
import type { ApplicationStatus, Json } from "@/lib/supabase/database.types"
import { createApplicationSlug } from "@/lib/applications/slug"
import {
  getApplicationStatusTransition,
  isApplicationStatus,
  type ApplicationStatusIntent,
} from "@/lib/applications/status-transitions"
import { appendApplicationAuditEvents } from "@/lib/applications/audit"

export interface PersistedJobInput {
  url: string
  source: string
  title: string
  company: string
  location?: string | null
  description?: string | null
  salaryMin?: number | null
  salaryMax?: number | null
  salaryCurrency?: string | null
  postedAt?: string | null
  isEasyApply?: boolean | null
  applyDeadline?: string | null
  isRemote?: boolean | null
  remoteType?: string | null
}

function toTimestamp(value: string | null | undefined): Date | null {
  if (!value) return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

function toNumeric(value: number | null | undefined): string | null {
  if (value == null) return null
  return String(value)
}

export async function findExistingApplicationIdByUrl(userId: string, url: string): Promise<string | null> {
  const [record] = await db
    .select({ applicationId: applications.id })
    .from(applications)
    .innerJoin(jobsCache, eq(applications.jobId, jobsCache.id))
    .where(and(eq(applications.userId, userId), eq(jobsCache.url, url)))
    .limit(1)

  return record?.applicationId ?? null
}

export interface RecentApplicationItem {
  applicationId: string
  title: string
  company: string
  status: ApplicationStatus
  createdAt: string
  location: string | null
  applicationUrl: string
  postingUrl: string | null
}

export async function findExistingApplicationByUrl(
  userId: string,
  url: string,
  origin: string
): Promise<RecentApplicationItem | null> {
  const [row] = await db
    .select({
      applicationId: applications.id,
      applicationSlug: applications.slug,
      status: applications.status,
      createdAt: applications.createdAt,
      title: jobsCache.title,
      company: jobsCache.company,
      location: jobsCache.location,
      customTitle: applications.customTitle,
      customCompany: applications.customCompany,
      customLocation: applications.customLocation,
      postingUrl: jobsCache.url,
    })
    .from(applications)
    .innerJoin(jobsCache, eq(applications.jobId, jobsCache.id))
    .where(and(eq(applications.userId, userId), eq(jobsCache.url, url)))
    .orderBy(desc(applications.createdAt))
    .limit(1)

  if (!row) return null

  return {
    applicationId: row.applicationId,
    title: row.customTitle ?? row.title ?? "Untitled role",
    company: row.customCompany ?? row.company ?? "Unknown company",
    status: row.status ?? "saved",
    createdAt: row.createdAt?.toISOString() ?? new Date().toISOString(),
    location: row.customLocation ?? row.location ?? null,
    applicationUrl: new URL(`/applications/${row.applicationSlug}`, origin).toString(),
    postingUrl: row.postingUrl ?? null,
  }
}

export async function listRecentApplicationsForUser(
  userId: string,
  origin: string,
  limit = 5
): Promise<RecentApplicationItem[]> {
  const rows = await db
    .select({
      applicationId: applications.id,
      applicationSlug: applications.slug,
      status: applications.status,
      createdAt: applications.createdAt,
      title: jobsCache.title,
      company: jobsCache.company,
      location: jobsCache.location,
      customTitle: applications.customTitle,
      customCompany: applications.customCompany,
      customLocation: applications.customLocation,
      postingUrl: jobsCache.url,
    })
    .from(applications)
    .leftJoin(jobsCache, eq(applications.jobId, jobsCache.id))
    .where(and(eq(applications.userId, userId), isNull(applications.archivedAt)))
    .orderBy(desc(applications.createdAt))
    .limit(limit)

  return rows.map((row) => ({
    applicationId: row.applicationId,
    title: row.customTitle ?? row.title ?? "Untitled role",
    company: row.customCompany ?? row.company ?? "Unknown company",
    status: row.status ?? "saved",
    createdAt: row.createdAt?.toISOString() ?? new Date().toISOString(),
    location: row.customLocation ?? row.location ?? null,
    applicationUrl: new URL(`/applications/${row.applicationSlug}`, origin).toString(),
    postingUrl: row.postingUrl ?? null,
  }))
}

export async function updateApplicationStatusForUser(
  userId: string,
  applicationId: string,
  status: ApplicationStatus,
  intent: ApplicationStatusIntent = "progress",
  source?: string,
  /** Extra audit metadata on each status event, e.g. which earlier events an undo reverts. */
  extraMetadata?: Record<string, Json>
): Promise<boolean> {
  if (!isApplicationStatus(status)) return false

  return db.transaction(async (tx) => {
    const [current] = await tx
      .select({
        id: applications.id,
        status: applications.status,
        appliedAt: applications.appliedAt,
      })
      .from(applications)
      .where(and(eq(applications.id, applicationId), eq(applications.userId, userId)))
      .limit(1)
      .for("update")

    if (!current) return false
    const transitions = getApplicationStatusTransition(current.status ?? "saved", status, intent)
    if (!transitions) return false
    if (transitions.length === 0) return true

    const changedAt = new Date()
    const firstEventAt = changedAt.getTime() - transitions.length + 1
    let fromStatus = current.status ?? "saved"
    const events = transitions.map((toStatus, index) => {
      const event = {
        userId,
        applicationId,
        fromStatus,
        toStatus,
        createdAt: new Date(firstEventAt + index),
      }
      fromStatus = toStatus
      return event
    })
    const appliedAt = events.find((event) => event.toStatus === "applied")?.createdAt

    await tx
      .update(applications)
      .set({
        status,
        lastStatusUpdate: changedAt,
        ...(!current.appliedAt && appliedAt ? { appliedAt } : {}),
      })
      .where(and(eq(applications.id, applicationId), eq(applications.userId, userId)))

    await tx.insert(applicationStatusEvents).values(events)
    await appendApplicationAuditEvents(
      tx,
      events.map((event) => ({
        applicationId,
        userId,
        eventType: "application.status_changed" as const,
        createdAt: event.createdAt,
        metadata: {
          fromStatus: event.fromStatus,
          toStatus: event.toStatus,
          intent,
          ...(source ? { source } : {}),
          ...extraMetadata,
        },
      })),
    )

    return true
  })
}

export interface PersistJobOptions {
  /** Run the owner's "generate on job add" automations (they spend AI credits). Default true. */
  autoGenerate?: boolean
  /**
   * When another row already caches this URL, leave its content alone (jobs_cache is shared by every user) and keep this
   * caller's description on their own application as `customDescription` instead. Use it for anything a user supplied
   * (extension, Telegram, MCP). Default false, for the scraped search results that refresh the cache.
   */
  keepCachedJob?: boolean
  /** Who created it, recorded as `source` in the audit event (the posting's own source moves to `postingSource`). */
  auditSource?: string
}

export async function persistJobForUser(
  userId: string,
  job: PersistedJobInput,
  options: PersistJobOptions = {}
): Promise<{
  applicationId: string
  applicationSlug: string
  alreadySaved: boolean
}> {
  const result = await db.transaction(async (tx) => {
    const [cachedJob] = await tx
      .insert(jobsCache)
      .values({
        url: job.url,
        source: job.source,
        title: job.title,
        company: job.company,
        location: job.location ?? null,
        description: job.description ?? null,
        salaryMin: toNumeric(job.salaryMin),
        salaryMax: toNumeric(job.salaryMax),
        salaryCurrency: job.salaryCurrency ?? "GBP",
        postedAt: toTimestamp(job.postedAt),
        isEasyApply: job.isEasyApply ?? false,
        applyDeadline: job.applyDeadline ?? null,
        isRemote: job.isRemote ?? null,
        remoteType: job.remoteType ?? null,
        lastSeenAt: new Date(),
      })
      .onConflictDoUpdate({
        target: jobsCache.url,
        set: options.keepCachedJob
          ? { lastSeenAt: new Date() }
          : {
              source: job.source,
              title: job.title,
              company: job.company,
              location: job.location ?? null,
              description: job.description ?? null,
              salaryMin: toNumeric(job.salaryMin),
              salaryMax: toNumeric(job.salaryMax),
              salaryCurrency: job.salaryCurrency ?? "GBP",
              postedAt: toTimestamp(job.postedAt),
              isEasyApply: job.isEasyApply ?? false,
              applyDeadline: job.applyDeadline ?? null,
              isRemote: job.isRemote ?? null,
              remoteType: job.remoteType ?? null,
              scrapedAt: new Date(),
              lastSeenAt: new Date(),
            },
      })
      .returning({ id: jobsCache.id, description: jobsCache.description, applyDeadline: jobsCache.applyDeadline, postedAt: jobsCache.postedAt })

    // A shared row that already existed keeps its text; what this user supplied differs, so it lives on their application only.
    const customDescription =
      options.keepCachedJob && job.description && job.description !== cachedJob.description ? job.description : null

    // Same for the dates: a shared row that already existed keeps its own, so a differing one the caller supplied stays on their application.
    const day = (value: Date | null) => value?.toISOString().slice(0, 10) ?? null
    const postedOn = day(toTimestamp(job.postedAt))
    const customApplyDeadline = options.keepCachedJob && job.applyDeadline && job.applyDeadline !== cachedJob.applyDeadline ? job.applyDeadline : null
    const customPostedAt = options.keepCachedJob && postedOn && postedOn !== day(cachedJob.postedAt) ? postedOn : null

    const [insertedApplication] = await tx
      .insert(applications)
      .values({
        userId,
        jobId: cachedJob.id,
        slug: createApplicationSlug(job.title),
        status: "saved",
        ...(customDescription ? { customDescription } : {}),
        ...(customApplyDeadline ? { customApplyDeadline } : {}),
        ...(customPostedAt ? { customPostedAt } : {}),
      })
      .onConflictDoNothing({
        target: [applications.userId, applications.jobId],
      })
      .returning({ id: applications.id, slug: applications.slug })

    if (insertedApplication) {
      await appendApplicationAuditEvents(tx, {
        applicationId: insertedApplication.id,
        userId,
        eventType: "application.created",
        metadata: options.auditSource
          ? { jobId: cachedJob.id, source: options.auditSource, postingSource: job.source }
          : { jobId: cachedJob.id, source: job.source },
      })
      return {
        applicationId: insertedApplication.id,
        applicationSlug: insertedApplication.slug,
        alreadySaved: false,
      }
    }

    const [existingApplication] = await tx
      .select({ id: applications.id, slug: applications.slug })
      .from(applications)
      .where(and(eq(applications.userId, userId), eq(applications.jobId, cachedJob.id)))
      .limit(1)

    if (!existingApplication) {
      throw new Error("Failed to create or find application")
    }

    return {
      applicationId: existingApplication.id,
      applicationSlug: existingApplication.slug,
      alreadySaved: true,
    }
  })

  if (!result.alreadySaved && options.autoGenerate !== false) {
    const [profile] = await db
      .select({ preferences: profiles.preferences })
      .from(profiles)
      .where(eq(profiles.id, userId))

    const preferences = (profile?.preferences ?? {}) as UserPreferences
    const generationRequests: Promise<unknown>[] = []
    if (preferences.auto_generate_cv_on_job_add) {
      generationRequests.push(enqueueGeneration({
        kind: "cv_tailor",
        userId,
        applicationId: result.applicationId,
      }))
    }
    if (preferences.auto_generate_cover_letter_on_job_add) {
      generationRequests.push(enqueueGeneration({
        kind: "cover_letter",
        userId,
        applicationId: result.applicationId,
      }))
    }
    await Promise.allSettled(generationRequests)
  }

  return result
}
