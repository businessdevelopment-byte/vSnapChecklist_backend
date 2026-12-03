import { Prisma } from "@prisma/client";
import { prisma } from "../config/database";
import { getPaginationParams, buildPaginationMeta } from "../utils/pagination";
import { pruneDeletedCodesFromPendingRequests } from "./transfer.service";
import { normalizeUsername } from "../utils/username";
import { isUniqueViolation } from "../utils/prismaErrors";
import { videoUploadService, type VideoRequester } from "./video/videoUpload.service";
import type {
  CreateDelegationInput,
  SubmitDelegationInput,
  DelegationQueryInput,
  DelegationCountsQueryInput,
  DelegationHistoryQueryInput,
  DelegationMisQueryInput,
  ImportDelegationsInput,
} from "../schemas/delegation.schemas";
import { REPORT_MAX_ROWS, tooManyRowsError, type ReportQueryInput } from "../schemas/report.schemas";

// delegation_tasks.taskStartDate is a real datetime (unlike checklist_entries,
// which is date-only) — a bare "endDate" string parses to midnight UTC, which
// would exclude every task whose time-of-day falls later on its own end date.
function endOfDay(dateStr: string): Date {
  const d = new Date(dateStr);
  d.setUTCHours(23, 59, 59, 999);
  return d;
}

// DATE columns come back as UTC midnight, so their key is the UTC date.
function dateColumnKey(d: Date): string {
  return d.toISOString().slice(0, 10);
}

// Datetime columns read as the server's own calendar day — the same reading
// submit() uses to decide whether a submission was late.
function serverDayKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * The Delegation list's WHERE — shared by getAll() and getStatusCounts(), so
 * a tab's badge always counts exactly the rows that tab lists under the same
 * filters and search. (The counts used to ignore every filter but the user.)
 */
function delegationListWhere(
  query: DelegationCountsQueryInput & { status?: DelegationQueryInput["status"]; due?: DelegationQueryInput["due"] },
  userId: number | undefined
): Prisma.DelegationTaskWhereInput {
  const where: Prisma.DelegationTaskWhereInput = { isDeleted: false };
  const and: Prisma.DelegationTaskWhereInput[] = [];
  if (userId) where.assignedUserId = userId;
  if (query.departmentId) where.departmentId = query.departmentId;
  // "Planned" only ever means "extended" (see submit()'s EXTEND_DATE path)
  // — the Delegation page shows it merged into "Pending", tagged, so the
  // list query needs to widen to match.
  if (query.status === "PENDING") {
    where.status = { in: ["PENDING", "PLANNED"] };
  } else if (query.status) {
    where.status = query.status;
  }
  if (query.frequency) where.frequency = query.frequency;
  if (query.nameFilter) {
    where.assignedUser = { username: { equals: query.nameFilter, mode: "insensitive" } };
  }
  if (query.startDate || query.endDate) {
    where.taskStartDate = {
      ...(query.startDate ? { gte: new Date(query.startDate) } : {}),
      ...(query.endDate ? { lte: endOfDay(query.endDate) } : {}),
    };
  }
  if (query.search) {
    // The assignee's name too — it's the table's Name column, and the
    // Checklist and Quick Task searches already match it.
    and.push({
      OR: [
        { description: { contains: query.search, mode: "insensitive" } },
        { taskCode: { contains: query.search, mode: "insensitive" } },
        { assignedUser: { username: { contains: query.search, mode: "insensitive" } } },
      ],
    });
  }
  if (query.due) {
    const bounds = dayBounds(query);
    and.push(query.due === "today" ? dueWithin(bounds) : dueOutside(bounds));
  }
  if (and.length > 0) where.AND = and;
  return where;
}

/** The day "today" means: the page's own local day if it sent one, else the server's. */
function dayBounds(query: { dayStart?: string; dayEnd?: string }): { start: Date; end: Date } {
  if (query.dayStart && query.dayEnd) return { start: new Date(query.dayStart), end: new Date(query.dayEnd) };
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return { start, end: new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1) };
}

// Due date = taskEndDate once a task has been extended, else its start date —
// the Delegation table's "Due Date" column.
function dueWithin({ start, end }: { start: Date; end: Date }): Prisma.DelegationTaskWhereInput {
  return {
    OR: [
      { taskEndDate: { gte: start, lt: end } },
      { taskEndDate: null, taskStartDate: { gte: start, lt: end } },
    ],
  };
}

// Spelled out instead of NOT(dueWithin): in SQL, NOT over a comparison with a
// NULL taskEndDate is unknown, not true — that dropped every never-extended
// task from "not today".
function dueOutside({ start, end }: { start: Date; end: Date }): Prisma.DelegationTaskWhereInput {
  return {
    OR: [
      { taskEndDate: { lt: start } },
      { taskEndDate: { gte: end } },
      { taskEndDate: null, taskStartDate: { lt: start } },
      { taskEndDate: null, taskStartDate: { gte: end } },
    ],
  };
}

