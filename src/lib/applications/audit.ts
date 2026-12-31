import { and, desc, eq, type InferInsertModel, type InferSelectModel } from "drizzle-orm"
import { db } from "@/lib/db"
import { applicationAuditEvents, applications } from "@/lib/db/schema"
import { currentConnection } from "@/lib/mcp/connection-context"
import type { Json } from "@/lib/supabase/database.types"

export type ApplicationAuditEventType =
  | "application.created"
  | "application.deleted"
  | "application.archived"
  | "application.restored"
  | "application.tags_updated"
  | "application.source_updated"
  | "application.applied_at_updated"
  | "application.details_updated"
  | "application.description_updated"
  | "application.notes_updated"
  | "application.status_changed"
  | "application.cv_selected"
  | "application.cv_generated"
  | "application.cv_edited"
  | "application.cv_saved"
  | "application.cover_letter_selected"
  | "application.cover_letter_generated"
  | "application.cover_letter_edited"
  | "application.writing_style_updated"
  | "application.follow_up_updated"
  | "application.interview_time_updated"
  | "application.interview_scheduled"
  | "application.interview_prep_generated"
  | "application.company_research_generated"
  | "application.interview_question_added"
  | "application.interview_answer_generated"
  | "application.interview_answer_saved"
  | "application.generation_requested"

export interface ApplicationAuditEventInput {
  applicationId: string
  userId: string
  eventType: ApplicationAuditEventType
  metadata?: Record<string, Json | undefined>
  createdAt?: Date
}

type AuditExecutor = Pick<typeof db, "insert">

export async function appendApplicationAuditEvents(
  executor: AuditExecutor,
  input: ApplicationAuditEventInput | ApplicationAuditEventInput[],
) {
  const events = Array.isArray(input) ? input : [input]
  if (events.length === 0) return
  // Changes made through an MCP token or connected app record which one, so Settings can show what each did.
  const connection = currentConnection()
  await executor.insert(applicationAuditEvents).values(
    events.map((event) => ({
      ...event,
      metadata: { ...(connection ? { connectionKind: connection.kind, connectionId: connection.id } : {}), ...event.metadata },
    })),
  )
}

type Application = InferSelectModel<typeof applications>
type ApplicationUpdate = InferInsertModel<typeof applications>
export type AuditedApplicationChanges = Partial<Pick<
  ApplicationUpdate,
  | "customTitle"
  | "customCompany"
  | "customLocation"
  | "customSalaryText"
  | "customDescription"
  | "customApplyDeadline"
  | "customPostedAt"
  | "notes"
  | "selectedCvId"
  | "coverLetterId"
  | "structureId"
  | "coverLetterTone"
  | "followUpDueAt"
  | "followUpNotes"
  | "interviewAt"
  | "archivedAt"
  | "tags"
  | "source"
  | "appliedAt"
>>

const CONTENT_FIELDS = new Set<keyof AuditedApplicationChanges>([
  "customDescription",
  "notes",
  "followUpNotes",
])

function safeValue(field: keyof AuditedApplicationChanges, value: unknown): Json {
  if (CONTENT_FIELDS.has(field)) {
    const text = typeof value === "string" ? value : ""
    return { present: text.length > 0, characters: text.length }
  }
  if (value instanceof Date) return value.toISOString()
  return (value ?? null) as Json
}

function equalValues(before: unknown, after: unknown) {
  // A missing tag list and an empty one are the same thing.
  if (Array.isArray(before) || Array.isArray(after)) {
    return JSON.stringify(before ?? []) === JSON.stringify(after ?? [])
  }
  const left = before instanceof Date ? before.toISOString() : before ?? null
  const right = after instanceof Date ? after.toISOString() : after ?? null
  return left === right
}

export interface AuditedChangeResult {
  changed: boolean
  before: Application
  after: Application
}

