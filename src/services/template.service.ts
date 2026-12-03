import { prisma } from "../config/database";
import { getPaginationParams, buildPaginationMeta } from "../utils/pagination";
import { pruneDeletedCodesFromPendingRequests } from "./transfer.service";
import { invalidateMaterializeCache, shouldGenerateForDate, loadCalendarConfig } from "./checklist.service";
import { isSaneStartYear, START_DATE_RANGE_MESSAGE } from "../utils/startDateSanity";
import { videoUploadService } from "./video/videoUpload.service";
import type { CreateTemplateInput, UpdateTemplateInput, TemplateQueryInput, ImportTemplatesInput } from "../schemas/template.schemas";

// Still on someone's to-do list — the Checklist page's Pending-tab definition.
// Everything else (completed, admin-done, leave) is history and is kept.
const openEntry = { actualDate: null, adminDone: false, leaveStatus: false } as const;

export interface TemplateRequester {
  userId: number;
  role: string;
}

// Admins may view or change any task; staff only the ones assigned to them.
function assertOwnOrAdmin(template: { assignedUserId: number }, requester: TemplateRequester, action: "view" | "edit") {
  if (requester.role === "ADMIN" || template.assignedUserId === requester.userId) return;
  throw Object.assign(new Error(`You can only ${action} tasks assigned to you`), { status: 403 });
}

