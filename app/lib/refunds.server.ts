import {
  and,
  count,
  countDistinct,
  desc,
  eq,
  isNotNull,
  isNull,
  sql,
} from "drizzle-orm";
import { db } from "~/db";
import {
  coupons,
  courses,
  lessons,
  lessonProgress,
  LessonProgressStatus,
  modules,
  purchases,
  PurchaseType,
  refundRequests,
  RefundRequestStatus,
  refunds,
  RefundStatus,
  UserRole,
  users,
  videoWatchEvents,
} from "~/db/schema";
import {
  type AppDb,
  endEnrolment,
  isActivelyEnrolled,
} from "~/lib/enrolments.server";
import { getDiscountForCountry } from "~/lib/ppp";
import { formatPrice } from "~/lib/utils";

export const REFUND_WINDOW_DAYS = 14;
export const USAGE_LIMIT_SECONDS = 2 * 60 * 60;

export type TeamLicenceState = "active" | "frozen" | "refunded";

export type IndividualRefundOffer = {
  purchaseId: number;
  amount: number;
  lastDayInWindow: string;
};

export type CreateRefundRequestResult =
  | {
      ok: true;
      refundRequest: typeof refundRequests.$inferSelect;
      refundableAmount: number;
    }
  | {
      ok: false;
      status: 403 | 404 | 409;
      message: string;
    };

export type RefundEligibilityChecklist =
  | {
      purchaseType: PurchaseType.Individual;
      daysSincePurchase: number;
      withinRefundWindow: boolean;
      underUsageLimit: boolean;
      watchTimeSeconds: number;
      noClaimedSeats: null;
      claimedSeatsCount: null;
    }
  | {
      purchaseType: PurchaseType.TeamLicence;
      daysSincePurchase: number;
      withinRefundWindow: boolean;
      underUsageLimit: null;
      watchTimeSeconds: null;
      noClaimedSeats: boolean;
      claimedSeatsCount: number;
    };

export type ApproveRefundRequestResult =
  | {
      ok: true;
      refundRequest: typeof refundRequests.$inferSelect;
      refund: typeof refunds.$inferSelect;
    }
  | { ok: false; status: 403 | 404 | 409; message: string };

export type DeclineRefundRequestResult =
  | {
      ok: true;
      refundRequest: typeof refundRequests.$inferSelect;
    }
  | { ok: false; status: 403 | 404 | 409; message: string };

export type TransitionRefundResult =
  | { ok: true; refund: typeof refunds.$inferSelect }
  | { ok: false; status: 404 | 409; message: string };

const MS_PER_DAY = 86_400_000;

