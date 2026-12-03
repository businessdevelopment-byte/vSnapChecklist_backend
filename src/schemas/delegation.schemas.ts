import { z } from "zod";
import { searchParam } from "./checklist.schemas";
import { isSaneStartYear, START_DATE_RANGE_MESSAGE } from "../utils/startDateSanity";

export const createDelegationSchema = z.object({
  taskCode: z.string().min(1).max(50),
  departmentId: z.number().int().positive(),
  givenBy: z.string().min(1).max(100),
  assignedUserId: z.number().int().positive(),
  description: z.string().min(1),
  taskStartDate: z.string().refine((v) => !isNaN(Date.parse(v)), "Invalid start date/time"),
  taskEndDate: z.string().refine((v) => !isNaN(Date.parse(v)), "Invalid end date/time").optional().nullable(),
  frequency: z.enum(["ONE_TIME", "CRITICAL", "URGENT"]),
  enableReminders: z.boolean().default(true),
  requireAttachment: z.boolean().default(false),
  sampleImageUrl: z.string().url().optional().nullable(),
  // A VideoAsset id (POST /api/videos). It may still be uploading.
  sampleVideoId: z.string().cuid().optional().nullable(),
});

export const updateDelegationStatusSchema = z.object({
  status: z.enum(["PENDING", "PLANNED", "VERIFY_PENDING", "DONE"]),
});

export const submitDelegationSchema = z.object({
  status: z.enum(["DONE", "EXTEND_DATE"]),
  nextTargetDate: z.string().date().optional(),
  remarks: z.string().optional(),
  imageUrl: z.string().url().optional(),
  // A VideoAsset id (POST /api/videos). It may still be uploading.
  videoId: z.string().cuid().optional(),
}).superRefine((data, ctx) => {
  if (data.status === "EXTEND_DATE" && !data.nextTargetDate) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["nextTargetDate"],
      message: "nextTargetDate is required when extending",
    });
  }
});

export const adminDoneDelegationSchema = z.object({
  historyIds: z.array(z.number().int().positive()).min(1),
});

export const importDelegationsSchema = z.array(
  z.object({
    taskCode: z.string().min(1).max(50),
    departmentName: z.string().min(1),
    givenBy: z.string().min(1).max(100),
    assignedUsername: z.string().min(1),
    description: z.string().min(1),
    taskStartDate: z.string().refine((v) => !isNaN(Date.parse(v)), "Invalid start date"),
    // Only for status PLANNED (sheet "Extend date"): the extended deadline.
    taskEndDate: z.string().refine((v) => !isNaN(Date.parse(v)), "Invalid planned date").optional(),
    frequency: z.enum(["ONE_TIME", "CRITICAL", "URGENT"]),
    enableReminders: z.boolean().optional(),
    requireAttachment: z.boolean().optional(),
    status: z.enum(["PENDING", "PLANNED", "VERIFY_PENDING", "DONE"]).optional(),
    isDeleted: z.boolean().optional(),
    // Only present when a completed historical submission should be recreated alongside the task.
    submissionDate: z.string().refine((v) => !isNaN(Date.parse(v)), "Invalid actual date").optional(),
    remarks: z.string().optional(),
    imageUrl: z.string().optional(),
    adminDoneStatus: z.string().optional(),
  })
).min(1).max(2000);

export const reviewSubmissionSchema = z.object({
  reviewNote: z.string().optional(),
});

export const delegationQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(200).default(100),
  userId: z.coerce.number().int().positive().optional(),
  departmentId: z.coerce.number().int().positive().optional(),
  status: z.enum(["PENDING", "PLANNED", "VERIFY_PENDING", "DONE"]).optional(),
  frequency: z.enum(["ONE_TIME", "CRITICAL", "URGENT"]).optional(),
  startDate: z.string().date().optional(),
  endDate: z.string().date().optional(),
  search: searchParam,
  nameFilter: z.string().optional(),
  // Splits pending work by its due date (taskEndDate ?? taskStartDate):
  // "today" = due inside [dayStart, dayEnd), "not_today" = due on any other
  // day. The page sends its own local day so "today" matches the Due Date it
  // shows; without it the server's local day is used.
  due: z.enum(["today", "not_today"]).optional(),
  dayStart: z.string().datetime().optional(),
  dayEnd: z.string().datetime().optional(),
});

// The list's filters minus paging, status and due — GET /delegation/status-counts.
// withDue=1 adds TODAY / UPCOMING (pending due today / any other day); off by
// default so callers that sum every key (Dashboard) keep their total.
export const delegationCountsQuerySchema = delegationQuerySchema
  .omit({ page: true, limit: true, status: true, due: true })
  .extend({ withDue: z.literal("1").optional() });

export const delegationHistoryQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(200).default(100),
  userId: z.coerce.number().int().positive().optional(),
  startDate: z.string().date().optional(),
  endDate: z.string().date().optional(),
  search: searchParam,
});

export const delegationMisQuerySchema = z.object({
  startDate: z.string().date().optional(),
  endDate:   z.string().date().optional(),
  userId:    z.coerce.number().int().positive().optional(),
});

export const deleteDelegationsSchema = z.object({
  ids: z.array(z.coerce.number().int().positive()).min(1).max(2000),
});

// Quick Task: an admin corrects the date a still-open task was assigned.
export const setDelegationStartDateSchema = z.object({
  taskStartDate: z
    .string()
    .date("Enter a valid start date") // "YYYY-MM-DD"
    .refine(isSaneStartYear, START_DATE_RANGE_MESSAGE),
});

export type CreateDelegationInput = z.infer<typeof createDelegationSchema>;
export type SubmitDelegationInput = z.infer<typeof submitDelegationSchema>;
export type DelegationQueryInput = z.infer<typeof delegationQuerySchema>;
export type DelegationCountsQueryInput = z.infer<typeof delegationCountsQuerySchema>;
export type DelegationHistoryQueryInput = z.infer<typeof delegationHistoryQuerySchema>;
export type DelegationMisQueryInput = z.infer<typeof delegationMisQuerySchema>;
export type ImportDelegationsInput = z.infer<typeof importDelegationsSchema>;