/**
 * Applies changes to one of the user's applications under a row lock and records the audit event in the
 * same transaction. `changes` may be a function of the locked row, so read-modify-write edits (appending
 * a note) cannot lose a concurrent edit. `source` marks who made the change (e.g. "mcp") in the event.
 * Returns the row before and after, or null when the user has no such application.
 */
export async function applyAuditedChangesForUser(
  userId: string,
  applicationId: string,
  changes: AuditedApplicationChanges | ((current: Application) => AuditedApplicationChanges),
  eventType: ApplicationAuditEventType,
  source?: string,
  /** Extra event metadata, e.g. which earlier event an undo reverts. */
  extraMetadata?: Record<string, Json>,
): Promise<AuditedChangeResult | null> {
  return db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(applications)
      .where(and(eq(applications.id, applicationId), eq(applications.userId, userId)))
      .limit(1)
      .for("update")

    if (!current) return null

    const resolved = typeof changes === "function" ? changes(current) : changes
    const changedFields = Object.entries(resolved).filter(
      ([field, value]) => !equalValues(current[field as keyof Application], value),
    ) as [keyof AuditedApplicationChanges, unknown][]
    if (changedFields.length === 0) return { changed: false, before: current, after: current }

    await tx
      .update(applications)
      .set(resolved)
      .where(and(eq(applications.id, applicationId), eq(applications.userId, userId)))

    await appendApplicationAuditEvents(tx, {
      applicationId,
      userId,
      eventType,
      metadata: {
        ...(source ? { source } : {}),
        ...extraMetadata,
        changes: Object.fromEntries(changedFields.map(([field, after]) => [
          field,
          {
            before: safeValue(field, current[field as keyof Application]),
            after: safeValue(field, after),
          },
        ])),
      },
    })
    return { changed: true, before: current, after: { ...current, ...resolved } }
  })
}

export async function updateApplicationWithAuditForUser(
  userId: string,
  applicationId: string,
  changes: AuditedApplicationChanges,
  eventType: ApplicationAuditEventType,
): Promise<boolean> {
  return (await applyAuditedChangesForUser(userId, applicationId, changes, eventType)) !== null
}

export interface DeleteOptions {
  /** Who deleted it (e.g. "mcp"); recorded in the audit event. */
  source?: string
  /** Record only who and when, never the application's slug, title or company. */
  omitText?: boolean
  /** Refuse (false) unless the application is archived, checked under the same row lock as the delete. */
  requireArchived?: boolean
}

export async function deleteApplicationWithAuditForUser(
  userId: string,
  applicationId: string,
  options: DeleteOptions = {},
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [application] = await tx
      .select({
        slug: applications.slug,
        title: applications.customTitle,
        company: applications.customCompany,
        archivedAt: applications.archivedAt,
      })
      .from(applications)
      .where(and(eq(applications.id, applicationId), eq(applications.userId, userId)))
      .limit(1)
      .for("update")

    if (!application) return false
    if (options.requireArchived && !application.archivedAt) return false

    await appendApplicationAuditEvents(tx, {
      applicationId,
      userId,
      eventType: "application.deleted",
      metadata: {
        ...(options.source ? { source: options.source } : {}),
        ...(options.omitText ? { text_omitted: true } : { slug: application.slug, title: application.title, company: application.company }),
      },
    })
    await tx
      .delete(applications)
      .where(and(eq(applications.id, applicationId), eq(applications.userId, userId)))
    return true
  })
}

export async function listApplicationAuditForUser(userId: string, applicationId: string) {
  return db
    .select({
      id: applicationAuditEvents.id,
      eventType: applicationAuditEvents.eventType,
      metadata: applicationAuditEvents.metadata,
      createdAt: applicationAuditEvents.createdAt,
    })
    .from(applicationAuditEvents)
    .where(and(
      eq(applicationAuditEvents.userId, userId),
      eq(applicationAuditEvents.applicationId, applicationId),
    ))
    .orderBy(desc(applicationAuditEvents.createdAt), desc(applicationAuditEvents.id))
}