export function calendarDay(when: Date): string {
  const year = when.getUTCFullYear();
  const month = String(when.getUTCMonth() + 1).padStart(2, "0");
  const day = String(when.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function lastDayOfWindow(purchasedAtIso: string): string {
  const deadline = new Date(purchasedAtIso);
  deadline.setUTCDate(deadline.getUTCDate() + REFUND_WINDOW_DAYS);
  return calendarDay(deadline);
}

export function isWithinRefundWindow(
  purchasedAtIso: string,
  referenceDate: Date = new Date()
): boolean {
  const purchasedDay = calendarDay(new Date(purchasedAtIso));
  const refDay = calendarDay(referenceDate);
  return refDay >= purchasedDay && refDay <= lastDayOfWindow(purchasedAtIso);
}

export function daysSincePurchase(
  purchasedAtIso: string,
  now: Date = new Date()
): number {
  const purchased = new Date(purchasedAtIso);
  const purchasedMidnight = Date.UTC(
    purchased.getUTCFullYear(),
    purchased.getUTCMonth(),
    purchased.getUTCDate()
  );
  const nowMidnight = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate()
  );
  return Math.max(0, Math.floor((nowMidnight - purchasedMidnight) / MS_PER_DAY));
}

export function getWatchTimeSeconds(
  userId: number,
  courseId: number,
  database: AppDb = db
): number {
  const furthestPerLesson = database
    .select({
      furthest: sql<number>`max(${videoWatchEvents.positionSeconds})`,
    })
    .from(videoWatchEvents)
    .innerJoin(lessons, eq(videoWatchEvents.lessonId, lessons.id))
    .innerJoin(modules, eq(lessons.moduleId, modules.id))
    .where(
      and(eq(videoWatchEvents.userId, userId), eq(modules.courseId, courseId))
    )
    .groupBy(videoWatchEvents.lessonId)
    .all();

  return furthestPerLesson.reduce((total, row) => total + row.furthest, 0);
}

export function getCompletedLessonStats(
  userId: number,
  courseId: number,
  database: AppDb = db
): { completed: number; total: number } {
  const totalRow = database
    .select({ total: count() })
    .from(lessons)
    .innerJoin(modules, eq(lessons.moduleId, modules.id))
    .where(eq(modules.courseId, courseId))
    .get();

  const total = totalRow?.total ?? 0;
  if (total === 0) {
    return { completed: 0, total: 0 };
  }

  const completedRow = database
    .select({ completed: countDistinct(lessonProgress.lessonId) })
    .from(lessonProgress)
    .innerJoin(lessons, eq(lessonProgress.lessonId, lessons.id))
    .innerJoin(modules, eq(lessons.moduleId, modules.id))
    .where(
      and(
        eq(lessonProgress.userId, userId),
        eq(modules.courseId, courseId),
        eq(lessonProgress.status, LessonProgressStatus.Completed)
      )
    )
    .get();

  return { completed: completedRow?.completed ?? 0, total };
}

export function calculateRefundableAmount(
  purchase: { type: PurchaseType; amountPaid: number; country: string | null },
  course: { price: number }
): number {
  if (purchase.type === PurchaseType.TeamLicence) {
    return purchase.amountPaid;
  }

  return getDiscountForCountry(purchase.country) > 0
    ? purchase.amountPaid
    : course.price;
}

export function countClaimedSeats(
  purchaseId: number,
  database: AppDb = db
): number {
  const row = database
    .select({ count: count() })
    .from(coupons)
    .where(
      and(
        eq(coupons.purchaseId, purchaseId),
        isNotNull(coupons.redeemedByUserId)
      )
    )
    .get();

  return row?.count ?? 0;
}

function findRefundRequestByStatus(
  purchaseId: number,
  status: RefundRequestStatus,
  database: AppDb
) {
  return database
    .select({ id: refundRequests.id })
    .from(refundRequests)
    .where(
      and(
        eq(refundRequests.purchaseId, purchaseId),
        eq(refundRequests.status, status)
      )
    )
    .get();
}

export function isTeamLicenceFrozen(
  purchaseId: number,
  database: AppDb = db
): boolean {
  return (
    findRefundRequestByStatus(purchaseId, RefundRequestStatus.Open, database) !==
    undefined
  );
}

export function getTeamLicenceState(
  purchaseId: number,
  database: AppDb = db
): TeamLicenceState {
  if (
    findRefundRequestByStatus(
      purchaseId,
      RefundRequestStatus.Approved,
      database
    ) !== undefined
  ) {
    return "refunded";
  }

  const endedCoupon = database
    .select({ id: coupons.id })
    .from(coupons)
    .where(and(eq(coupons.purchaseId, purchaseId), isNotNull(coupons.endedAt)))
    .get();

  if (endedCoupon !== undefined) {
    return "refunded";
  }

  if (isTeamLicenceFrozen(purchaseId, database)) {
    return "frozen";
  }

  return "active";
}

type PurchaseEligibility =
  | { eligible: true }
  | { eligible: false; status: 403 | 409; message: string };

function evaluatePurchaseEligibility(
  buyerId: number,
  purchase: typeof purchases.$inferSelect,
  now: Date,
  database: AppDb
): PurchaseEligibility {
  if (purchase.userId !== buyerId) {
    return {
      eligible: false,
      status: 403,
      message: "Only the buyer of this purchase can request a refund.",
    };
  }

  if (
    findRefundRequestByStatus(purchase.id, RefundRequestStatus.Open, database)
  ) {
    return {
      eligible: false,
      status: 409,
      message: "You already have an open refund request for this purchase.",
    };
  }

  if (
    findRefundRequestByStatus(
      purchase.id,
      RefundRequestStatus.Approved,
      database
    )
  ) {
    return {
      eligible: false,
      status: 409,
      message: "This purchase has already been refunded.",
    };
  }

  if (!isWithinRefundWindow(purchase.createdAt, now)) {
    return {
      eligible: false,
      status: 403,
      message: `The ${REFUND_WINDOW_DAYS}-day refund window has closed.`,
    };
  }

  if (purchase.type === PurchaseType.TeamLicence) {
    if (countClaimedSeats(purchase.id, database) > 0) {
      return {
        eligible: false,
        status: 403,
        message:
          "A team licence cannot be refunded once a seat has been claimed.",
      };
    }
    return { eligible: true };
  }

  if (!isActivelyEnrolled(buyerId, purchase.courseId, database)) {
    return {
      eligible: false,
      status: 403,
      message: "You do not have an active enrolment for this course.",
    };
  }

  if (
    getWatchTimeSeconds(buyerId, purchase.courseId, database) >=
    USAGE_LIMIT_SECONDS
  ) {
    return {
      eligible: false,
      status: 403,
      message:
        "You have watched too much of this course to request a refund.",
    };
  }

  return { eligible: true };
}

export function isPurchaseEligibleForRefundRequest(
  buyerId: number,
  purchaseId: number,
  now: Date = new Date(),
  database: AppDb = db
): boolean {
  const purchase = database
    .select()
    .from(purchases)
    .where(eq(purchases.id, purchaseId))
    .get();

  if (!purchase) {
    return false;
  }

  return evaluatePurchaseEligibility(buyerId, purchase, now, database).eligible;
}

export function getIndividualRefundOffer(
  buyerId: number,
  courseId: number,
  now: Date = new Date(),
  database: AppDb = db
): IndividualRefundOffer | null {
  const purchase = database
    .select()
    .from(purchases)
    .where(
      and(
        eq(purchases.userId, buyerId),
        eq(purchases.courseId, courseId),
        eq(purchases.type, PurchaseType.Individual)
      )
    )
    .orderBy(desc(purchases.createdAt), desc(purchases.id))
    .get();

  if (!purchase) {
    return null;
  }

  if (!evaluatePurchaseEligibility(buyerId, purchase, now, database).eligible) {
    return null;
  }

  const course = database
    .select({ price: courses.price })
    .from(courses)
    .where(eq(courses.id, courseId))
    .get();

  if (!course) {
    return null;
  }

  return {
    purchaseId: purchase.id,
    amount: calculateRefundableAmount(purchase, course),
    lastDayInWindow: lastDayOfWindow(purchase.createdAt),
  };
}

export function logEmail(email: {
  to: string;
  subject: string;
  body: string;
}): void {
  console.log(`[email] to=${email.to} subject=${email.subject}\n${email.body}`);
}

function buildRefundRequestConfirmationEmail(input: {
  buyerName: string;
  buyerEmail: string;
  courseTitle: string;
  amount: number;
}) {
  return {
    to: input.buyerEmail,
    subject: `Refund request received — ${input.courseTitle}`,
    body: [
      `Hi ${input.buyerName},`,
      "",
      `We have your refund request for "${input.courseTitle}".`,
      `If we approve it, we will refund ${formatPrice(input.amount)}, the amount you paid.`,
      "",
      "Our team reviews every refund request by hand. You do not need to do anything else — we will email you again when it is done.",
      "",
      "— The Cadence team",
    ].join("\n"),
  };
}

export function createRefundRequest(
  input: {
    buyerId: number;
    purchaseId: number;
    reason: string;
    now?: Date;
  },
  database: AppDb = db
): CreateRefundRequestResult {
  const now = input.now ?? new Date();

  const purchase = database
    .select()
    .from(purchases)
    .where(eq(purchases.id, input.purchaseId))
    .get();

  if (!purchase) {
    return { ok: false, status: 404, message: "Purchase not found." };
  }

  const eligibility = evaluatePurchaseEligibility(
    input.buyerId,
    purchase,
    now,
    database
  );
  if (!eligibility.eligible) {
    return {
      ok: false,
      status: eligibility.status,
      message: eligibility.message,
    };
  }

  const course = database
    .select()
    .from(courses)
    .where(eq(courses.id, purchase.courseId))
    .get();

  if (!course) {
    return { ok: false, status: 404, message: "Course not found." };
  }

  const buyer = database
    .select()
    .from(users)
    .where(eq(users.id, input.buyerId))
    .get();

  if (!buyer) {
    return { ok: false, status: 404, message: "User not found." };
  }

  const refundRequest = database
    .insert(refundRequests)
    .values({
      purchaseId: purchase.id,
      status: RefundRequestStatus.Open,
      reason: input.reason,
      requestedAt: now.toISOString(),
    })
    .returning()
    .get();

  const refundableAmount = calculateRefundableAmount(purchase, course);

  logEmail(
    buildRefundRequestConfirmationEmail({
      buyerName: buyer.name,
      buyerEmail: buyer.email,
      courseTitle: course.title,
      amount: refundableAmount,
    })
  );

  return { ok: true, refundRequest, refundableAmount };
}

export function evaluateEligibility(
  refundRequestId: number,
  now: Date = new Date(),
  database: AppDb = db
): RefundEligibilityChecklist | null {
  const refundRequest = database
    .select()
    .from(refundRequests)
    .where(eq(refundRequests.id, refundRequestId))
    .get();

  if (!refundRequest) {
    return null;
  }

  const purchase = database
    .select()
    .from(purchases)
    .where(eq(purchases.id, refundRequest.purchaseId))
    .get();

  if (!purchase) {
    return null;
  }

  const withinRefundWindow = isWithinRefundWindow(
    purchase.createdAt,
    new Date(refundRequest.requestedAt)
  );
  const elapsedDays = daysSincePurchase(purchase.createdAt, now);

  if (purchase.type === PurchaseType.TeamLicence) {
    const claimedSeatsCount = countClaimedSeats(purchase.id, database);
    return {
      purchaseType: purchase.type,
      daysSincePurchase: elapsedDays,
      withinRefundWindow,
      underUsageLimit: null,
      watchTimeSeconds: null,
      noClaimedSeats: claimedSeatsCount === 0,
      claimedSeatsCount,
    };
  }

  const watchTimeSeconds = getWatchTimeSeconds(
    purchase.userId,
    purchase.courseId,
    database
  );
  return {
    purchaseType: purchase.type,
    daysSincePurchase: elapsedDays,
    withinRefundWindow,
    underUsageLimit: watchTimeSeconds < USAGE_LIMIT_SECONDS,
    watchTimeSeconds,
    noClaimedSeats: null,
    claimedSeatsCount: null,
  };
}

function isPlatformAdmin(userId: number, database: AppDb): boolean {
  const actor = database
    .select({ role: users.role })
    .from(users)
    .where(eq(users.id, userId))
    .get();
  return actor?.role === UserRole.Admin;
}

function resolveNotOpenRefundRequest(
  refundRequestId: number,
  database: AppDb
): { ok: false; status: 404 | 409; message: string } {
  const existing = database
    .select({
      id: refundRequests.id,
      resolvedByUserId: refundRequests.resolvedByUserId,
    })
    .from(refundRequests)
    .where(eq(refundRequests.id, refundRequestId))
    .get();

  if (!existing) {
    return { ok: false, status: 404, message: "Refund request not found." };
  }

  let resolverName = "another Platform Admin";
  if (existing.resolvedByUserId !== null) {
    const resolver = database
      .select({ name: users.name })
      .from(users)
      .where(eq(users.id, existing.resolvedByUserId))
      .get();
    if (resolver) {
      resolverName = resolver.name;
    }
  }

  return {
    ok: false,
    status: 409,
    message: `This request was already decided by ${resolverName}.`,
  };
}

function buildRefundApprovedEmail(input: {
  buyerName: string;
  buyerEmail: string;
  courseTitle: string;
  purchaseType: PurchaseType;
  amount: number;
}) {
  const endedSentence =
    input.purchaseType === PurchaseType.TeamLicence
      ? `Your team licence for "${input.courseTitle}" has ended and its seats can no longer be claimed.`
      : `Your enrolment in "${input.courseTitle}" has ended.`;

  return {
    to: input.buyerEmail,
    subject: `Refund request approved — ${input.courseTitle}`,
    body: [
      `Hi ${input.buyerName},`,
      "",
      `Your refund request for "${input.courseTitle}" has been approved.`,
      endedSentence,
      `A refund of ${formatPrice(input.amount)} is now being processed.`,
      "",
      "— The Cadence team",
    ].join("\n"),
  };
}

function buildRefundDeclinedEmail(input: {
  buyerName: string;
  buyerEmail: string;
  courseTitle: string;
  purchaseType: PurchaseType;
  declineNote: string | null;
}) {
  const activeSentence =
    input.purchaseType === PurchaseType.TeamLicence
      ? `Your team licence for "${input.courseTitle}" is active again and its seats can be claimed as before.`
      : `Your enrolment in "${input.courseTitle}" remains active.`;

  const lines = [
    `Hi ${input.buyerName},`,
    "",
    `Your refund request for "${input.courseTitle}" was declined.`,
    activeSentence,
  ];

  if (input.declineNote) {
    lines.push("", "Note from our team:", input.declineNote);
  }

  lines.push("", "— The Cadence team");

  return {
    to: input.buyerEmail,
    subject: `Refund request declined — ${input.courseTitle}`,
    body: lines.join("\n"),
  };
}

function loadRefundRequestContext(purchaseId: number, database: AppDb) {
  const purchase = database
    .select()
    .from(purchases)
    .where(eq(purchases.id, purchaseId))
    .get();

  if (!purchase) {
    throw new Error("Referenced purchase not found.");
  }

  const course = database
    .select()
    .from(courses)
    .where(eq(courses.id, purchase.courseId))
    .get();

  if (!course) {
    throw new Error("Referenced course not found.");
  }

  const buyer = database
    .select()
    .from(users)
    .where(eq(users.id, purchase.userId))
    .get();

  if (!buyer) {
    throw new Error("Referenced buyer not found.");
  }

  return { purchase, course, buyer };
}

export function approveRefundRequest(
  input: {
    refundRequestId: number;
    platformAdminId: number;
    now?: Date;
  },
  database: AppDb = db
): ApproveRefundRequestResult {
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();

  const txResult = database.transaction((tx) => {
    if (!isPlatformAdmin(input.platformAdminId, tx)) {
      return {
        ok: false as const,
        status: 403 as const,
        message: "Only Platform Admins can decide refund requests.",
      };
    }

    const updated = tx
      .update(refundRequests)
      .set({
        status: RefundRequestStatus.Approved,
        resolvedAt: nowIso,
        resolvedByUserId: input.platformAdminId,
      })
      .where(
        and(
          eq(refundRequests.id, input.refundRequestId),
          eq(refundRequests.status, RefundRequestStatus.Open)
        )
      )
      .returning()
      .all()[0];

    if (!updated) {
      return resolveNotOpenRefundRequest(input.refundRequestId, tx);
    }

    const { purchase, course, buyer } = loadRefundRequestContext(
      updated.purchaseId,
      tx
    );

    if (purchase.type === PurchaseType.TeamLicence) {
      tx.update(coupons)
        .set({ endedAt: nowIso })
        .where(
          and(eq(coupons.purchaseId, purchase.id), isNull(coupons.endedAt))
        )
        .run();
    } else {
      endEnrolment(purchase.userId, purchase.courseId, now, tx);
    }

    const amount = calculateRefundableAmount(purchase, course);

    const refund = tx
      .insert(refunds)
      .values({
        refundRequestId: updated.id,
        amount,
        status: RefundStatus.Processing,
        createdAt: nowIso,
        updatedAt: nowIso,
      })
      .returning()
      .get();

    return {
      ok: true as const,
      refundRequest: updated,
      refund,
      email: buildRefundApprovedEmail({
        buyerName: buyer.name,
        buyerEmail: buyer.email,
        courseTitle: course.title,
        purchaseType: purchase.type,
        amount,
      }),
    };
  });

  if (!txResult.ok) {
    return txResult;
  }

  logEmail(txResult.email);

  return {
    ok: true,
    refundRequest: txResult.refundRequest,
    refund: txResult.refund,
  };
}

export function declineRefundRequest(
  input: {
    refundRequestId: number;
    platformAdminId: number;
    declineNote?: string;
    now?: Date;
  },
  database: AppDb = db
): DeclineRefundRequestResult {
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const trimmedNote = input.declineNote?.trim() || null;

  const txResult = database.transaction((tx) => {
    if (!isPlatformAdmin(input.platformAdminId, tx)) {
      return {
        ok: false as const,
        status: 403 as const,
        message: "Only Platform Admins can decide refund requests.",
      };
    }

    const updated = tx
      .update(refundRequests)
      .set({
        status: RefundRequestStatus.Declined,
        resolvedAt: nowIso,
        resolvedByUserId: input.platformAdminId,
        declineNote: trimmedNote,
      })
      .where(
        and(
          eq(refundRequests.id, input.refundRequestId),
          eq(refundRequests.status, RefundRequestStatus.Open)
        )
      )
      .returning()
      .all()[0];

    if (!updated) {
      return resolveNotOpenRefundRequest(input.refundRequestId, tx);
    }

    const { purchase, course, buyer } = loadRefundRequestContext(
      updated.purchaseId,
      tx
    );

    return {
      ok: true as const,
      refundRequest: updated,
      email: buildRefundDeclinedEmail({
        buyerName: buyer.name,
        buyerEmail: buyer.email,
        courseTitle: course.title,
        purchaseType: purchase.type,
        declineNote: trimmedNote,
      }),
    };
  });

  if (!txResult.ok) {
    return txResult;
  }

  logEmail(txResult.email);

  return {
    ok: true,
    refundRequest: txResult.refundRequest,
  };
}

function transitionRefundStatus(
  refundId: number,
  nextStatus: RefundStatus.Issued | RefundStatus.Failed,
  now: Date,
  database: AppDb
): TransitionRefundResult {
  const nowIso = now.toISOString();

  const updated = database
    .update(refunds)
    .set({ status: nextStatus, updatedAt: nowIso })
    .where(
      and(eq(refunds.id, refundId), eq(refunds.status, RefundStatus.Processing))
    )
    .returning()
    .all()[0];

  if (updated) {
    return { ok: true, refund: updated };
  }

  const existing = database
    .select({ status: refunds.status })
    .from(refunds)
    .where(eq(refunds.id, refundId))
    .get();

  if (!existing) {
    return { ok: false, status: 404, message: "Refund not found." };
  }

  return {
    ok: false,
    status: 409,
    message: `Refund is already ${existing.status} and cannot be marked ${nextStatus}.`,
  };
}

export function markRefundIssued(
  refundId: number,
  now: Date = new Date(),
  database: AppDb = db
): TransitionRefundResult {
  return transitionRefundStatus(refundId, RefundStatus.Issued, now, database);
}

export function markRefundFailed(
  refundId: number,
  now: Date = new Date(),
  database: AppDb = db
): TransitionRefundResult {
  return transitionRefundStatus(refundId, RefundStatus.Failed, now, database);
}
