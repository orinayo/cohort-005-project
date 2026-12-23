import { describe, it, expect, vi, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import {
  coupons,
  courses,
  CourseStatus,
  enrollments,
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
  teams,
  UserRole,
  users,
  videoWatchEvents,
} from "~/db/schema";
import { createTestDb, seedBaseData } from "~/test/setup";
import {
  endEnrolment,
  grantEnrolment,
  isActivelyEnrolled,
} from "./enrolments.server";
import {
  REFUND_WINDOW_DAYS,
  USAGE_LIMIT_SECONDS,
  calendarDay,
  lastDayOfWindow,
  isWithinRefundWindow,
  daysSincePurchase,
  getWatchTimeSeconds,
  getCompletedLessonStats,
  calculateRefundableAmount,
  countClaimedSeats,
  isTeamLicenceFrozen,
  getTeamLicenceState,
  isPurchaseEligibleForRefundRequest,
  getIndividualRefundOffer,
  logEmail,
  createRefundRequest,
  evaluateEligibility,
  approveRefundRequest,
  declineRefundRequest,
  markRefundIssued,
  markRefundFailed,
} from "./refunds.server";

afterEach(() => {
  vi.restoreAllMocks();
});

function createCourseWithPrice(
  testDb: ReturnType<typeof createTestDb>,
  courseId: number,
  price: number
) {
  testDb.update(courses).set({ price }).where(eq(courses.id, courseId)).run();
  const updated = testDb
    .select()
    .from(courses)
    .where(eq(courses.id, courseId))
    .get();
  if (!updated) throw new Error("Course not found in test helper");
  return updated;
}

function createTeamWithCoupons(
  testDb: ReturnType<typeof createTestDb>,
  input: {
    courseId: number;
    purchaseId: number;
    seatCount: number;
    redeemedByUserIds?: (number | null)[];
    endedAt?: string | null;
  }
) {
  const team = testDb.insert(teams).values({}).returning().get();
  const createdCoupons = [];
  for (let i = 0; i < input.seatCount; i += 1) {
    const redeemedBy = input.redeemedByUserIds?.[i] ?? null;
    const coupon = testDb
      .insert(coupons)
      .values({
        teamId: team.id,
        courseId: input.courseId,
        code: `SEAT-${input.purchaseId}-${i + 1}`,
        purchaseId: input.purchaseId,
        redeemedByUserId: redeemedBy,
        redeemedAt: redeemedBy ? "2026-12-02T10:00:00.000Z" : null,
        endedAt: input.endedAt ?? null,
      })
      .returning()
      .get();
    createdCoupons.push(coupon);
  }
  return { team, createdCoupons };
}

describe("refunds.server — date window helpers", () => {
  it("exports expected window and usage limit constants", () => {
    expect(REFUND_WINDOW_DAYS).toBe(14);
    expect(USAGE_LIMIT_SECONDS).toBe(7200);
  });

  it("formats UTC calendarDay and calculates lastDayOfWindow across month/year boundaries", () => {
    expect(calendarDay(new Date("2026-12-01T23:59:59.000Z"))).toBe(
      "2026-12-01"
    );
    expect(lastDayOfWindow("2026-12-01T23:00:00.000Z")).toBe("2026-12-15");
    expect(lastDayOfWindow("2026-12-25T10:00:00.000Z")).toBe("2027-01-08");
  });

  it("treats the 14-day window as whole UTC calendar days, inclusive on day 14 and excluded on day 15", () => {
    const purchasedAt = "2026-12-01T23:00:00.000Z";

    // Before purchase day
    expect(
      isWithinRefundWindow(purchasedAt, new Date("2026-11-30T23:59:59.000Z"))
    ).toBe(false);

    // Same day
    expect(
      isWithinRefundWindow(purchasedAt, new Date("2026-12-01T23:30:00.000Z"))
    ).toBe(true);

    // 14th day late evening — still inclusive
    expect(
      isWithinRefundWindow(purchasedAt, new Date("2026-12-15T23:59:59.000Z"))
    ).toBe(true);

    // 15th day start — excluded
    expect(
      isWithinRefundWindow(purchasedAt, new Date("2026-12-16T00:00:00.000Z"))
    ).toBe(false);
  });

  it("computes whole UTC calendar days elapsed with daysSincePurchase", () => {
    const purchasedAt = "2026-12-01T23:00:00.000Z";

    expect(
      daysSincePurchase(purchasedAt, new Date("2026-11-30T12:00:00.000Z"))
    ).toBe(0);
    expect(
      daysSincePurchase(purchasedAt, new Date("2026-12-01T23:59:59.000Z"))
    ).toBe(0);
    expect(
      daysSincePurchase(purchasedAt, new Date("2026-12-02T00:01:00.000Z"))
    ).toBe(1);
    expect(
      daysSincePurchase(purchasedAt, new Date("2026-12-15T23:59:59.000Z"))
    ).toBe(14);
    expect(
      daysSincePurchase(purchasedAt, new Date("2026-12-16T00:00:00.000Z"))
    ).toBe(15);
  });
});

describe("refunds.server — watch time and lesson progress stats", () => {
  it("returns 0 watch time and { completed: 0, total: 0 } when a course has no lessons", () => {
    const testDb = createTestDb();
    const { user, course } = seedBaseData(testDb);

    expect(getWatchTimeSeconds(user.id, course.id, testDb)).toBe(0);
    expect(getCompletedLessonStats(user.id, course.id, testDb)).toEqual({
      completed: 0,
      total: 0,
    });
  });

  it("sums MAX(positionSeconds) per lesson across lessons and ignores other users or courses", () => {
    const testDb = createTestDb();
    const { user, instructor, category, course } = seedBaseData(testDb);

    const otherUser = testDb
      .insert(users)
      .values({
        name: "Other Learner",
        email: "other@example.com",
        role: UserRole.Student,
      })
      .returning()
      .get();

    const otherCourse = testDb
      .insert(courses)
      .values({
        title: "Other Course",
        slug: "other-course",
        description: "Other",
        salesCopy: "## Other",
        instructorId: instructor.id,
        categoryId: category.id,
        status: CourseStatus.Published,
      })
      .returning()
      .get();

    const mod1 = testDb
      .insert(modules)
      .values({ courseId: course.id, title: "Mod 1", position: 1 })
      .returning()
      .get();
    const mod2 = testDb
      .insert(modules)
      .values({ courseId: course.id, title: "Mod 2", position: 2 })
      .returning()
      .get();
    const otherMod = testDb
      .insert(modules)
      .values({ courseId: otherCourse.id, title: "Other Mod", position: 1 })
      .returning()
      .get();

    const l1 = testDb
      .insert(lessons)
      .values({ moduleId: mod1.id, title: "L1", position: 1 })
      .returning()
      .get();
    const l2 = testDb
      .insert(lessons)
      .values({ moduleId: mod2.id, title: "L2", position: 1 })
      .returning()
      .get();
    const l3 = testDb
      .insert(lessons)
      .values({ moduleId: mod2.id, title: "L3", position: 2 })
      .returning()
      .get();
    const otherLesson = testDb
      .insert(lessons)
      .values({ moduleId: otherMod.id, title: "Other L", position: 1 })
      .returning()
      .get();

    // No watch events yet
    expect(getWatchTimeSeconds(user.id, course.id, testDb)).toBe(0);

    // Multiple events on l1 (max = 900), multiple on l2 (max = 450), none on l3
    testDb
      .insert(videoWatchEvents)
      .values([
        { userId: user.id, lessonId: l1.id, eventType: "play", positionSeconds: 120 },
        { userId: user.id, lessonId: l1.id, eventType: "pause", positionSeconds: 900 },
        { userId: user.id, lessonId: l1.id, eventType: "seek", positionSeconds: 300 },
        { userId: user.id, lessonId: l2.id, eventType: "pause", positionSeconds: 450 },
        { userId: user.id, lessonId: l2.id, eventType: "pause", positionSeconds: 200 },
        // Other user on same course — should not count
        { userId: otherUser.id, lessonId: l1.id, eventType: "pause", positionSeconds: 5000 },
        // Same user on another course — should not count
        { userId: user.id, lessonId: otherLesson.id, eventType: "pause", positionSeconds: 6000 },
      ])
      .run();

    expect(getWatchTimeSeconds(user.id, course.id, testDb)).toBe(1350);
    expect(l3.id).toBeGreaterThan(0);
  });

  it("counts completed lessons and total lessons scoped to user and course", () => {
    const testDb = createTestDb();
    const { user, instructor, category, course } = seedBaseData(testDb);

    const otherUser = testDb
      .insert(users)
      .values({
        name: "Peer",
        email: "peer@example.com",
        role: UserRole.Student,
      })
      .returning()
      .get();

    const otherCourse = testDb
      .insert(courses)
      .values({
        title: "Another Course",
        slug: "another-course",
        description: "Desc",
        salesCopy: "## Another",
        instructorId: instructor.id,
        categoryId: category.id,
        status: CourseStatus.Published,
      })
      .returning()
      .get();

    const mod = testDb
      .insert(modules)
      .values({ courseId: course.id, title: "Mod 1", position: 1 })
      .returning()
      .get();
    const otherMod = testDb
      .insert(modules)
      .values({ courseId: otherCourse.id, title: "Other Mod", position: 1 })
      .returning()
      .get();

    const l1 = testDb
      .insert(lessons)
      .values({ moduleId: mod.id, title: "L1", position: 1 })
      .returning()
      .get();
    const l2 = testDb
      .insert(lessons)
      .values({ moduleId: mod.id, title: "L2", position: 2 })
      .returning()
      .get();
    const l3 = testDb
      .insert(lessons)
      .values({ moduleId: mod.id, title: "L3", position: 3 })
      .returning()
      .get();
    const otherLesson = testDb
      .insert(lessons)
      .values({ moduleId: otherMod.id, title: "OL", position: 1 })
      .returning()
      .get();

    testDb
      .insert(lessonProgress)
      .values([
        { userId: user.id, lessonId: l1.id, status: LessonProgressStatus.Completed, completedAt: "2026-12-02T00:00:00.000Z" },
        { userId: user.id, lessonId: l2.id, status: LessonProgressStatus.InProgress },
        { userId: user.id, lessonId: l3.id, status: LessonProgressStatus.NotStarted },
        // Other user completed l2 — should not count
        { userId: otherUser.id, lessonId: l2.id, status: LessonProgressStatus.Completed, completedAt: "2026-12-02T00:00:00.000Z" },
        // Same user completed lesson in another course — should not count
        { userId: user.id, lessonId: otherLesson.id, status: LessonProgressStatus.Completed, completedAt: "2026-12-02T00:00:00.000Z" },
      ])
      .run();

    expect(getCompletedLessonStats(user.id, course.id, testDb)).toEqual({
      completed: 1,
      total: 3,
    });
  });
});

describe("refunds.server — calculateRefundableAmount", () => {
  it("returns course.price for full-price Individual purchases and amountPaid for PPP-discounted Individual purchases", () => {
    expect(
      calculateRefundableAmount(
        { type: PurchaseType.Individual, amountPaid: 9900, country: "US" },
        { price: 12900 }
      )
    ).toBe(12900);

    expect(
      calculateRefundableAmount(
        { type: PurchaseType.Individual, amountPaid: 9900, country: null },
        { price: 12900 }
      )
    ).toBe(12900);

    // India is Tier 3 (50% off)
    expect(
      calculateRefundableAmount(
        { type: PurchaseType.Individual, amountPaid: 6450, country: "IN" },
        { price: 12900 }
      )
    ).toBe(6450);

    // Brazil is Tier 2 (30% off)
    expect(
      calculateRefundableAmount(
        { type: PurchaseType.Individual, amountPaid: 9030, country: "BR" },
        { price: 12900 }
      )
    ).toBe(9030);
  });

  it("returns full amountPaid for TeamLicence purchases regardless of country or single-seat course price", () => {
    expect(
      calculateRefundableAmount(
        { type: PurchaseType.TeamLicence, amountPaid: 49500, country: "US" },
        { price: 9900 }
      )
    ).toBe(49500);

    expect(
      calculateRefundableAmount(
        { type: PurchaseType.TeamLicence, amountPaid: 24750, country: "IN" },
        { price: 9900 }
      )
    ).toBe(24750);
  });
});

describe("refunds.server — Individual Purchase eligibility & submission", () => {
  it("returns an offer, creates an Open refund request, and logs the confirmation email", () => {
    const testDb = createTestDb();
    const { user, course } = seedBaseData(testDb);
    createCourseWithPrice(testDb, course.id, 9900);
    grantEnrolment(user.id, course.id, testDb);

    const purchase = testDb
      .insert(purchases)
      .values({
        userId: user.id,
        courseId: course.id,
        amountPaid: 4950,
        type: PurchaseType.Individual,
        country: "IN",
        createdAt: "2026-12-01T23:00:00.000Z",
      })
      .returning()
      .get();

    const now = new Date("2026-12-15T23:00:00.000Z");

    expect(
      isPurchaseEligibleForRefundRequest(user.id, purchase.id, now, testDb)
    ).toBe(true);

    expect(getIndividualRefundOffer(user.id, course.id, now, testDb)).toEqual({
      purchaseId: purchase.id,
      amount: 4950,
      lastDayInWindow: "2026-12-15",
    });

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const result = createRefundRequest(
      {
        buyerId: user.id,
        purchaseId: purchase.id,
        reason: "Course is not the right fit for my current goals.",
        now,
      },
      testDb
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.refundableAmount).toBe(4950);
      expect(result.refundRequest.purchaseId).toBe(purchase.id);
      expect(result.refundRequest.status).toBe(RefundRequestStatus.Open);
      expect(result.refundRequest.reason).toBe(
        "Course is not the right fit for my current goals."
      );
      expect(result.refundRequest.requestedAt).toBe(now.toISOString());
    }

    expect(logSpy).toHaveBeenCalledTimes(1);
    const loggedMessage = String(logSpy.mock.calls[0]?.[0] ?? "");
    expect(loggedMessage).toContain(`[email] to=${user.email}`);
    expect(loggedMessage).toContain(`subject=Refund request received — ${course.title}`);
    expect(loggedMessage).toContain("$49.50");
  });

  it("blocks duplicate Open (409) and Approved (409) requests, but allows a new request after a Declined request", () => {
    const testDb = createTestDb();
    const { user, course } = seedBaseData(testDb);
    createCourseWithPrice(testDb, course.id, 9900);
    grantEnrolment(user.id, course.id, testDb);

    const purchase = testDb
      .insert(purchases)
      .values({
        userId: user.id,
        courseId: course.id,
        amountPaid: 9900,
        type: PurchaseType.Individual,
        country: "US",
        createdAt: "2026-12-01T10:00:00.000Z",
      })
      .returning()
      .get();

    const now = new Date("2026-12-05T10:00:00.000Z");

    // Seed an earlier Declined request — should NOT block eligibility
    testDb
      .insert(refundRequests)
      .values({
        purchaseId: purchase.id,
        status: RefundRequestStatus.Declined,
        reason: "First attempt",
        declineNote: "Please share more details",
        requestedAt: "2026-12-02T10:00:00.000Z",
      })
      .run();

    expect(
      isPurchaseEligibleForRefundRequest(user.id, purchase.id, now, testDb)
    ).toBe(true);
    expect(getIndividualRefundOffer(user.id, course.id, now, testDb)).toEqual({
      purchaseId: purchase.id,
      amount: 9900,
      lastDayInWindow: "2026-12-15",
    });

    vi.spyOn(console, "log").mockImplementation(() => {});

    // Creating a new request succeeds
    const created = createRefundRequest(
      {
        buyerId: user.id,
        purchaseId: purchase.id,
        reason: "Second attempt with full details.",
        now,
      },
      testDb
    );
    expect(created.ok).toBe(true);

    // Duplicate while Open is blocked with 409
    expect(
      isPurchaseEligibleForRefundRequest(user.id, purchase.id, now, testDb)
    ).toBe(false);
    expect(getIndividualRefundOffer(user.id, course.id, now, testDb)).toBeNull();

    const duplicateOpen = createRefundRequest(
      {
        buyerId: user.id,
        purchaseId: purchase.id,
        reason: "Trying again while open",
        now,
      },
      testDb
    );
    expect(duplicateOpen).toEqual({
      ok: false,
      status: 409,
      message: "You already have an open refund request for this purchase.",
    });

    // Mark the Open request Approved — blocked with 409
    if (created.ok) {
      testDb
        .update(refundRequests)
        .set({ status: RefundRequestStatus.Approved })
        .where(eq(refundRequests.id, created.refundRequest.id))
        .run();
    }

    expect(
      isPurchaseEligibleForRefundRequest(user.id, purchase.id, now, testDb)
    ).toBe(false);

    const afterApproved = createRefundRequest(
      {
        buyerId: user.id,
        purchaseId: purchase.id,
        reason: "Trying after approval",
        now,
      },
      testDb
    );
    expect(afterApproved).toEqual({
      ok: false,
      status: 409,
      message: "This purchase has already been refunded.",
    });
  });

  it("blocks Individual refund requests outside the 14-day window and does not log an email", () => {
    const testDb = createTestDb();
    const { user, course } = seedBaseData(testDb);
    createCourseWithPrice(testDb, course.id, 9900);
    grantEnrolment(user.id, course.id, testDb);

    const purchase = testDb
      .insert(purchases)
      .values({
        userId: user.id,
        courseId: course.id,
        amountPaid: 9900,
        type: PurchaseType.Individual,
        country: "US",
        createdAt: "2026-12-01T10:00:00.000Z",
      })
      .returning()
      .get();

    const outsideWindow = new Date("2026-12-16T00:00:00.000Z");
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    expect(
      isPurchaseEligibleForRefundRequest(
        user.id,
        purchase.id,
        outsideWindow,
        testDb
      )
    ).toBe(false);
    expect(
      getIndividualRefundOffer(user.id, course.id, outsideWindow, testDb)
    ).toBeNull();
    expect(
      createRefundRequest(
        {
          buyerId: user.id,
          purchaseId: purchase.id,
          reason: "Too late",
          now: outsideWindow,
        },
        testDb
      )
    ).toEqual({
      ok: false,
      status: 403,
      message: "The 14-day refund window has closed.",
    });
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("blocks Individual refund requests when watch time reaches 2 hours and does not log an email", () => {
    const testDb = createTestDb();
    const { user, course } = seedBaseData(testDb);
    createCourseWithPrice(testDb, course.id, 9900);
    grantEnrolment(user.id, course.id, testDb);

    const mod = testDb
      .insert(modules)
      .values({ courseId: course.id, title: "Mod 1", position: 1 })
      .returning()
      .get();
    const l1 = testDb
      .insert(lessons)
      .values({ moduleId: mod.id, title: "L1", position: 1 })
      .returning()
      .get();
    const l2 = testDb
      .insert(lessons)
      .values({ moduleId: mod.id, title: "L2", position: 2 })
      .returning()
      .get();

    const purchase = testDb
      .insert(purchases)
      .values({
        userId: user.id,
        courseId: course.id,
        amountPaid: 9900,
        type: PurchaseType.Individual,
        country: "US",
        createdAt: "2026-12-01T10:00:00.000Z",
      })
      .returning()
      .get();

    const insideWindow = new Date("2026-12-10T10:00:00.000Z");

    // Watch time at 7199s (< 2 hours) -> still eligible
    testDb
      .insert(videoWatchEvents)
      .values([
        { userId: user.id, lessonId: l1.id, eventType: "pause", positionSeconds: 3600 },
        { userId: user.id, lessonId: l2.id, eventType: "pause", positionSeconds: 3599 },
      ])
      .run();
    expect(
      isPurchaseEligibleForRefundRequest(
        user.id,
        purchase.id,
        insideWindow,
        testDb
      )
    ).toBe(true);

    // Watch time reaches 7200s (2 hours) -> 403
    testDb
      .insert(videoWatchEvents)
      .values({
        userId: user.id,
        lessonId: l2.id,
        eventType: "pause",
        positionSeconds: 3600,
      })
      .run();

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    expect(
      isPurchaseEligibleForRefundRequest(
        user.id,
        purchase.id,
        insideWindow,
        testDb
      )
    ).toBe(false);
    expect(
      getIndividualRefundOffer(user.id, course.id, insideWindow, testDb)
    ).toBeNull();
    expect(
      createRefundRequest(
        {
          buyerId: user.id,
          purchaseId: purchase.id,
          reason: "Watched too much",
          now: insideWindow,
        },
        testDb
      )
    ).toEqual({
      ok: false,
      status: 403,
      message: "You have watched too much of this course to request a refund.",
    });
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("blocks Individual refund requests when enrolment is missing or ended (even with watch time under 2 hours)", () => {
    const testDb = createTestDb();
    const { user, course } = seedBaseData(testDb);
    createCourseWithPrice(testDb, course.id, 9900);

    const purchase = testDb
      .insert(purchases)
      .values({
        userId: user.id,
        courseId: course.id,
        amountPaid: 9900,
        type: PurchaseType.Individual,
        country: "US",
        createdAt: "2026-12-01T10:00:00.000Z",
      })
      .returning()
      .get();

    const insideWindow = new Date("2026-12-10T10:00:00.000Z");
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    // Missing enrolment (0 watch time)
    expect(
      isPurchaseEligibleForRefundRequest(
        user.id,
        purchase.id,
        insideWindow,
        testDb
      )
    ).toBe(false);
    expect(
      getIndividualRefundOffer(user.id, course.id, insideWindow, testDb)
    ).toBeNull();
    expect(
      createRefundRequest(
        {
          buyerId: user.id,
          purchaseId: purchase.id,
          reason: "No enrolment",
          now: insideWindow,
        },
        testDb
      )
    ).toEqual({
      ok: false,
      status: 403,
      message: "You do not have an active enrolment for this course.",
    });

    // Ended enrolment (still 0 watch time)
    grantEnrolment(user.id, course.id, testDb);
    endEnrolment(user.id, course.id, insideWindow, testDb);

    expect(
      isPurchaseEligibleForRefundRequest(
        user.id,
        purchase.id,
        insideWindow,
        testDb
      )
    ).toBe(false);
    expect(
      getIndividualRefundOffer(user.id, course.id, insideWindow, testDb)
    ).toBeNull();
    expect(
      createRefundRequest(
        {
          buyerId: user.id,
          purchaseId: purchase.id,
          reason: "Ended enrolment",
          now: insideWindow,
        },
        testDb
      )
    ).toEqual({
      ok: false,
      status: 403,
      message: "You do not have an active enrolment for this course.",
    });
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("returns 404 for unknown purchase and prevents a seat claimer from getting an offer or submitting for another buyer's purchase", () => {
    const testDb = createTestDb();
    const { user: buyer, course } = seedBaseData(testDb);
    createCourseWithPrice(testDb, course.id, 9900);

    const seatClaimer = testDb
      .insert(users)
      .values({
        name: "Seat Claimer",
        email: "claimer@example.com",
        role: UserRole.Student,
      })
      .returning()
      .get();

    const teamPurchase = testDb
      .insert(purchases)
      .values({
        userId: buyer.id,
        courseId: course.id,
        amountPaid: 29700,
        type: PurchaseType.TeamLicence,
        country: "US",
        createdAt: "2026-12-01T10:00:00.000Z",
      })
      .returning()
      .get();

    createTeamWithCoupons(testDb, {
      courseId: course.id,
      purchaseId: teamPurchase.id,
      seatCount: 3,
      redeemedByUserIds: [seatClaimer.id, null, null],
    });
    grantEnrolment(seatClaimer.id, course.id, testDb);

    const now = new Date("2026-12-03T10:00:00.000Z");

    expect(
      getIndividualRefundOffer(seatClaimer.id, course.id, now, testDb)
    ).toBeNull();
    expect(
      isPurchaseEligibleForRefundRequest(
        seatClaimer.id,
        teamPurchase.id,
        now,
        testDb
      )
    ).toBe(false);

    expect(
      createRefundRequest(
        {
          buyerId: seatClaimer.id,
          purchaseId: teamPurchase.id,
          reason: "I claimed a seat and want a refund",
          now,
        },
        testDb
      )
    ).toEqual({
      ok: false,
      status: 403,
      message: "Only the buyer of this purchase can request a refund.",
    });

    expect(
      createRefundRequest(
        {
          buyerId: buyer.id,
          purchaseId: 999999,
          reason: "Missing purchase",
          now,
        },
        testDb
      )
    ).toEqual({
      ok: false,
      status: 404,
      message: "Purchase not found.",
    });
  });

  it("uses the latest Individual purchase in getIndividualRefundOffer", () => {
    const testDb = createTestDb();
    const { user, course } = seedBaseData(testDb);
    createCourseWithPrice(testDb, course.id, 9900);
    grantEnrolment(user.id, course.id, testDb);

    // Older purchase outside window
    testDb
      .insert(purchases)
      .values({
        userId: user.id,
        courseId: course.id,
        amountPaid: 9900,
        type: PurchaseType.Individual,
        country: "US",
        createdAt: "2026-10-01T10:00:00.000Z",
      })
      .run();

    // Newer re-purchase inside window
    const latestPurchase = testDb
      .insert(purchases)
      .values({
        userId: user.id,
        courseId: course.id,
        amountPaid: 9900,
        type: PurchaseType.Individual,
        country: "US",
        createdAt: "2026-12-05T10:00:00.000Z",
      })
      .returning()
      .get();

    const now = new Date("2026-12-10T10:00:00.000Z");

    expect(getIndividualRefundOffer(user.id, course.id, now, testDb)).toEqual({
      purchaseId: latestPurchase.id,
      amount: 9900,
      lastDayInWindow: "2026-12-19",
    });
  });
});

describe("refunds.server — Team Licence eligibility, freeze state & submission", () => {
  it("allows Team Licence buyer with 0 claimed seats to submit, refunds full amountPaid, freezes the licence, ignores watch time, and is ignored by getIndividualRefundOffer", () => {
    const testDb = createTestDb();
    const { user: buyer, course } = seedBaseData(testDb);
    createCourseWithPrice(testDb, course.id, 9900);

    const mod = testDb
      .insert(modules)
      .values({ courseId: course.id, title: "Mod 1", position: 1 })
      .returning()
      .get();
    const lesson = testDb
      .insert(lessons)
      .values({ moduleId: mod.id, title: "L1", position: 1 })
      .returning()
      .get();

    // Buyer has watched > 2 hours and is NOT enrolled — Team Licence refund ignores both
    testDb
      .insert(videoWatchEvents)
      .values({
        userId: buyer.id,
        lessonId: lesson.id,
        eventType: "pause",
        positionSeconds: USAGE_LIMIT_SECONDS + 500,
      })
      .run();

    const teamPurchase = testDb
      .insert(purchases)
      .values({
        userId: buyer.id,
        courseId: course.id,
        amountPaid: 49500,
        type: PurchaseType.TeamLicence,
        country: "US",
        createdAt: "2026-12-01T10:00:00.000Z",
      })
      .returning()
      .get();

    createTeamWithCoupons(testDb, {
      courseId: course.id,
      purchaseId: teamPurchase.id,
      seatCount: 5,
    });

    const now = new Date("2026-12-05T10:00:00.000Z");

    // getIndividualRefundOffer ignores TeamLicence purchases
    expect(getIndividualRefundOffer(buyer.id, course.id, now, testDb)).toBeNull();

    expect(countClaimedSeats(teamPurchase.id, testDb)).toBe(0);
    expect(isTeamLicenceFrozen(teamPurchase.id, testDb)).toBe(false);
    expect(getTeamLicenceState(teamPurchase.id, testDb)).toBe("active");
    expect(
      isPurchaseEligibleForRefundRequest(buyer.id, teamPurchase.id, now, testDb)
    ).toBe(true);

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const result = createRefundRequest(
      {
        buyerId: buyer.id,
        purchaseId: teamPurchase.id,
        reason: "Bought the wrong course for the team.",
        now,
      },
      testDb
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.refundableAmount).toBe(49500);
      expect(result.refundRequest.status).toBe(RefundRequestStatus.Open);
    }

    // Immediately frozen once Open request is created
    expect(isTeamLicenceFrozen(teamPurchase.id, testDb)).toBe(true);
    expect(getTeamLicenceState(teamPurchase.id, testDb)).toBe("frozen");

    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(String(logSpy.mock.calls[0]?.[0] ?? "")).toContain("$495.00");
  });

  it("blocks Team Licence submission when >= 1 seat is claimed or when requested by a non-buyer", () => {
    const testDb = createTestDb();
    const { user: buyer, course } = seedBaseData(testDb);
    createCourseWithPrice(testDb, course.id, 9900);

    const teammate = testDb
      .insert(users)
      .values({
        name: "Teammate",
        email: "teammate@example.com",
        role: UserRole.Student,
      })
      .returning()
      .get();

    const teamPurchase = testDb
      .insert(purchases)
      .values({
        userId: buyer.id,
        courseId: course.id,
        amountPaid: 29700,
        type: PurchaseType.TeamLicence,
        country: "US",
        createdAt: "2026-12-01T10:00:00.000Z",
      })
      .returning()
      .get();

    createTeamWithCoupons(testDb, {
      courseId: course.id,
      purchaseId: teamPurchase.id,
      seatCount: 3,
      redeemedByUserIds: [teammate.id, null, null],
    });

    const now = new Date("2026-12-05T10:00:00.000Z");

    expect(countClaimedSeats(teamPurchase.id, testDb)).toBe(1);
    expect(
      isPurchaseEligibleForRefundRequest(buyer.id, teamPurchase.id, now, testDb)
    ).toBe(false);

    expect(
      createRefundRequest(
        {
          buyerId: buyer.id,
          purchaseId: teamPurchase.id,
          reason: "Want to cancel team licence",
          now,
        },
        testDb
      )
    ).toEqual({
      ok: false,
      status: 403,
      message:
        "A team licence cannot be refunded once a seat has been claimed.",
    });

    expect(
      createRefundRequest(
        {
          buyerId: teammate.id,
          purchaseId: teamPurchase.id,
          reason: "Not the buyer",
          now,
        },
        testDb
      )
    ).toEqual({
      ok: false,
      status: 403,
      message: "Only the buyer of this purchase can request a refund.",
    });
  });

  it("leaves a Team Licence active, unfrozen, and eligible after a Declined refund request", () => {
    const testDb = createTestDb();
    const { user: buyer, course } = seedBaseData(testDb);
    createCourseWithPrice(testDb, course.id, 9900);

    const teamPurchase = testDb
      .insert(purchases)
      .values({
        userId: buyer.id,
        courseId: course.id,
        amountPaid: 29700,
        type: PurchaseType.TeamLicence,
        country: "US",
        createdAt: "2026-12-01T10:00:00.000Z",
      })
      .returning()
      .get();

    createTeamWithCoupons(testDb, {
      courseId: course.id,
      purchaseId: teamPurchase.id,
      seatCount: 3,
    });

    testDb
      .insert(refundRequests)
      .values({
        purchaseId: teamPurchase.id,
        status: RefundRequestStatus.Declined,
        reason: "Initial request",
        declineNote: "Please confirm cancellation.",
        requestedAt: "2026-12-02T10:00:00.000Z",
      })
      .run();

    const now = new Date("2026-12-05T10:00:00.000Z");

    expect(isTeamLicenceFrozen(teamPurchase.id, testDb)).toBe(false);
    expect(getTeamLicenceState(teamPurchase.id, testDb)).toBe("active");
    expect(
      isPurchaseEligibleForRefundRequest(buyer.id, teamPurchase.id, now, testDb)
    ).toBe(true);
  });

  it("reports Team Licence state as refunded when Approved or when any coupon has endedAt set", () => {
    const testDb = createTestDb();
    const { user: buyer, course } = seedBaseData(testDb);
    createCourseWithPrice(testDb, course.id, 9900);

    // Case 1: Approved refund request
    const purchaseApproved = testDb
      .insert(purchases)
      .values({
        userId: buyer.id,
        courseId: course.id,
        amountPaid: 19800,
        type: PurchaseType.TeamLicence,
        country: "US",
        createdAt: "2026-12-01T10:00:00.000Z",
      })
      .returning()
      .get();

    createTeamWithCoupons(testDb, {
      courseId: course.id,
      purchaseId: purchaseApproved.id,
      seatCount: 2,
    });

    testDb
      .insert(refundRequests)
      .values({
        purchaseId: purchaseApproved.id,
        status: RefundRequestStatus.Approved,
        reason: "Approved refund",
      })
      .run();

    expect(isTeamLicenceFrozen(purchaseApproved.id, testDb)).toBe(false);
    expect(getTeamLicenceState(purchaseApproved.id, testDb)).toBe("refunded");

    // Case 2: Any coupon has endedAt set
    const purchaseEndedCoupons = testDb
      .insert(purchases)
      .values({
        userId: buyer.id,
        courseId: course.id,
        amountPaid: 19800,
        type: PurchaseType.TeamLicence,
        country: "US",
        createdAt: "2026-12-01T10:00:00.000Z",
      })
      .returning()
      .get();

    createTeamWithCoupons(testDb, {
      courseId: course.id,
      purchaseId: purchaseEndedCoupons.id,
      seatCount: 2,
      endedAt: "2026-12-04T12:00:00.000Z",
    });

    expect(getTeamLicenceState(purchaseEndedCoupons.id, testDb)).toBe(
      "refunded"
    );
  });

  it("logs formatted emails with logEmail and accepts a Drizzle transaction handle", () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    logEmail({
      to: "buyer@example.com",
      subject: "Hello",
      body: "Line 1\nLine 2",
    });
    expect(logSpy).toHaveBeenCalledWith(
      "[email] to=buyer@example.com subject=Hello\nLine 1\nLine 2"
    );

    const testDb = createTestDb();
    const { user, course } = seedBaseData(testDb);
    createCourseWithPrice(testDb, course.id, 9900);
    grantEnrolment(user.id, course.id, testDb);

    const purchase = testDb
      .insert(purchases)
      .values({
        userId: user.id,
        courseId: course.id,
        amountPaid: 9900,
        type: PurchaseType.Individual,
        country: "US",
        createdAt: "2026-12-01T10:00:00.000Z",
      })
      .returning()
      .get();

    const result = testDb.transaction((tx) =>
      createRefundRequest(
        {
          buyerId: user.id,
          purchaseId: purchase.id,
          reason: "Submitted inside transaction",
          now: new Date("2026-12-03T10:00:00.000Z"),
        },
        tx
      )
    );
    expect(result.ok).toBe(true);
  });
});

function createAdminUser(
  testDb: ReturnType<typeof createTestDb>,
  name = "Platform Admin",
  email = "admin@example.com"
) {
  return testDb
    .insert(users)
    .values({
      name,
      email,
      role: UserRole.Admin,
    })
    .returning()
    .get();
}

describe("refunds.server — evaluateEligibility", () => {
  it("evaluates Individual Purchase window on requestedAt and watch time as of now", () => {
    const testDb = createTestDb();
    const { user, course } = seedBaseData(testDb);
    createCourseWithPrice(testDb, course.id, 9900);
    grantEnrolment(user.id, course.id, testDb);

    const mod = testDb
      .insert(modules)
      .values({ courseId: course.id, title: "Mod 1", position: 1 })
      .returning()
      .get();
    const lesson = testDb
      .insert(lessons)
      .values({ moduleId: mod.id, title: "L1", position: 1 })
      .returning()
      .get();

    const purchase = testDb
      .insert(purchases)
      .values({
        userId: user.id,
        courseId: course.id,
        amountPaid: 9900,
        type: PurchaseType.Individual,
        country: "US",
        createdAt: "2026-12-01T10:00:00.000Z",
      })
      .returning()
      .get();

    // Requested on day 10 (inside 14-day window) with 30m watched
    testDb
      .insert(videoWatchEvents)
      .values({
        userId: user.id,
        lessonId: lesson.id,
        eventType: "pause",
        positionSeconds: 1800,
      })
      .run();

    const request = testDb
      .insert(refundRequests)
      .values({
        purchaseId: purchase.id,
        status: RefundRequestStatus.Open,
        reason: "Changed my mind",
        requestedAt: "2026-12-11T10:00:00.000Z",
      })
      .returning()
      .get();

    // Admin reviews late on day 25: withinRefundWindow stays true because requestedAt was day 10
    const reviewNow = new Date("2026-12-26T10:00:00.000Z");
    expect(evaluateEligibility(request.id, reviewNow, testDb)).toEqual({
      purchaseType: PurchaseType.Individual,
      daysSincePurchase: 25,
      withinRefundWindow: true,
      underUsageLimit: true,
      watchTimeSeconds: 1800,
      noClaimedSeats: null,
      claimedSeatsCount: null,
    });

    // Learner keeps watching past 2 hours after submitting -> underUsageLimit flips to false
    testDb
      .insert(videoWatchEvents)
      .values({
        userId: user.id,
        lessonId: lesson.id,
        eventType: "pause",
        positionSeconds: USAGE_LIMIT_SECONDS,
      })
      .run();

    expect(evaluateEligibility(request.id, reviewNow, testDb)).toEqual({
      purchaseType: PurchaseType.Individual,
      daysSincePurchase: 25,
      withinRefundWindow: true,
      underUsageLimit: false,
      watchTimeSeconds: USAGE_LIMIT_SECONDS,
      noClaimedSeats: null,
      claimedSeatsCount: null,
    });

    // Request submitted outside the 14-day window -> withinRefundWindow is false
    const lateRequest = testDb
      .insert(refundRequests)
      .values({
        purchaseId: purchase.id,
        status: RefundRequestStatus.Open,
        reason: "Submitted late",
        requestedAt: "2026-12-16T00:00:00.000Z",
      })
      .returning()
      .get();

    expect(
      evaluateEligibility(lateRequest.id, reviewNow, testDb)?.withinRefundWindow
    ).toBe(false);
  });

  it("evaluates Team Licence claimed seats as of now and nulls Individual fields", () => {
    const testDb = createTestDb();
    const { user: buyer, course } = seedBaseData(testDb);
    createCourseWithPrice(testDb, course.id, 9900);

    const teammate = testDb
      .insert(users)
      .values({
        name: "Teammate",
        email: "teammate@example.com",
        role: UserRole.Student,
      })
      .returning()
      .get();

    const teamPurchase = testDb
      .insert(purchases)
      .values({
        userId: buyer.id,
        courseId: course.id,
        amountPaid: 29700,
        type: PurchaseType.TeamLicence,
        country: "US",
        createdAt: "2026-12-01T10:00:00.000Z",
      })
      .returning()
      .get();

    const { createdCoupons } = createTeamWithCoupons(testDb, {
      courseId: course.id,
      purchaseId: teamPurchase.id,
      seatCount: 3,
    });

    const request = testDb
      .insert(refundRequests)
      .values({
        purchaseId: teamPurchase.id,
        status: RefundRequestStatus.Open,
        reason: "Team changed priorities",
        requestedAt: "2026-12-05T10:00:00.000Z",
      })
      .returning()
      .get();

    const reviewNow = new Date("2026-12-07T10:00:00.000Z");

    expect(evaluateEligibility(request.id, reviewNow, testDb)).toEqual({
      purchaseType: PurchaseType.TeamLicence,
      daysSincePurchase: 6,
      withinRefundWindow: true,
      underUsageLimit: null,
      watchTimeSeconds: null,
      noClaimedSeats: true,
      claimedSeatsCount: 0,
    });

    // Simulate a seat being claimed -> reflected as of now
    const firstCoupon = createdCoupons[0];
    if (!firstCoupon) throw new Error("Expected coupon in test");
    testDb
      .update(coupons)
      .set({
        redeemedByUserId: teammate.id,
        redeemedAt: "2026-12-06T12:00:00.000Z",
      })
      .where(eq(coupons.id, firstCoupon.id))
      .run();

    expect(evaluateEligibility(request.id, reviewNow, testDb)).toEqual({
      purchaseType: PurchaseType.TeamLicence,
      daysSincePurchase: 6,
      withinRefundWindow: true,
      underUsageLimit: null,
      watchTimeSeconds: null,
      noClaimedSeats: false,
      claimedSeatsCount: 1,
    });
  });

  it("returns null when refundRequestId does not exist", () => {
    const testDb = createTestDb();
    seedBaseData(testDb);

    expect(evaluateEligibility(999999, new Date(), testDb)).toBeNull();
  });
});

describe("refunds.server — approveRefundRequest", () => {
  it("rejects non-admin users (Student, Instructor, unknown) with 403, making no DB changes and logging no email", () => {
    const testDb = createTestDb();
    const { user, instructor, course } = seedBaseData(testDb);
    createCourseWithPrice(testDb, course.id, 9900);
    grantEnrolment(user.id, course.id, testDb);

    const purchase = testDb
      .insert(purchases)
      .values({
        userId: user.id,
        courseId: course.id,
        amountPaid: 9900,
        type: PurchaseType.Individual,
        country: "US",
        createdAt: "2026-12-01T10:00:00.000Z",
      })
      .returning()
      .get();

    const request = testDb
      .insert(refundRequests)
      .values({
        purchaseId: purchase.id,
        status: RefundRequestStatus.Open,
        reason: "Not for me",
        requestedAt: "2026-12-03T10:00:00.000Z",
      })
      .returning()
      .get();

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    for (const actorId of [user.id, instructor.id, 999999]) {
      const result = approveRefundRequest(
        {
          refundRequestId: request.id,
          platformAdminId: actorId,
          now: new Date("2026-12-04T10:00:00.000Z"),
        },
        testDb
      );
      expect(result).toEqual({
        ok: false,
        status: 403,
        message: "Only Platform Admins can decide refund requests.",
      });
    }

    const unchanged = testDb
      .select()
      .from(refundRequests)
      .where(eq(refundRequests.id, request.id))
      .get();
    expect(unchanged?.status).toBe(RefundRequestStatus.Open);
    expect(isActivelyEnrolled(user.id, course.id, testDb)).toBe(true);
    expect(testDb.select().from(refunds).all()).toHaveLength(0);
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("approves an Individual Purchase, ends enrolment while preserving progress and watch time, creates one Processing refund, and logs email", () => {
    const testDb = createTestDb();
    const { user, course } = seedBaseData(testDb);
    const admin = createAdminUser(testDb, "Alex Admin", "alex@cadence.dev");
    createCourseWithPrice(testDb, course.id, 12900);
    const enrolment = grantEnrolment(user.id, course.id, testDb);

    const mod = testDb
      .insert(modules)
      .values({ courseId: course.id, title: "Mod 1", position: 1 })
      .returning()
      .get();
    const lesson = testDb
      .insert(lessons)
      .values({ moduleId: mod.id, title: "L1", position: 1 })
      .returning()
      .get();

    testDb
      .insert(lessonProgress)
      .values({
        userId: user.id,
        lessonId: lesson.id,
        status: LessonProgressStatus.Completed,
        completedAt: "2026-12-02T10:00:00.000Z",
      })
      .run();

    testDb
      .insert(videoWatchEvents)
      .values({
        userId: user.id,
        lessonId: lesson.id,
        eventType: "pause",
        positionSeconds: 900,
      })
      .run();

    // PPP-discounted purchase -> refundableAmount is amountPaid (6450)
    const purchase = testDb
      .insert(purchases)
      .values({
        userId: user.id,
        courseId: course.id,
        amountPaid: 6450,
        type: PurchaseType.Individual,
        country: "IN",
        createdAt: "2026-12-01T10:00:00.000Z",
      })
      .returning()
      .get();

    const request = testDb
      .insert(refundRequests)
      .values({
        purchaseId: purchase.id,
        status: RefundRequestStatus.Open,
        reason: "Not the right level",
        requestedAt: "2026-12-03T10:00:00.000Z",
      })
      .returning()
      .get();

    const decisionNow = new Date("2026-12-04T15:30:00.000Z");
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const result = approveRefundRequest(
      {
        refundRequestId: request.id,
        platformAdminId: admin.id,
        now: decisionNow,
      },
      testDb
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.refundRequest.status).toBe(RefundRequestStatus.Approved);
      expect(result.refundRequest.resolvedAt).toBe(decisionNow.toISOString());
      expect(result.refundRequest.resolvedByUserId).toBe(admin.id);

      expect(result.refund.refundRequestId).toBe(request.id);
      expect(result.refund.amount).toBe(6450);
      expect(result.refund.status).toBe(RefundStatus.Processing);
      expect(result.refund.createdAt).toBe(decisionNow.toISOString());
      expect(result.refund.updatedAt).toBe(decisionNow.toISOString());
    }

    // Enrolment row kept with endedAt set; active check is false
    expect(isActivelyEnrolled(user.id, course.id, testDb)).toBe(false);
    const keptEnrolment = testDb
      .select()
      .from(enrollments)
      .where(eq(enrollments.id, enrolment.id))
      .get();
    expect(keptEnrolment?.endedAt).toBe(decisionNow.toISOString());

    // Lesson progress and watch events preserved
    expect(
      testDb
        .select()
        .from(lessonProgress)
        .where(eq(lessonProgress.userId, user.id))
        .all()
    ).toHaveLength(1);
    expect(
      testDb
        .select()
        .from(videoWatchEvents)
        .where(eq(videoWatchEvents.userId, user.id))
        .all()
    ).toHaveLength(1);

    // Exactly 1 refund row exists
    expect(testDb.select().from(refunds).all()).toHaveLength(1);

    // Approval email logged
    expect(logSpy).toHaveBeenCalledTimes(1);
    const logged = String(logSpy.mock.calls[0]?.[0] ?? "");
    expect(logged).toContain(`[email] to=${user.email}`);
    expect(logged).toContain(course.title);
    expect(logged).toContain("$64.50");
  });

  it("allows approval even when Buyer watched >= 2h after submitting and now is past 14 days", () => {
    const testDb = createTestDb();
    const { user, course } = seedBaseData(testDb);
    const admin = createAdminUser(testDb);
    createCourseWithPrice(testDb, course.id, 9900);
    grantEnrolment(user.id, course.id, testDb);

    const mod = testDb
      .insert(modules)
      .values({ courseId: course.id, title: "Mod 1", position: 1 })
      .returning()
      .get();
    const lesson = testDb
      .insert(lessons)
      .values({ moduleId: mod.id, title: "L1", position: 1 })
      .returning()
      .get();

    const purchase = testDb
      .insert(purchases)
      .values({
        userId: user.id,
        courseId: course.id,
        amountPaid: 9900,
        type: PurchaseType.Individual,
        country: "US",
        createdAt: "2026-12-01T10:00:00.000Z",
      })
      .returning()
      .get();

    const request = testDb
      .insert(refundRequests)
      .values({
        purchaseId: purchase.id,
        status: RefundRequestStatus.Open,
        reason: "Watched more while waiting",
        requestedAt: "2026-12-05T10:00:00.000Z",
      })
      .returning()
      .get();

    // Buyer watches >= 2h after submitting
    testDb
      .insert(videoWatchEvents)
      .values({
        userId: user.id,
        lessonId: lesson.id,
        eventType: "pause",
        positionSeconds: USAGE_LIMIT_SECONDS + 1200,
      })
      .run();

    // Admin reviews on day 30
    const lateNow = new Date("2026-12-31T10:00:00.000Z");
    const checklist = evaluateEligibility(request.id, lateNow, testDb);
    expect(checklist?.underUsageLimit).toBe(false);
    expect(checklist?.daysSincePurchase).toBe(30);

    vi.spyOn(console, "log").mockImplementation(() => {});

    const result = approveRefundRequest(
      {
        refundRequestId: request.id,
        platformAdminId: admin.id,
        now: lateNow,
      },
      testDb
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.refundRequest.status).toBe(RefundRequestStatus.Approved);
      expect(result.refund.amount).toBe(9900);
    }
  });

  it("approves a Team Licence, stamps endedAt on all coupons, sets state refunded, creates Processing refund for full amountPaid, and logs email", () => {
    const testDb = createTestDb();
    const { user: buyer, course } = seedBaseData(testDb);
    const admin = createAdminUser(testDb);
    createCourseWithPrice(testDb, course.id, 9900);

    const teamPurchase = testDb
      .insert(purchases)
      .values({
        userId: buyer.id,
        courseId: course.id,
        amountPaid: 49500,
        type: PurchaseType.TeamLicence,
        country: "US",
        createdAt: "2026-12-01T10:00:00.000Z",
      })
      .returning()
      .get();

    createTeamWithCoupons(testDb, {
      courseId: course.id,
      purchaseId: teamPurchase.id,
      seatCount: 5,
    });

    const request = testDb
      .insert(refundRequests)
      .values({
        purchaseId: teamPurchase.id,
        status: RefundRequestStatus.Open,
        reason: "Bought for the wrong team",
        requestedAt: "2026-12-03T10:00:00.000Z",
      })
      .returning()
      .get();

    expect(isTeamLicenceFrozen(teamPurchase.id, testDb)).toBe(true);

    const decisionNow = new Date("2026-12-04T12:00:00.000Z");
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const result = approveRefundRequest(
      {
        refundRequestId: request.id,
        platformAdminId: admin.id,
        now: decisionNow,
      },
      testDb
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.refundRequest.status).toBe(RefundRequestStatus.Approved);
      expect(result.refund.amount).toBe(49500);
      expect(result.refund.status).toBe(RefundStatus.Processing);
    }

    const updatedCoupons = testDb
      .select()
      .from(coupons)
      .where(eq(coupons.purchaseId, teamPurchase.id))
      .all();
    expect(updatedCoupons).toHaveLength(5);
    for (const coupon of updatedCoupons) {
      expect(coupon.endedAt).toBe(decisionNow.toISOString());
    }

    expect(isTeamLicenceFrozen(teamPurchase.id, testDb)).toBe(false);
    expect(getTeamLicenceState(teamPurchase.id, testDb)).toBe("refunded");

    expect(logSpy).toHaveBeenCalledTimes(1);
    const logged = String(logSpy.mock.calls[0]?.[0] ?? "");
    expect(logged).toContain(`[email] to=${buyer.email}`);
    expect(logged).toContain("$495.00");
  });

  it("returns 404 when refund request does not exist", () => {
    const testDb = createTestDb();
    seedBaseData(testDb);
    const admin = createAdminUser(testDb);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    expect(
      approveRefundRequest(
        { refundRequestId: 999999, platformAdminId: admin.id },
        testDb
      )
    ).toEqual({
      ok: false,
      status: 404,
      message: "Refund request not found.",
    });
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("rolls back status update and enrolment ending and logs no email if inserting the refund row fails", () => {
    const testDb = createTestDb();
    const { user, course } = seedBaseData(testDb);
    const admin = createAdminUser(testDb);
    createCourseWithPrice(testDb, course.id, 9900);
    const enrolment = grantEnrolment(user.id, course.id, testDb);

    const purchase = testDb
      .insert(purchases)
      .values({
        userId: user.id,
        courseId: course.id,
        amountPaid: 9900,
        type: PurchaseType.Individual,
        country: "US",
        createdAt: "2026-12-01T10:00:00.000Z",
      })
      .returning()
      .get();

    const request = testDb
      .insert(refundRequests)
      .values({
        purchaseId: purchase.id,
        status: RefundRequestStatus.Open,
        reason: "Force rollback on duplicate refund",
        requestedAt: "2026-12-03T10:00:00.000Z",
      })
      .returning()
      .get();

    // Pre-insert a conflicting refunds row to trigger the UNIQUE(refund_request_id) constraint mid-transaction
    testDb
      .insert(refunds)
      .values({
        refundRequestId: request.id,
        amount: 9900,
        status: RefundStatus.Processing,
      })
      .run();

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    expect(() =>
      approveRefundRequest(
        {
          refundRequestId: request.id,
          platformAdminId: admin.id,
          now: new Date("2026-12-04T12:00:00.000Z"),
        },
        testDb
      )
    ).toThrow();

    const savedRequest = testDb
      .select()
      .from(refundRequests)
      .where(eq(refundRequests.id, request.id))
      .get();
    expect(savedRequest?.status).toBe(RefundRequestStatus.Open);
    expect(savedRequest?.resolvedAt).toBeNull();
    expect(savedRequest?.resolvedByUserId).toBeNull();

    const savedEnrolment = testDb
      .select()
      .from(enrollments)
      .where(eq(enrollments.id, enrolment.id))
      .get();
    expect(savedEnrolment?.endedAt).toBeNull();
    expect(isActivelyEnrolled(user.id, course.id, testDb)).toBe(true);

    expect(logSpy).not.toHaveBeenCalled();
  });
});

describe("refunds.server — declineRefundRequest", () => {
  it("rejects non-admin users with 403", () => {
    const testDb = createTestDb();
    const { user, instructor, course } = seedBaseData(testDb);
    const purchase = testDb
      .insert(purchases)
      .values({
        userId: user.id,
        courseId: course.id,
        amountPaid: 9900,
        type: PurchaseType.Individual,
        country: "US",
        createdAt: "2026-12-01T10:00:00.000Z",
      })
      .returning()
      .get();

    const request = testDb
      .insert(refundRequests)
      .values({
        purchaseId: purchase.id,
        status: RefundRequestStatus.Open,
        reason: "Changed mind",
      })
      .returning()
      .get();

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    for (const actorId of [user.id, instructor.id]) {
      expect(
        declineRefundRequest(
          { refundRequestId: request.id, platformAdminId: actorId },
          testDb
        )
      ).toEqual({
        ok: false,
        status: 403,
        message: "Only Platform Admins can decide refund requests.",
      });
    }
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("declines an Individual Purchase with and without declineNote, keeps enrolment active, creates no refund, and logs email", () => {
    const testDb = createTestDb();
    const { user, course } = seedBaseData(testDb);
    const admin = createAdminUser(testDb);
    createCourseWithPrice(testDb, course.id, 9900);
    grantEnrolment(user.id, course.id, testDb);

    const purchase = testDb
      .insert(purchases)
      .values({
        userId: user.id,
        courseId: course.id,
        amountPaid: 9900,
        type: PurchaseType.Individual,
        country: "US",
        createdAt: "2026-12-01T10:00:00.000Z",
      })
      .returning()
      .get();

    const reqWithNote = testDb
      .insert(refundRequests)
      .values({
        purchaseId: purchase.id,
        status: RefundRequestStatus.Open,
        reason: "First request",
        requestedAt: "2026-12-03T10:00:00.000Z",
      })
      .returning()
      .get();

    const now1 = new Date("2026-12-04T10:00:00.000Z");
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const res1 = declineRefundRequest(
      {
        refundRequestId: reqWithNote.id,
        platformAdminId: admin.id,
        declineNote: "  You have watched over 4 hours of the course.  ",
        now: now1,
      },
      testDb
    );

    expect(res1.ok).toBe(true);
    if (res1.ok) {
      expect(res1.refundRequest.status).toBe(RefundRequestStatus.Declined);
      expect(res1.refundRequest.resolvedAt).toBe(now1.toISOString());
      expect(res1.refundRequest.resolvedByUserId).toBe(admin.id);
      expect(res1.refundRequest.declineNote).toBe(
        "You have watched over 4 hours of the course."
      );
    }

    expect(isActivelyEnrolled(user.id, course.id, testDb)).toBe(true);
    expect(testDb.select().from(refunds).all()).toHaveLength(0);
    expect(logSpy).toHaveBeenCalledTimes(1);
    const logged1 = String(logSpy.mock.calls[0]?.[0] ?? "");
    expect(logged1).toContain(`[email] to=${user.email}`);
    expect(logged1).toContain("You have watched over 4 hours of the course.");

    // Second request declined without note (or whitespace-only note) -> stored as null
    const reqWithoutNote = testDb
      .insert(refundRequests)
      .values({
        purchaseId: purchase.id,
        status: RefundRequestStatus.Open,
        reason: "Second request",
        requestedAt: "2026-12-05T10:00:00.000Z",
      })
      .returning()
      .get();

    const res2 = declineRefundRequest(
      {
        refundRequestId: reqWithoutNote.id,
        platformAdminId: admin.id,
        declineNote: "   ",
        now: new Date("2026-12-06T10:00:00.000Z"),
      },
      testDb
    );

    expect(res2.ok).toBe(true);
    if (res2.ok) {
      expect(res2.refundRequest.status).toBe(RefundRequestStatus.Declined);
      expect(res2.refundRequest.declineNote).toBeNull();
    }
    expect(testDb.select().from(refunds).all()).toHaveLength(0);
    expect(logSpy).toHaveBeenCalledTimes(2);
  });

  it("declines a Team Licence request, unfreezes the licence, leaves seats endedAt null, and creates no refund", () => {
    const testDb = createTestDb();
    const { user: buyer, course } = seedBaseData(testDb);
    const admin = createAdminUser(testDb);
    createCourseWithPrice(testDb, course.id, 9900);

    const teamPurchase = testDb
      .insert(purchases)
      .values({
        userId: buyer.id,
        courseId: course.id,
        amountPaid: 29700,
        type: PurchaseType.TeamLicence,
        country: "US",
        createdAt: "2026-12-01T10:00:00.000Z",
      })
      .returning()
      .get();

    createTeamWithCoupons(testDb, {
      courseId: course.id,
      purchaseId: teamPurchase.id,
      seatCount: 3,
    });

    const request = testDb
      .insert(refundRequests)
      .values({
        purchaseId: teamPurchase.id,
        status: RefundRequestStatus.Open,
        reason: "Mistaken request",
        requestedAt: "2026-12-03T10:00:00.000Z",
      })
      .returning()
      .get();

    expect(isTeamLicenceFrozen(teamPurchase.id, testDb)).toBe(true);
    expect(getTeamLicenceState(teamPurchase.id, testDb)).toBe("frozen");

    vi.spyOn(console, "log").mockImplementation(() => {});

    const result = declineRefundRequest(
      {
        refundRequestId: request.id,
        platformAdminId: admin.id,
        now: new Date("2026-12-04T10:00:00.000Z"),
      },
      testDb
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.refundRequest.status).toBe(RefundRequestStatus.Declined);
    }

    expect(isTeamLicenceFrozen(teamPurchase.id, testDb)).toBe(false);
    expect(getTeamLicenceState(teamPurchase.id, testDb)).toBe("active");

    const seats = testDb
      .select()
      .from(coupons)
      .where(eq(coupons.purchaseId, teamPurchase.id))
      .all();
    expect(seats).toHaveLength(3);
    for (const seat of seats) {
      expect(seat.endedAt).toBeNull();
    }
    expect(testDb.select().from(refunds).all()).toHaveLength(0);
  });

  it("returns 404 when refund request does not exist", () => {
    const testDb = createTestDb();
    seedBaseData(testDb);
    const admin = createAdminUser(testDb);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    expect(
      declineRefundRequest(
        { refundRequestId: 999999, platformAdminId: admin.id },
        testDb
      )
    ).toEqual({
      ok: false,
      status: 404,
      message: "Refund request not found.",
    });
    expect(logSpy).not.toHaveBeenCalled();
  });
});

describe("refunds.server — decision finality & concurrency", () => {
  it("returns 409 naming the first Platform Admin when approving or declining an already-Approved request", () => {
    const testDb = createTestDb();
    const { user, course } = seedBaseData(testDb);
    const adminA = createAdminUser(testDb, "Alice Admin", "alice@cadence.dev");
    const adminB = createAdminUser(testDb, "Bob Admin", "bob@cadence.dev");
    createCourseWithPrice(testDb, course.id, 9900);
    grantEnrolment(user.id, course.id, testDb);

    const purchase = testDb
      .insert(purchases)
      .values({
        userId: user.id,
        courseId: course.id,
        amountPaid: 9900,
        type: PurchaseType.Individual,
        country: "US",
        createdAt: "2026-12-01T10:00:00.000Z",
      })
      .returning()
      .get();

    const request = testDb
      .insert(refundRequests)
      .values({
        purchaseId: purchase.id,
        status: RefundRequestStatus.Open,
        reason: "Requesting refund",
      })
      .returning()
      .get();

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const first = approveRefundRequest(
      {
        refundRequestId: request.id,
        platformAdminId: adminA.id,
        now: new Date("2026-12-04T10:00:00.000Z"),
      },
      testDb
    );
    expect(first.ok).toBe(true);
    expect(logSpy).toHaveBeenCalledTimes(1);

    // Second approve by Admin B -> 409 naming Admin A
    const secondApprove = approveRefundRequest(
      {
        refundRequestId: request.id,
        platformAdminId: adminB.id,
        now: new Date("2026-12-04T10:05:00.000Z"),
      },
      testDb
    );
    expect(secondApprove).toEqual({
      ok: false,
      status: 409,
      message: "This request was already decided by Alice Admin.",
    });

    // Decline attempt by Admin B -> 409 naming Admin A
    const secondDecline = declineRefundRequest(
      {
        refundRequestId: request.id,
        platformAdminId: adminB.id,
        declineNote: "Too late",
        now: new Date("2026-12-04T10:06:00.000Z"),
      },
      testDb
    );
    expect(secondDecline).toEqual({
      ok: false,
      status: 409,
      message: "This request was already decided by Alice Admin.",
    });

    // Still only 1 refund, original status & resolver unchanged, no extra emails
    expect(testDb.select().from(refunds).all()).toHaveLength(1);
    const saved = testDb
      .select()
      .from(refundRequests)
      .where(eq(refundRequests.id, request.id))
      .get();
    expect(saved?.status).toBe(RefundRequestStatus.Approved);
    expect(saved?.resolvedByUserId).toBe(adminA.id);
    expect(logSpy).toHaveBeenCalledTimes(1);
  });

  it("returns 409 naming the first Platform Admin when approving or declining an already-Declined request", () => {
    const testDb = createTestDb();
    const { user, course } = seedBaseData(testDb);
    const adminA = createAdminUser(testDb, "Alice Admin", "alice@cadence.dev");
    const adminB = createAdminUser(testDb, "Bob Admin", "bob@cadence.dev");
    createCourseWithPrice(testDb, course.id, 9900);
    grantEnrolment(user.id, course.id, testDb);

    const purchase = testDb
      .insert(purchases)
      .values({
        userId: user.id,
        courseId: course.id,
        amountPaid: 9900,
        type: PurchaseType.Individual,
        country: "US",
        createdAt: "2026-12-01T10:00:00.000Z",
      })
      .returning()
      .get();

    const request = testDb
      .insert(refundRequests)
      .values({
        purchaseId: purchase.id,
        status: RefundRequestStatus.Open,
        reason: "Requesting refund",
      })
      .returning()
      .get();

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const first = declineRefundRequest(
      {
        refundRequestId: request.id,
        platformAdminId: adminA.id,
        declineNote: "Outside policy",
        now: new Date("2026-12-04T10:00:00.000Z"),
      },
      testDb
    );
    expect(first.ok).toBe(true);
    expect(logSpy).toHaveBeenCalledTimes(1);

    expect(
      approveRefundRequest(
        {
          refundRequestId: request.id,
          platformAdminId: adminB.id,
          now: new Date("2026-12-04T10:05:00.000Z"),
        },
        testDb
      )
    ).toEqual({
      ok: false,
      status: 409,
      message: "This request was already decided by Alice Admin.",
    });

    expect(
      declineRefundRequest(
        {
          refundRequestId: request.id,
          platformAdminId: adminB.id,
          now: new Date("2026-12-04T10:06:00.000Z"),
        },
        testDb
      )
    ).toEqual({
      ok: false,
      status: 409,
      message: "This request was already decided by Alice Admin.",
    });

    expect(testDb.select().from(refunds).all()).toHaveLength(0);
    const saved = testDb
      .select()
      .from(refundRequests)
      .where(eq(refundRequests.id, request.id))
      .get();
    expect(saved?.status).toBe(RefundRequestStatus.Declined);
    expect(saved?.resolvedByUserId).toBe(adminA.id);
    expect(logSpy).toHaveBeenCalledTimes(1);
  });

  it("falls back to 'another Platform Admin' when a decided request has null resolvedByUserId", () => {
    const testDb = createTestDb();
    const { user, course } = seedBaseData(testDb);
    const admin = createAdminUser(testDb);

    const purchase = testDb
      .insert(purchases)
      .values({
        userId: user.id,
        courseId: course.id,
        amountPaid: 9900,
        type: PurchaseType.Individual,
        country: "US",
        createdAt: "2026-12-01T10:00:00.000Z",
      })
      .returning()
      .get();

    const legacyDecided = testDb
      .insert(refundRequests)
      .values({
        purchaseId: purchase.id,
        status: RefundRequestStatus.Approved,
        reason: "Legacy resolved without resolver id",
        resolvedByUserId: null,
      })
      .returning()
      .get();

    expect(
      approveRefundRequest(
        { refundRequestId: legacyDecided.id, platformAdminId: admin.id },
        testDb
      )
    ).toEqual({
      ok: false,
      status: 409,
      message: "This request was already decided by another Platform Admin.",
    });
  });
});

describe("refunds.server — markRefundIssued & markRefundFailed", () => {
  it("transitions Processing -> Issued, updates updatedAt, and rejects further transitions with 409", () => {
    const testDb = createTestDb();
    const { user, course } = seedBaseData(testDb);
    const admin = createAdminUser(testDb);
    createCourseWithPrice(testDb, course.id, 9900);
    grantEnrolment(user.id, course.id, testDb);

    const purchase = testDb
      .insert(purchases)
      .values({
        userId: user.id,
        courseId: course.id,
        amountPaid: 9900,
        type: PurchaseType.Individual,
        country: "US",
        createdAt: "2026-12-01T10:00:00.000Z",
      })
      .returning()
      .get();

    const request = testDb
      .insert(refundRequests)
      .values({
        purchaseId: purchase.id,
        status: RefundRequestStatus.Open,
        reason: "Refund please",
      })
      .returning()
      .get();

    vi.spyOn(console, "log").mockImplementation(() => {});

    const approved = approveRefundRequest(
      {
        refundRequestId: request.id,
        platformAdminId: admin.id,
        now: new Date("2026-12-04T10:00:00.000Z"),
      },
      testDb
    );
    if (!approved.ok) throw new Error("Expected approval to succeed");

    const issuedAt = new Date("2026-12-05T09:00:00.000Z");
    const issued = markRefundIssued(approved.refund.id, issuedAt, testDb);
    expect(issued.ok).toBe(true);
    if (issued.ok) {
      expect(issued.refund.status).toBe(RefundStatus.Issued);
      expect(issued.refund.updatedAt).toBe(issuedAt.toISOString());
    }

    // Cannot mark Issued again or Failed
    expect(
      markRefundIssued(
        approved.refund.id,
        new Date("2026-12-06T09:00:00.000Z"),
        testDb
      )
    ).toEqual({
      ok: false,
      status: 409,
      message: "Refund is already issued and cannot be marked issued.",
    });

    expect(
      markRefundFailed(
        approved.refund.id,
        new Date("2026-12-06T09:00:00.000Z"),
        testDb
      )
    ).toEqual({
      ok: false,
      status: 409,
      message: "Refund is already issued and cannot be marked failed.",
    });
  });

  it("transitions Processing -> Failed, leaves refund_requests Approved, and rejects further transitions with 409", () => {
    const testDb = createTestDb();
    const { user, course } = seedBaseData(testDb);
    const admin = createAdminUser(testDb);
    createCourseWithPrice(testDb, course.id, 9900);
    grantEnrolment(user.id, course.id, testDb);

    const purchase = testDb
      .insert(purchases)
      .values({
        userId: user.id,
        courseId: course.id,
        amountPaid: 9900,
        type: PurchaseType.Individual,
        country: "US",
        createdAt: "2026-12-01T10:00:00.000Z",
      })
      .returning()
      .get();

    const request = testDb
      .insert(refundRequests)
      .values({
        purchaseId: purchase.id,
        status: RefundRequestStatus.Open,
        reason: "Refund please",
      })
      .returning()
      .get();

    vi.spyOn(console, "log").mockImplementation(() => {});

    const approved = approveRefundRequest(
      {
        refundRequestId: request.id,
        platformAdminId: admin.id,
        now: new Date("2026-12-04T10:00:00.000Z"),
      },
      testDb
    );
    if (!approved.ok) throw new Error("Expected approval to succeed");

    const failedAt = new Date("2026-12-05T11:00:00.000Z");
    const failed = markRefundFailed(approved.refund.id, failedAt, testDb);
    expect(failed.ok).toBe(true);
    if (failed.ok) {
      expect(failed.refund.status).toBe(RefundStatus.Failed);
      expect(failed.refund.updatedAt).toBe(failedAt.toISOString());
    }

    // Refund Request remains Approved
    const savedRequest = testDb
      .select()
      .from(refundRequests)
      .where(eq(refundRequests.id, request.id))
      .get();
    expect(savedRequest?.status).toBe(RefundRequestStatus.Approved);

    // Cannot transition from Failed to Issued or Failed again
    expect(
      markRefundIssued(
        approved.refund.id,
        new Date("2026-12-06T11:00:00.000Z"),
        testDb
      )
    ).toEqual({
      ok: false,
      status: 409,
      message: "Refund is already failed and cannot be marked issued.",
    });

    expect(
      markRefundFailed(
        approved.refund.id,
        new Date("2026-12-06T11:00:00.000Z"),
        testDb
      )
    ).toEqual({
      ok: false,
      status: 409,
      message: "Refund is already failed and cannot be marked failed.",
    });
  });

  it("returns 404 when refundId does not exist", () => {
    const testDb = createTestDb();
    seedBaseData(testDb);

    expect(markRefundIssued(999999, new Date(), testDb)).toEqual({
      ok: false,
      status: 404,
      message: "Refund not found.",
    });
    expect(markRefundFailed(999999, new Date(), testDb)).toEqual({
      ok: false,
      status: 404,
      message: "Refund not found.",
    });
  });
});
