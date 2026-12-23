import { and, count, countDistinct, desc, eq, isNotNull, sql } from "drizzle-orm";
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
  users,
  videoWatchEvents,
} from "~/db/schema";
import { type AppDb, isActivelyEnrolled } from "~/lib/enrolments.server";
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