export const templateService = {
  async getAll(query: TemplateQueryInput) {
    const { skip, take, page, limit } = getPaginationParams(query);

    const where: Record<string, unknown> = {};
    if (query.departmentId) where.departmentId = query.departmentId;
    if (query.assignedUserId) where.assignedUserId = query.assignedUserId;
    if (query.frequency) where.frequency = query.frequency;
    if (query.isActive !== undefined) where.isActive = query.isActive;
    if (query.startDate || query.endDate) {
      where.startDate = {
        ...(query.startDate ? { gte: new Date(query.startDate) } : {}),
        ...(query.endDate ? { lte: new Date(query.endDate) } : {}),
      };
    }
    if (query.search) {
      where.OR = [
        { description: { contains: query.search, mode: "insensitive" } },
        { taskCode: { contains: query.search, mode: "insensitive" } },
        { assignedUser: { username: { contains: query.search, mode: "insensitive" } } },
      ];
    }

    const dir = query.sortDir ?? "asc";
    const orderByMap: Record<string, object> = {
      taskCode:     { taskCode: dir },
      department:   { department: { name: dir } },
      givenBy:      { givenBy: dir },
      assignedUser: { assignedUser: { username: dir } },
      frequency:    { frequency: dir },
      startDate:    { startDate: dir },
    };
    const orderBy = query.sortBy
      ? [orderByMap[query.sortBy]]
      : [{ isActive: "desc" }, { createdAt: "desc" }];

    const [templates, total] = await Promise.all([
      prisma.taskTemplate.findMany({
        where,
        skip,
        take,
        orderBy,
        include: {
          department: { select: { id: true, name: true } },
          assignedUser: { select: { id: true, username: true } },
        },
      }),
      prisma.taskTemplate.count({ where }),
    ]);

    return { data: templates, pagination: buildPaginationMeta(total, page, limit) };
  },

  // With a requester, staff may only read a task assigned to them.
  async getById(id: number, requester?: TemplateRequester) {
    const template = await prisma.taskTemplate.findUnique({
      where: { id },
      include: {
        department: true,
        assignedUser: { select: { id: true, username: true, email: true } },
      },
    });
    if (!template) throw Object.assign(new Error("Template not found"), { status: 404 });
    if (requester) assertOwnOrAdmin(template, requester, "view");
    return template;
  },

  async create(input: CreateTemplateInput, requester: TemplateRequester) {
    const existing = await prisma.taskTemplate.findUnique({ where: { taskCode: input.taskCode } });
    if (existing) throw Object.assign(new Error(`Task code "${input.taskCode}" already exists`), { status: 409 });
    if (input.sampleVideoId) await videoUploadService.assertAttachable(input.sampleVideoId, requester);

    const created = await prisma.taskTemplate.create({
      data: {
        taskCode: input.taskCode,
        departmentId: input.departmentId,
        givenBy: input.givenBy,
        assignedUserId: input.assignedUserId,
        description: input.description,
        startDate: new Date(input.startDate),
        lastDate: input.lastDate ? new Date(input.lastDate) : undefined,
        frequency: input.frequency,
        enableReminders: input.enableReminders ?? true,
        requireAttachment: input.requireAttachment ?? false,
        sampleImageUrl: input.sampleImageUrl ?? null,
        sampleVideoId: input.sampleVideoId ?? null,
      },
      include: {
        department: { select: { id: true, name: true } },
        assignedUser: { select: { id: true, username: true } },
      },
    });
    // After the write, so an all-users pass can't cache a result without it.
    invalidateMaterializeCache();
    return created;
  },

  // Admins edit any task. Staff edit or switch on/off only tasks assigned to
  // them, and can't hand a task to someone else.
  async update(id: number, input: UpdateTemplateInput, requester: TemplateRequester) {
    const current = await this.getById(id);
    assertOwnOrAdmin(current, requester, "edit");
    if (
      requester.role !== "ADMIN" &&
      input.assignedUserId !== undefined &&
      input.assignedUserId !== current.assignedUserId
    ) {
      throw Object.assign(new Error("Only an admin can reassign a task"), { status: 403 });
    }
    // Only one of the two dates may be in the request — check the pair as it will be saved.
    const isoDay = (d: Date) => d.toISOString().slice(0, 10);
    // Resending the date it already has is not a change, so such a request is
    // handled exactly as before (the Quick Task row sends only a changed date).
    const startChanged = input.startDate !== undefined && input.startDate !== isoDay(current.startDate);
    // Moving the start removes pending days (below), which would let an
    // assignee wipe their own overdue list — so it is the admin's call.
    if (startChanged && requester.role !== "ADMIN") {
      throw Object.assign(new Error("Only an admin can change the start date"), { status: 403 });
    }
    const nextStart = input.startDate ?? isoDay(current.startDate);
    const nextLast = input.lastDate ?? (current.lastDate ? isoDay(current.lastDate) : undefined);
    if (nextLast && nextLast < nextStart) {
      throw Object.assign(new Error("Last date must be on or after the start date"), { status: 400 });
    }
    if (startChanged) {
      if (!isSaneStartYear(input.startDate!)) {
        throw Object.assign(new Error(START_DATE_RANGE_MESSAGE), { status: 400 });
      }
      // Weekly/fortnightly days are counted from the start date, so one that
      // starts on a Sunday only ever lands on Sundays — and Sundays are
      // skipped — so the task would never appear again. The cleanup below
      // would also have just removed its pending days.
      const frequency = input.frequency ?? current.frequency;
      if (frequency === "WEEKLY" || frequency === "FORTNIGHTLY") {
        const { skipSundays } = await loadCalendarConfig();
        if (skipSundays && new Date(input.startDate!).getUTCDay() === 0) {
          throw Object.assign(
            new Error("A weekly or fortnightly task can't start on a Sunday — Sundays are non-working days, so it would never run. Pick another day."),
            { status: 400 }
          );
        }
      }
    }
    const videoChanged = input.sampleVideoId !== undefined && input.sampleVideoId !== current.sampleVideoId;
    if (videoChanged && input.sampleVideoId) await videoUploadService.assertAttachable(input.sampleVideoId, requester);

    let removedPendingDays = 0;
    const updated = await prisma.$transaction(async (tx) => {
      const saved = await tx.taskTemplate.update({
        where: { id },
        data: {
          ...input,
          startDate: input.startDate ? new Date(input.startDate) : undefined,
          lastDate: input.lastDate ? new Date(input.lastDate) : undefined,
        },
        include: {
          department: { select: { id: true, name: true } },
          assignedUser: { select: { id: true, username: true } },
        },
      });
      // Unlike the sample image, a new or removed video also reaches the days
      // already generated and still to do — that is how a failed upload is
      // fixed from Quick Task. Finished days keep what they had.
      if (videoChanged) {
        await tx.checklistEntry.updateMany({
          where: { templateId: id, ...openEntry },
          data: { sampleVideoId: input.sampleVideoId ?? null },
        });
      }
      // Rows already generated don't follow the template, so a moved start
      // would leave pending days from the old schedule behind: ones before the
      // new start, and — for the frequencies anchored to the start date
      // (alternate day, weekly, monthly…) — ones on days the new schedule skips.
      // Days that now qualify are generated by the next read. Finished days,
      // leave days and tasks on loan to someone else are never touched.
      if (startChanged) {
        const newStart = new Date(input.startDate!);
        const frequency = input.frequency ?? current.frequency;
        // "On loan" as the transfer code defines it: a loan that has expired, or
        // never got an expiry, is no longer a loan and its row is the owner's again.
        const now = new Date();
        const today = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
        const stillOpenAndNotOnLoan = {
          templateId: id,
          ...openEntry,
          OR: [{ transferredToId: null }, { transferValidUntil: null }, { transferValidUntil: { lt: today } }],
        };
        const open = await tx.checklistEntry.findMany({
          where: stillOpenAndNotOnLoan,
          select: { id: true, taskStartDate: true },
        });
        const staleIds = open
          .filter((e) => e.taskStartDate < newStart || !shouldGenerateForDate(frequency, newStart, e.taskStartDate))
          .map((e) => e.id);
        if (staleIds.length > 0) {
          // The list above was read a moment ago: a staff member may have
          // submitted one of these days, or a loan may have started, since. The
          // delete re-checks that on the row itself, so a day that just became
          // finished (or loaned) is skipped instead of deleted.
          const removed = await tx.checklistEntry.deleteMany({
            where: { id: { in: staleIds }, ...stillOpenAndNotOnLoan },
          });
          removedPendingDays = removed.count;
        }
      }
      return saved;
    });
    invalidateMaterializeCache();
    return startChanged ? { ...updated, removedPendingDays } : updated;
  },

  async previewDelete(ids: number[]) {
    const templates = await prisma.taskTemplate.findMany({
      where: { id: { in: ids } },
      select: { id: true, taskCode: true },
    });
    const templateIds = templates.map((t) => t.id);
    const taskCodes = templates.map((t) => t.taskCode);

    const [openEntries, totalEntries, pendingRequestsAffected] = await Promise.all([
      prisma.checklistEntry.count({ where: { templateId: { in: templateIds }, ...openEntry } }),
      prisma.checklistEntry.count({ where: { templateId: { in: templateIds } } }),
      taskCodes.length > 0
        ? prisma.transferRequest.count({ where: { status: "PENDING", taskCodes: { hasSome: taskCodes } } })
        : 0,
    ]);

    return {
      templates: templates.length,
      openEntries,
      completedKept: totalEntries - openEntries,
      pendingRequestsAffected,
    };
  },

  /**
   * Permanent delete. Deactivating isn't enough — a template can be switched
   * back on, and an active one regenerates deleted rows on the next checklist
   * load (materializeTasks backfills 30 days). So the template goes, along
   * with every still-open row it generated. Completed/leave rows are kept as
   * history: the FK nulls their templateId (ON DELETE SET NULL) and they carry
   * their own copy of taskCode/description.
   */
  async deleteMany(ids: number[], adminId: number) {
    const templates = await prisma.taskTemplate.findMany({
      where: { id: { in: ids } },
      select: { id: true, taskCode: true },
    });
    if (templates.length === 0) {
      throw Object.assign(new Error("Task not found"), { status: 404 });
    }
    const templateIds = templates.map((t) => t.id);

    const result = await prisma.$transaction(
      async (tx) => {
        const entries = await tx.checklistEntry.deleteMany({
          where: { templateId: { in: templateIds }, ...openEntry },
        });
        const deleted = await tx.taskTemplate.deleteMany({ where: { id: { in: templateIds } } });
        const requests = await pruneDeletedCodesFromPendingRequests(
          tx,
          { taskCodes: templates.map((t) => t.taskCode) },
          adminId
        );

        return {
          templates: deleted.count,
          openEntries: entries.count,
          transferRequestsUpdated: requests.updated,
          transferRequestsRejected: requests.rejected,
        };
      },
      { timeout: 30_000 }
    );
    invalidateMaterializeCache();
    return result;
  },

  async importMany(input: ImportTemplatesInput) {
    const results = { created: 0, skipped: 0, errors: [] as string[] };

    for (const t of input) {
      try {
        if (t.lastDate && t.lastDate < t.startDate) {
          results.errors.push(`${t.taskCode}: last date ${t.lastDate} is before start date ${t.startDate}`);
          continue;
        }

        const dept = await prisma.department.findFirst({
          where: { name: { equals: t.departmentName, mode: "insensitive" } },
        });
        if (!dept) {
          results.errors.push(`${t.taskCode}: department "${t.departmentName}" not found`);
          continue;
        }

        const user = await prisma.user.findUnique({ where: { username: t.assignedUsername } });
        if (!user) {
          results.errors.push(`${t.taskCode}: user "${t.assignedUsername}" not found`);
          continue;
        }

        const exists = await prisma.taskTemplate.findUnique({ where: { taskCode: t.taskCode } });
        if (exists) { results.skipped++; continue; }

        await prisma.taskTemplate.create({
          data: {
            taskCode: t.taskCode,
            departmentId: dept.id,
            givenBy: t.givenBy,
            assignedUserId: user.id,
            description: t.description,
            startDate: new Date(t.startDate),
            lastDate: t.lastDate ? new Date(t.lastDate) : undefined,
            frequency: t.frequency,
            enableReminders: t.enableReminders ?? true,
            requireAttachment: t.requireAttachment ?? false,
          },
        });
        results.created++;
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        results.errors.push(`${t.taskCode}: ${msg}`);
      }
    }

    if (results.created > 0) invalidateMaterializeCache();
    return results;
  },
};