export const delegationService = {
  async getAll(query: DelegationQueryInput, requesterId: number, requesterRole: string) {
    const { skip, take, page, limit } = getPaginationParams(query);

    const userId = requesterRole === "ADMIN" ? query.userId : requesterId;
    const where = delegationListWhere(query, userId);

    const [tasks, total] = await Promise.all([
      prisma.delegationTask.findMany({
        where,
        skip,
        take,
        // id last: without a unique tiebreaker, tasks sharing a start date
        // (common after an import) can swap between pages and show twice or
        // not at all.
        orderBy: [{ status: "asc" }, { taskStartDate: "asc" }, { id: "asc" }],
        include: {
          assignedUser: { select: { id: true, username: true } },
          department: { select: { id: true, name: true } },
          // Latest submission only — lets the frontend show a rejection
          // reason on the task row without a second round-trip.
          history: { orderBy: { createdAt: "desc" }, take: 1 },
        },
      }),
      prisma.delegationTask.count({ where }),
    ]);

    return { data: tasks, pagination: buildPaginationMeta(total, page, limit) };
  },

  async getById(id: number) {
    const task = await prisma.delegationTask.findUnique({
      where: { id },
      include: {
        assignedUser: { select: { id: true, username: true } },
        department: { select: { id: true, name: true } },
        history: { orderBy: { createdAt: "desc" }, take: 10 },
      },
    });
    if (!task) throw Object.assign(new Error("Delegation task not found"), { status: 404 });
    return task;
  },

  // GET /delegation/:id — admins see any task, staff only their own.
  async getByIdForRequester(id: number, requesterId: number, requesterRole: string) {
    const task = await this.getById(id);
    if (requesterRole !== "ADMIN" && task.assignedUserId !== requesterId) {
      throw Object.assign(new Error("You can only view tasks assigned to you"), { status: 403 });
    }
    return task;
  },

  async create(input: CreateDelegationInput, requester: VideoRequester) {
    const existing = await prisma.delegationTask.findUnique({ where: { taskCode: input.taskCode } });
    if (existing) throw Object.assign(new Error(`Task code "${input.taskCode}" already exists`), { status: 409 });
    if (input.sampleVideoId) await videoUploadService.assertAttachable(input.sampleVideoId, requester);

    return prisma.delegationTask.create({
      data: {
        taskCode: input.taskCode,
        departmentId: input.departmentId,
        givenBy: input.givenBy,
        assignedUserId: input.assignedUserId,
        description: input.description,
        taskStartDate: new Date(input.taskStartDate),
        taskEndDate: input.taskEndDate ? new Date(input.taskEndDate) : null,
        frequency: input.frequency,
        enableReminders: input.enableReminders ?? true,
        requireAttachment: input.requireAttachment ?? false,
        sampleImageUrl: input.sampleImageUrl ?? null,
        sampleVideoId: input.sampleVideoId ?? null,
      },
      include: {
        assignedUser: { select: { id: true, username: true } },
        department: { select: { id: true, name: true } },
      },
    });
  },

  // Quick Task: correct the date an open task was assigned. The time of day
  // is kept. With no extended deadline the due date IS the start date, so it
  // moves with it; once there is a deadline, the start can't pass it.
  async setStartDate(id: number, dateStr: string) {
    const openStatuses = ["PENDING", "PLANNED"] as const;
    const task = await prisma.delegationTask.findFirst({ where: { id, isDeleted: false } });
    if (!task) throw Object.assign(new Error("Delegation task not found"), { status: 404 });
    if (!(openStatuses as readonly string[]).includes(task.status)) {
      throw Object.assign(
        new Error(
          task.status === "VERIFY_PENDING"
            ? "This task is waiting for admin approval — its start date can't be changed"
            : "Completed tasks are kept as history — their start date can't be changed"
        ),
        { status: 409 }
      );
    }

    // Built from local parts: this datetime column is read by its server-local
    // calendar day everywhere (serverDayKey, submit()'s deadline, dayBounds).
    const [y, m, d] = dateStr.split("-").map(Number);
    const cur = task.taskStartDate;
    const next = new Date(y, m - 1, d, cur.getHours(), cur.getMinutes(), cur.getSeconds(), cur.getMilliseconds());
    if (task.taskEndDate && serverDayKey(next) > serverDayKey(task.taskEndDate)) {
      throw Object.assign(new Error("Start date can't be after the task's due date"), { status: 400 });
    }

    // Compare-and-set: a submit that lands between the read above and this
    // write must win, not be silently re-dated underneath.
    const changed = await prisma.delegationTask.updateMany({
      where: { id, isDeleted: false, status: { in: [...openStatuses] } },
      data: { taskStartDate: next },
    });
    if (changed.count === 0) {
      throw Object.assign(new Error("Already submitted — refresh the list"), { status: 409 });
    }
    return prisma.delegationTask.findUniqueOrThrow({
      where: { id },
      include: {
        assignedUser: { select: { id: true, username: true } },
        department: { select: { id: true, name: true } },
      },
    });
  },

  // Attach, replace or remove the reference video (Quick Task) — e.g. after
  // the original upload never finished.
  async setSampleVideo(id: number, sampleVideoId: string | null, requester: VideoRequester) {
    const task = await prisma.delegationTask.findFirst({ where: { id, isDeleted: false }, select: { id: true } });
    if (!task) throw Object.assign(new Error("Delegation task not found"), { status: 404 });
    if (sampleVideoId) await videoUploadService.assertAttachable(sampleVideoId, requester);
    return prisma.delegationTask.update({
      where: { id },
      data: { sampleVideoId },
      include: {
        assignedUser: { select: { id: true, username: true } },
        department: { select: { id: true, name: true } },
      },
    });
  },

  /**
   * Imports (or re-imports) delegation tasks from the Settings CSV import.
   * The sheet's Status + Admin Done decide where each task lands, mirroring
   * what the same work would look like if it had been done in the app:
   *   Done + Admin Done   → DONE, submission pre-approved
   *   Done, no Admin Done → VERIFY_PENDING, submission waits in Admin Approve
   *   Extend date         → PLANNED, taskEndDate = Planned Date (like submit())
   *   blank               → PENDING
   * A task code that already exists is refreshed from the sheet — unless
   * someone has worked on it in the app, in which case only its details
   * change and its progress (status, dates, assignee, history) is kept.
   * Missing departments are created; nothing is skipped silently.
   */
  async importMany(input: ImportDelegationsInput) {
    const results = {
      created: 0,
      updated: 0,
      keptAppProgress: 0,
      awaitingApproval: 0,
      departmentsCreated: [] as string[],
      errors: [] as string[],
    };
    const now = new Date();
    // submissionDate is date-only; an extension's real date isn't in the sheet.
    const importDay = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));

    const deptIdByName = new Map(
      (await prisma.department.findMany({ select: { id: true, name: true } }))
        .map((d) => [d.name.trim().toLowerCase(), d.id])
    );
    // Exact name first; a case-insensitive match only when it's unambiguous.
    const users = await prisma.user.findMany({ select: { id: true, username: true } });
    const userIdByExact = new Map(users.map((u) => [normalizeUsername(u.username), u.id]));
    const userIdsByLower = new Map<string, number[]>();
    for (const u of users) {
      const key = normalizeUsername(u.username).toLowerCase();
      userIdsByLower.set(key, [...(userIdsByLower.get(key) ?? []), u.id]);
    }
    const userIdFor = (raw: string) => {
      const name = normalizeUsername(raw);
      const lower = userIdsByLower.get(name.toLowerCase());
      return userIdByExact.get(name) ?? (lower?.length === 1 ? lower[0] : undefined);
    };

    for (const t of input) {
      try {
        const deptKey = t.departmentName.trim().toLowerCase();
        let departmentId = deptIdByName.get(deptKey);
        if (!departmentId) {
          const dept = await prisma.department.create({ data: { name: t.departmentName.trim() } });
          departmentId = dept.id;
          deptIdByName.set(deptKey, dept.id);
          results.departmentsCreated.push(dept.name);
        }

        const userId = userIdFor(t.assignedUsername);
        if (!userId) {
          results.errors.push(`${t.taskCode}: user "${t.assignedUsername}" not found`);
          continue;
        }

        const isDone = t.status === "DONE" || t.status === "VERIFY_PENDING";
        if (isDone && !t.submissionDate) {
          results.errors.push(`${t.taskCode}: Done status needs an Actual date`);
          continue;
        }
        const adminDone = /^(done|yes|true|1)$/i.test(t.adminDoneStatus?.trim() ?? "");
        const extended = t.status === "PLANNED";

        const taskStartDate = new Date(t.taskStartDate);
        const taskEndDate = extended && t.taskEndDate ? new Date(t.taskEndDate) : null;
        const status = isDone ? (adminDone ? "DONE" : "VERIFY_PENDING") : extended ? "PLANNED" : "PENDING";

        const history = (delegationTaskId: number): Prisma.DelegationHistoryUncheckedCreateInput | null => {
          const base = {
            delegationTaskId,
            submittedByUserId: userId,
            taskDescription: t.description,
            givenBy: t.givenBy,
            remarks: t.remarks,
            importedAt: now,
          };
          if (isDone) {
            const submissionDate = new Date(t.submissionDate!);
            return {
              ...base,
              status: "DONE",
              submissionDate,
              imageUrl: t.imageUrl,
              isLate: submissionDate > (taskEndDate ?? taskStartDate),
              adminDoneStatus: adminDone ? "Done" : null,
              // Pre-approved only when the sheet says an admin already checked
              // it; otherwise it's a real pending review (no reviewer is set
              // either way — that's what marks the approval as import-made).
              reviewStatus: adminDone ? "APPROVED" : "PENDING",
              reviewedAt: adminDone ? now : null,
            };
          }
          if (extended && taskEndDate) {
            return { ...base, status: "EXTEND_DATE", submissionDate: importDay, nextTargetDate: taskEndDate };
          }
          return null;
        };

        const details = {
          departmentId,
          givenBy: t.givenBy,
          description: t.description,
          frequency: t.frequency,
          ...(t.enableReminders !== undefined && { enableReminders: t.enableReminders }),
          ...(t.requireAttachment !== undefined && { requireAttachment: t.requireAttachment }),
        };

        const existing = await prisma.delegationTask.findUnique({
          where: { taskCode: t.taskCode },
          select: { id: true, isDeleted: true },
        });

        if (!existing) {
          await prisma.$transaction(async (tx) => {
            const task = await tx.delegationTask.create({
              data: {
                ...details,
                taskCode: t.taskCode,
                assignedUserId: userId,
                taskStartDate,
                taskEndDate,
                status,
                isDeleted: t.isDeleted ?? false,
              },
            });
            const row = history(task.id);
            if (row) await tx.delegationHistory.create({ data: row });
          });
          results.created++;
          if (status === "VERIFY_PENDING") results.awaitingApproval++;
          continue;
        }

        // In-app work leaves rows the importer never makes: a submission or
        // extension (importedAt null), an admin review (reviewer set), or a
        // transfer. The sheet must not undo any of that.
        const [appHistory, transfers] = await Promise.all([
          prisma.delegationHistory.count({
            where: {
              delegationTaskId: existing.id,
              OR: [{ importedAt: null }, { reviewedByUserId: { not: null } }],
            },
          }),
          prisma.taskTransferLog.count({ where: { delegationTaskId: existing.id } }),
        ]);

        // Deleting is one-way: the sheet can delete a task, never restore one.
        const isDeleted = existing.isDeleted || (t.isDeleted ?? false);

        if (appHistory > 0 || transfers > 0) {
          await prisma.delegationTask.update({ where: { id: existing.id }, data: { ...details, isDeleted } });
          results.keptAppProgress++;
          continue;
        }

        await prisma.$transaction(async (tx) => {
          await tx.delegationHistory.deleteMany({
            where: { delegationTaskId: existing.id, importedAt: { not: null } },
          });
          await tx.delegationTask.update({
            where: { id: existing.id },
            data: { ...details, assignedUserId: userId, taskStartDate, taskEndDate, status, isDeleted },
          });
          const row = history(existing.id);
          if (row) await tx.delegationHistory.create({ data: row });
        });
        results.updated++;
        if (status === "VERIFY_PENDING") results.awaitingApproval++;
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        results.errors.push(`${t.taskCode}: ${msg}`);
      }
    }

    return results;
  },

  async updateStatus(id: number, status: "PENDING" | "PLANNED" | "VERIFY_PENDING" | "DONE") {
    await this.getById(id);
    return prisma.delegationTask.update({ where: { id }, data: { status } });
  },

  async softDelete(id: number, requesterRole: string) {
    if (requesterRole !== "ADMIN") {
      throw Object.assign(new Error("Only admin can delete delegation tasks"), { status: 403 });
    }
    await this.getById(id);
    return prisma.delegationTask.update({ where: { id }, data: { isDeleted: true } });
  },

  async previewHardDelete(ids: number[]) {
    const [deletable, completedSkipped] = await Promise.all([
      prisma.delegationTask.count({ where: { id: { in: ids }, isDeleted: false, status: { not: "DONE" } } }),
      prisma.delegationTask.count({ where: { id: { in: ids }, isDeleted: false, status: "DONE" } }),
    ]);
    return { deletable, completedSkipped };
  },

  /**
   * Permanent delete (Quick Task page), unlike softDelete above which the
   * Delegation page uses. DONE tasks are skipped: they are the completed
   * history, and delegation stats only count isDeleted:false rows, so even a
   * soft delete would drop them from reports. Submission history of the
   * deleted (unfinished) tasks cascades with them.
   */
  async hardDeleteMany(ids: number[], adminId: number) {
    const tasks = await prisma.delegationTask.findMany({
      where: { id: { in: ids }, isDeleted: false },
      select: { id: true, taskCode: true, status: true },
    });
    const deletable = tasks.filter((t) => t.status !== "DONE");
    const skippedCompleted = tasks.length - deletable.length;
    if (deletable.length === 0) {
      throw Object.assign(
        new Error(skippedCompleted > 0 ? "Completed tasks can't be deleted — they are kept as history" : "Task not found"),
        { status: skippedCompleted > 0 ? 400 : 404 }
      );
    }

    return prisma.$transaction(async (tx) => {
      const deleted = await tx.delegationTask.deleteMany({
        where: { id: { in: deletable.map((t) => t.id) }, status: { not: "DONE" } },
      });
      const requests = await pruneDeletedCodesFromPendingRequests(
        tx,
        { delegationTaskCodes: deletable.map((t) => t.taskCode) },
        adminId
      );
      return {
        deleted: deleted.count,
        skippedCompleted,
        transferRequestsUpdated: requests.updated,
        transferRequestsRejected: requests.rejected,
      };
    });
  },

  // Only the assignee (or an admin) may submit a task. Photo OR video, never
  // both; a video may still be uploading — the submission is recorded at once
  // and the video catches up (same rule as Assign Task).
  async submit(id: number, input: SubmitDelegationInput, submittedByUserId: number, requesterRole: string) {
    if (input.imageUrl && input.videoId) {
      throw Object.assign(new Error("Attach either a photo or a video, not both"), { status: 400 });
    }
    const task = await this.getById(id);

    if (requesterRole !== "ADMIN" && task.assignedUserId !== submittedByUserId) {
      throw Object.assign(new Error("You can only submit tasks assigned to you"), { status: 403 });
    }
    if (task.isDeleted) {
      throw Object.assign(new Error("This task has been deleted"), { status: 409 });
    }
    if (task.status === "VERIFY_PENDING") {
      throw Object.assign(new Error("Already submitted — waiting for admin approval"), { status: 409 });
    }
    if (task.status === "DONE") {
      throw Object.assign(new Error("This task is already completed"), { status: 409 });
    }

    if (task.requireAttachment && !input.imageUrl && !input.videoId) {
      throw Object.assign(new Error("This task requires an attached photo or video"), { status: 400 });
    }
    if (input.videoId) {
      await videoUploadService.assertAttachable(input.videoId, { userId: submittedByUserId, role: requesterRole });
    }

    // UTC midnight of the server's calendar day, as the import does: a local
    // midnight here would save submissionDate (a DATE) as the day before on
    // an IST server.
    const now = new Date();
    const today = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
    // taskEndDate is the effective deadline once the task has been extended
    // at least once; taskStartDate (the fixed assignment date) is the
    // deadline only until the first extension sets a real one.
    const due = new Date(task.taskEndDate ?? task.taskStartDate);
    const deadline = new Date(Date.UTC(due.getFullYear(), due.getMonth(), due.getDate()));
    const isLate = today > deadline;

    // After user submits "Done" → VERIFY_PENDING until admin approves it
    // After user submits "Extend date" → move to PLANNED
    const newStatus = input.status === "DONE" ? "VERIFY_PENDING" : "PLANNED";
    const isExtending = input.status === "EXTEND_DATE" && !!input.nextTargetDate;

    try {
      return await prisma.$transaction(async (tx) => {
        // The status change doubles as the lock: it only matches while the task
        // is still open, so a retry or double-click that slipped past the check
        // above can't queue a second "Done" for approval.
        const claimed = await tx.delegationTask.updateMany({
          where: { id, isDeleted: false, status: { in: ["PENDING", "PLANNED"] } },
          data: {
            status: newStatus,
            // taskStartDate is the fixed assignment date and is never touched by
            // an extension — only taskEndDate (the effective deadline) moves,
            // and moves again on every subsequent extension.
            ...(isExtending && { taskEndDate: new Date(input.nextTargetDate!) }),
          },
        });
        if (claimed.count === 0) {
          throw Object.assign(new Error("Already submitted — refresh the list"), { status: 409 });
        }

        return tx.delegationHistory.create({
          data: {
            delegationTaskId: id,
            submittedByUserId,
            submissionDate: today,
            status: input.status,
            nextTargetDate: input.nextTargetDate ? new Date(input.nextTargetDate) : undefined,
            remarks: input.remarks,
            imageUrl: input.imageUrl,
            videoId: input.videoId,
            taskDescription: task.description,
            givenBy: task.givenBy,
            isLate,
            // "Done" submissions wait for admin verification (see reviewSubmission)
            // before they actually count as complete. "Extend date" isn't a
            // completion claim, so it needs no review.
            reviewStatus: input.status === "DONE" ? "PENDING" : undefined,
          },
        });
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw Object.assign(new Error("This video is already attached to another submission"), { status: 409 });
      }
      throw err;
    }
  },

  async getHistory(query: DelegationHistoryQueryInput, requesterId: number, requesterRole: string) {
    const { skip, take, page, limit } = getPaginationParams(query);

    const userId = requesterRole === "ADMIN" ? query.userId : requesterId;

    const where: Prisma.DelegationHistoryWhereInput = {};
    if (userId) where.submittedByUserId = userId;
    if (query.startDate || query.endDate) {
      where.submissionDate = {
        ...(query.startDate ? { gte: new Date(query.startDate) } : {}),
        ...(query.endDate ? { lte: new Date(query.endDate) } : {}),
      };
    }
    if (query.search) {
      where.OR = [
        { taskDescription: { contains: query.search, mode: "insensitive" } },
        { delegationTask: { taskCode: { contains: query.search, mode: "insensitive" } } },
        { submittedBy: { username: { contains: query.search, mode: "insensitive" } } },
      ];
    }

    const [history, total] = await Promise.all([
      prisma.delegationHistory.findMany({
        where,
        skip,
        take,
        orderBy: { submissionDate: "desc" },
        include: {
          submittedBy: { select: { id: true, username: true } },
          delegationTask: { select: { taskCode: true, frequency: true } },
        },
      }),
      prisma.delegationHistory.count({ where }),
    ]);

    return { data: history, pagination: buildPaginationMeta(total, page, limit) };
  },

  async markHistoryAdminDone(historyIds: number[]) {
    return prisma.delegationHistory.updateMany({
      where: { id: { in: historyIds } },
      data: { adminDoneStatus: "Done" },
    });
  },

  // "Done" submissions awaiting or already given a verdict — reviewStatus is
  // null for EXTEND_DATE rows, which never enter this list at all.
  // Every PENDING submission plus the latest reviewed ones. One capped list
  // used to hide pending items behind hundreds of reviewed rows — e.g. after
  // a sheet import pre-approves most of them — so the admin couldn't act.
  async listSubmissionsForReview() {
    const include = {
      submittedBy: { select: { id: true, username: true } },
      reviewedBy: { select: { id: true, username: true } },
      delegationTask: {
        select: {
          taskCode: true,
          description: true,
          assignedUser: { select: { id: true, username: true } },
        },
      },
    } as const;
    const [pending, reviewed] = await Promise.all([
      prisma.delegationHistory.findMany({
        where: { reviewStatus: "PENDING" },
        orderBy: { createdAt: "desc" },
        include,
      }),
      prisma.delegationHistory.findMany({
        where: { reviewStatus: { in: ["APPROVED", "REJECTED"] } },
        orderBy: { createdAt: "desc" },
        take: 200,
        include,
      }),
    ]);
    return [...pending, ...reviewed];
  },

  // Approve/reject race: only the first review claims a PENDING submission
  // (compare-and-set in one transaction). A second admin acting at the same
  // moment gets 409 instead of both passing a read-then-write check.
  async reviewSubmission(
    historyId: number,
    reviewedByUserId: number,
    decision: "APPROVED" | "REJECTED",
    reviewNote?: string
  ) {
    return prisma.$transaction(async (tx) => {
      const claimed = await tx.delegationHistory.updateMany({
        where: { id: historyId, reviewStatus: "PENDING" },
        data: {
          reviewStatus: decision,
          reviewedByUserId,
          reviewedAt: new Date(),
          ...(decision === "REJECTED" && { reviewNote }),
        },
      });
      if (claimed.count === 0) {
        const exists = await tx.delegationHistory.findUnique({ where: { id: historyId }, select: { id: true } });
        if (!exists) throw Object.assign(new Error("Submission not found"), { status: 404 });
        throw Object.assign(new Error("This submission has already been reviewed"), { status: 409 });
      }

      const history = await tx.delegationHistory.findUniqueOrThrow({ where: { id: historyId } });
      await tx.delegationTask.update({
        where: { id: history.delegationTaskId },
        data: { status: decision === "APPROVED" ? "DONE" : "PENDING" },
      });
      return history;
    });
  },

  approveSubmission(historyId: number, reviewedByUserId: number) {
    return this.reviewSubmission(historyId, reviewedByUserId, "APPROVED");
  },

  rejectSubmission(historyId: number, reviewedByUserId: number, reviewNote?: string) {
    return this.reviewSubmission(historyId, reviewedByUserId, "REJECTED", reviewNote);
  },

  async getMisStats(query: DelegationMisQueryInput, requesterRole: string, requesterId: number) {
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);

    const effectiveUserId = requesterRole === "ADMIN" ? query.userId : requesterId;
    const base: Prisma.DelegationTaskWhereInput = { isDeleted: false };
    if (effectiveUserId) base.assignedUserId = effectiveUserId;
    if (query.startDate || query.endDate) {
      base.taskStartDate = {
        ...(query.startDate ? { gte: new Date(query.startDate) } : {}),
        ...(query.endDate ? { lte: endOfDay(query.endDate) } : {}),
      };
    }

    // Submitted "Done" but not yet approved by an admin (VERIFY_PENDING) is its
    // own bucket: the user has finished, so it is neither Pending nor Overdue,
    // and it is not Done until approved. Same buckets as getReport().
    const [total, done, verifyPending, overdue] = await Promise.all([
      prisma.delegationTask.count({ where: base }),
      prisma.delegationTask.count({ where: { ...base, status: "DONE" } }),
      prisma.delegationTask.count({ where: { ...base, status: "VERIFY_PENDING" } }),
      // Open (PENDING/PLANNED) and past the effective deadline: the extended
      // end date when set, else the start date — the rule submit() uses.
      prisma.delegationTask.count({
        where: {
          AND: [
            base,
            { status: { in: ["PENDING", "PLANNED"] } },
            {
              OR: [
                { taskEndDate: null, taskStartDate: { lt: today } },
                { taskEndDate: { lt: today } },
              ],
            },
          ],
        },
      }),
    ]);

    const pending = total - done - verifyPending;
    const completionRate = total > 0 ? parseFloat(((done / total) * 100).toFixed(1)) : 0;
    return { total, done, verifyPending, pending, overdue, completionRate };
  },

  async getMisStaffStats(query: Pick<DelegationMisQueryInput, "startDate" | "endDate"> & { userId?: number }) {
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);

    const where: Prisma.DelegationTaskWhereInput = { isDeleted: false };
    if (query.startDate || query.endDate) {
      where.taskStartDate = {
        ...(query.startDate ? { gte: new Date(query.startDate) } : {}),
        ...(query.endDate ? { lte: endOfDay(query.endDate) } : {}),
      };
    }
    if (query.userId != null) where.assignedUserId = query.userId;

    const tasks = await prisma.delegationTask.findMany({
      where: {
        ...where,
        // Only include delegation tasks belonging to ACTIVE users
        assignedUser: { status: "ACTIVE" },
      },
      select: {
        assignedUserId: true,
        status: true,
        assignedUser: { select: { username: true, email: true } },
        // The latest approved "Done" submission's on-time flag — the same
        // submission that actually flipped this task's status to DONE (see
        // approveSubmission()). A task can also carry an earlier REJECTED
        // "Done" attempt; only the approved one represents real completion.
        // Bucketing this by the task's own taskStartDate (the same filter
        // `where` above already applies) instead of a separate query keyed
        // to DelegationHistory.submissionDate avoids a numerator/denominator
        // mismatch — see docs/migration/DECISIONS.md, "on-time % could read
        // over 100%".
        history: {
          where: { status: "DONE", reviewStatus: "APPROVED" },
          orderBy: { createdAt: "desc" },
          take: 1,
          select: { isLate: true },
        },
      },
    });

    const map = new Map<number, { username: string; email: string; total: number; done: number; onTime: number; verifyPending: number }>();
    for (const t of tasks) {
      if (!map.has(t.assignedUserId)) {
        map.set(t.assignedUserId, {
          username: t.assignedUser.username,
          email: t.assignedUser.email ?? "",
          total: 0,
          done: 0,
          onTime: 0,
          verifyPending: 0,
        });
      }
      const s = map.get(t.assignedUserId)!;
      s.total++;
      if (t.status === "DONE") {
        s.done++;
        if (t.history[0]?.isLate === false) s.onTime++;
      } else if (t.status === "VERIFY_PENDING") {
        // Submitted, waiting for admin approval: not Pending, not yet Done.
        s.verifyPending++;
      }
    }

    return Array.from(map.entries())
      .map(([userId, s]) => ({
        userId,
        username: s.username,
        email: s.email,
        total: s.total,
        done: s.done,
        onTime: s.onTime,
        verifyPending: s.verifyPending,
        // Still with the user: PENDING or PLANNED (extended).
        pending: s.total - s.done - s.verifyPending,
        progress: s.total > 0 ? Math.round((s.done / s.total) * 100) : 0,
      }))
      .sort((a, b) => b.progress - a.progress);
  },

  /**
   * One row per Delegation task behind a person's MIS numbers for a week, for
   * the MIS drill-down. Same filters as getMisStaffStats: this week's tasks
   * plus older tasks not yet DONE (the backlog counted in All Pending).
   */
  async getMisOccurrences(userId: number, weekStart: string, weekEnd: string) {
    const tasks = await prisma.delegationTask.findMany({
      where: {
        isDeleted: false,
        assignedUserId: userId,
        assignedUser: { status: "ACTIVE" },
        taskStartDate: { lte: endOfDay(weekEnd) },
        OR: [{ taskStartDate: { gte: new Date(weekStart) } }, { status: { not: "DONE" } }],
      },
      select: {
        description: true,
        taskStartDate: true,
        taskEndDate: true,
        status: true,
        // "Done" submissions that were approved (the one that completed the
        // task) or are still waiting for review (VERIFY_PENDING tasks).
        history: {
          where: { status: "DONE", reviewStatus: { in: ["APPROVED", "PENDING"] } },
          orderBy: { createdAt: "desc" },
          take: 5,
          select: { isLate: true, submissionDate: true, reviewStatus: true },
        },
      },
    });

    return tasks.map((t) => {
      const approved = t.history.find((h) => h.reviewStatus === "APPROVED");
      const awaiting = t.history.find((h) => h.reviewStatus === "PENDING");
      return {
        title: t.description,
        taskStartDate: t.taskStartDate,
        // Effective deadline — an extended date moves it (taskStartDate is fixed).
        deadline: t.taskEndDate ?? t.taskStartDate,
        status: t.status,
        isLate: approved?.isLate ?? null,
        completedOn: approved?.submissionDate ?? null,
        // Set only while the task waits for admin approval.
        submittedOn: t.status === "VERIFY_PENDING" ? awaiting?.submissionDate ?? null : null,
      };
    });
  },

  /**
   * Every delegation task assigned in [startDate, endDate] (the same
   * taskStartDate filter the Delegation page uses) plus a per-person
   * summary following getMisStaffStats()'s definitions, for the Download
   * Report page.
   */
  async getReport(query: ReportQueryInput, requesterId: number, requesterRole: string) {
    const userId = requesterRole === "ADMIN" ? query.userId : requesterId;

    const where: Prisma.DelegationTaskWhereInput = {
      isDeleted: false,
      taskStartDate: { gte: new Date(query.startDate), lte: endOfDay(query.endDate) },
      ...(userId ? { assignedUserId: userId } : {}),
      ...(query.departmentId ? { departmentId: query.departmentId } : {}),
    };

    const count = await prisma.delegationTask.count({ where });
    if (count > REPORT_MAX_ROWS) throw tooManyRowsError("delegation", count);

    const tasks = await prisma.delegationTask.findMany({
      where,
      orderBy: [{ taskStartDate: "asc" }, { id: "asc" }],
      select: {
        taskCode: true,
        givenBy: true,
        description: true,
        frequency: true,
        taskStartDate: true,
        taskEndDate: true,
        status: true,
        assignedUser: { select: { id: true, username: true } },
        department: { select: { name: true } },
        history: {
          orderBy: { createdAt: "desc" },
          select: { submissionDate: true, status: true, remarks: true, imageUrl: true, videoId: true, isLate: true, reviewStatus: true },
        },
      },
    });

    const now = new Date();
    const today = serverDayKey(now);

    const tallies = new Map<
      number,
      { userId: number; username: string; total: number; done: number; onTime: number; verifyPending: number; pending: number; overdue: number }
    >();

    const rows = tasks.map((t) => {
      // taskEndDate is the effective deadline once extended; until then the
      // fixed assignment date is — the same rule submit() applies.
      const deadline = serverDayKey(t.taskEndDate ?? t.taskStartDate);
      const isOpen = t.status === "PENDING" || t.status === "PLANNED";
      const overdue = isOpen && today > deadline;
      const latest = t.history[0];
      const latestDone = t.history.find((h) => h.status === "DONE");
      // The approved "Done" is the submission that actually completed the
      // task (see approveSubmission()); an earlier rejected one doesn't count.
      const approvedDone = t.history.find((h) => h.status === "DONE" && h.reviewStatus === "APPROVED");

      const s = tallies.get(t.assignedUser.id) ?? {
        userId: t.assignedUser.id, username: t.assignedUser.username,
        total: 0, done: 0, onTime: 0, verifyPending: 0, pending: 0, overdue: 0,
      };
      s.total++;
      if (t.status === "DONE") {
        s.done++;
        if (approvedDone?.isLate === false) s.onTime++;
      } else if (t.status === "VERIFY_PENDING") {
        s.verifyPending++;
      } else {
        s.pending++;
      }
      if (overdue) s.overdue++;
      tallies.set(t.assignedUser.id, s);

      return {
        taskCode: t.taskCode,
        department: t.department.name,
        givenBy: t.givenBy,
        assignedTo: t.assignedUser.username,
        description: t.description,
        frequency: t.frequency,
        assignedOn: serverDayKey(t.taskStartDate),
        deadline,
        status: t.status,
        overdue,
        extensions: t.history.filter((h) => h.status === "EXTEND_DATE").length,
        lastUpdateOn: latest ? dateColumnKey(latest.submissionDate) : null,
        lastAction: latest?.status ?? null,
        lastRemarks: latest?.remarks ?? null,
        reviewStatus: latestDone?.reviewStatus ?? null,
        completedOn: approvedDone ? dateColumnKey(approvedDone.submissionDate) : null,
        submittedLate: approvedDone ? approvedDone.isLate : null,
        attachmentUrl: t.history.find((h) => h.imageUrl)?.imageUrl ?? null,
        hasVideo: t.history.some((h) => !!h.videoId),
      };
    });

    const summary = [...tallies.values()]
      .map((s) => ({ ...s, completionRate: s.total > 0 ? Math.round((s.done / s.total) * 100) : 0 }))
      .sort((a, b) => a.username.localeCompare(b.username));

    return { rows, summary };
  },

  // Same filters as the list (status excepted — that's what it groups by), so
  // each status badge equals that tab's list total. No filters = whole scope.
  async getStatusCounts(query: DelegationCountsQueryInput, requesterRole: string, requesterId: number) {
    const effectiveUserId = requesterRole === "ADMIN" ? query.userId : requesterId;
    const where = delegationListWhere(query, effectiveUserId);

    const counts = await prisma.delegationTask.groupBy({
      by: ["status"],
      where,
      _count: { status: true },
    });

    const byStatus = counts.reduce(
      (acc, c) => ({ ...acc, [c.status]: c._count.status }),
      { PENDING: 0, PLANNED: 0, VERIFY_PENDING: 0, DONE: 0 } as Record<string, number>
    );
    if (!query.withDue) return byStatus;

    // The Delegation page's Pending (due today) and Upcoming (due any other
    // day) tabs — same WHERE as those two lists, so the badges match them.
    const [today, upcoming] = await Promise.all([
      prisma.delegationTask.count({ where: delegationListWhere({ ...query, status: "PENDING", due: "today" }, effectiveUserId) }),
      prisma.delegationTask.count({ where: delegationListWhere({ ...query, status: "PENDING", due: "not_today" }, effectiveUserId) }),
    ]);
    return { ...byStatus, TODAY: today, UPCOMING: upcoming };
  },
};
