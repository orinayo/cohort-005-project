import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import {
  courses,
  CourseStatus,
  enrollments,
  lessons,
  lessonProgress,
  LessonProgressStatus,
  modules,
  UserRole,
  users,
  videoWatchEvents,
} from "~/db/schema";
import { createTestDb, seedBaseData } from "~/test/setup";
import {
  countActiveEnrolments,
  endEnrolment,
  findActiveEnrolment,
  grantEnrolment,
  isActivelyEnrolled,
} from "./enrolments.server";

describe("enrolments.server", () => {
  it("grants a new active enrolment, finds it, and counts it as active", () => {
    const testDb = createTestDb();
    const { user, course } = seedBaseData(testDb);

    expect(isActivelyEnrolled(user.id, course.id, testDb)).toBe(false);
    expect(findActiveEnrolment(user.id, course.id, testDb)).toBeUndefined();
    expect(countActiveEnrolments(course.id, testDb)).toBe(0);

    const enrolment = grantEnrolment(user.id, course.id, testDb);

    expect(enrolment.userId).toBe(user.id);
    expect(enrolment.courseId).toBe(course.id);
    expect(enrolment.endedAt).toBeNull();

    const found = findActiveEnrolment(user.id, course.id, testDb);
    expect(found).toEqual(enrolment);
    expect(isActivelyEnrolled(user.id, course.id, testDb)).toBe(true);
    expect(countActiveEnrolments(course.id, testDb)).toBe(1);
  });

  it("rejects granting when an active enrolment already exists", () => {
    const testDb = createTestDb();
    const { user, course } = seedBaseData(testDb);

    grantEnrolment(user.id, course.id, testDb);

    expect(() => grantEnrolment(user.id, course.id, testDb)).toThrow(
      "User is already enrolled in this course"
    );
  });

  it("marks an enrolment Ended without deleting enrolment, lesson progress, or watch events", () => {
    const testDb = createTestDb();
    const { user, course } = seedBaseData(testDb);

    const mod = testDb
      .insert(modules)
      .values({ courseId: course.id, title: "Module 1", position: 1 })
      .returning()
      .get();
    const lesson = testDb
      .insert(lessons)
      .values({ moduleId: mod.id, title: "Lesson 1", position: 1 })
      .returning()
      .get();

    const granted = grantEnrolment(user.id, course.id, testDb);

    testDb
      .insert(lessonProgress)
      .values({
        userId: user.id,
        lessonId: lesson.id,
        status: LessonProgressStatus.Completed,
        completedAt: "2026-01-01T10:00:00.000Z",
      })
      .run();

    testDb
      .insert(videoWatchEvents)
      .values({
        userId: user.id,
        lessonId: lesson.id,
        eventType: "play",
        positionSeconds: 42,
      })
      .run();

    const now = new Date("2026-02-01T12:00:00.000Z");
    const ended = endEnrolment(user.id, course.id, now, testDb);

    expect(ended?.id).toBe(granted.id);
    expect(ended?.endedAt).toBe(now.toISOString());

    expect(isActivelyEnrolled(user.id, course.id, testDb)).toBe(false);
    expect(findActiveEnrolment(user.id, course.id, testDb)).toBeUndefined();
    expect(countActiveEnrolments(course.id, testDb)).toBe(0);

    const enrolmentRows = testDb
      .select()
      .from(enrollments)
      .where(eq(enrollments.userId, user.id))
      .all();
    expect(enrolmentRows).toHaveLength(1);
    expect(enrolmentRows[0]?.endedAt).toBe(now.toISOString());

    const progressRows = testDb
      .select()
      .from(lessonProgress)
      .where(eq(lessonProgress.userId, user.id))
      .all();
    expect(progressRows).toHaveLength(1);

    const watchRows = testDb
      .select()
      .from(videoWatchEvents)
      .where(eq(videoWatchEvents.userId, user.id))
      .all();
    expect(watchRows).toHaveLength(1);
  });

  it("reactivates the same enrolment row when granted again after being Ended, preserving enrolledAt and completedAt", () => {
    const testDb = createTestDb();
    const { user, course } = seedBaseData(testDb);

    const original = grantEnrolment(user.id, course.id, testDb);
    const completedAt = "2026-01-15T09:30:00.000Z";
    testDb
      .update(enrollments)
      .set({ completedAt })
      .where(eq(enrollments.id, original.id))
      .run();

    const endedAt = new Date("2026-02-01T12:00:00.000Z");
    endEnrolment(user.id, course.id, endedAt, testDb);

    const reactivated = grantEnrolment(user.id, course.id, testDb);

    expect(reactivated.id).toBe(original.id);
    expect(reactivated.enrolledAt).toBe(original.enrolledAt);
    expect(reactivated.completedAt).toBe(completedAt);
    expect(reactivated.endedAt).toBeNull();

    const rows = testDb
      .select()
      .from(enrollments)
      .where(eq(enrollments.userId, user.id))
      .all();
    expect(rows).toHaveLength(1);
    expect(countActiveEnrolments(course.id, testDb)).toBe(1);
    expect(isActivelyEnrolled(user.id, course.id, testDb)).toBe(true);
  });

  it("returns undefined when ending a non-existent enrolment", () => {
    const testDb = createTestDb();
    const { user, course } = seedBaseData(testDb);

    const result = endEnrolment(
      user.id,
      course.id,
      new Date("2026-02-01T12:00:00.000Z"),
      testDb
    );

    expect(result).toBeUndefined();
  });

  it("returns undefined and preserves endedAt when ending an already-Ended enrolment", () => {
    const testDb = createTestDb();
    const { user, course } = seedBaseData(testDb);

    grantEnrolment(user.id, course.id, testDb);
    const firstEndedAt = new Date("2026-02-01T12:00:00.000Z");
    const firstEnd = endEnrolment(user.id, course.id, firstEndedAt, testDb);
    expect(firstEnd?.endedAt).toBe(firstEndedAt.toISOString());

    const secondEndedAt = new Date("2026-03-01T12:00:00.000Z");
    const secondEnd = endEnrolment(user.id, course.id, secondEndedAt, testDb);
    expect(secondEnd).toBeUndefined();

    const row = testDb
      .select()
      .from(enrollments)
      .where(eq(enrollments.userId, user.id))
      .get();
    expect(row?.endedAt).toBe(firstEndedAt.toISOString());
  });

  it("scopes findActiveEnrolment, endEnrolment, and countActiveEnrolments strictly by user and course", () => {
    const testDb = createTestDb();
    const { user: userA, instructor, category, course: course1 } =
      seedBaseData(testDb);

    const userB = testDb
      .insert(users)
      .values({
        name: "Second Learner",
        email: "second@example.com",
        role: UserRole.Student,
      })
      .returning()
      .get();

    const course2 = testDb
      .insert(courses)
      .values({
        title: "Second Course",
        slug: "second-course",
        description: "Another test course",
        salesCopy: "## Second Course",
        instructorId: instructor.id,
        categoryId: category.id,
        status: CourseStatus.Published,
      })
      .returning()
      .get();

    const aCourse1 = grantEnrolment(userA.id, course1.id, testDb);
    const bCourse1 = grantEnrolment(userB.id, course1.id, testDb);
    const aCourse2 = grantEnrolment(userA.id, course2.id, testDb);

    expect(countActiveEnrolments(course1.id, testDb)).toBe(2);
    expect(countActiveEnrolments(course2.id, testDb)).toBe(1);

    endEnrolment(
      userA.id,
      course1.id,
      new Date("2026-02-10T00:00:00.000Z"),
      testDb
    );

    expect(findActiveEnrolment(userA.id, course1.id, testDb)).toBeUndefined();
    expect(findActiveEnrolment(userB.id, course1.id, testDb)).toEqual(bCourse1);
    expect(findActiveEnrolment(userA.id, course2.id, testDb)).toEqual(aCourse2);
    expect(findActiveEnrolment(userB.id, course2.id, testDb)).toBeUndefined();

    expect(countActiveEnrolments(course1.id, testDb)).toBe(1);
    expect(countActiveEnrolments(course2.id, testDb)).toBe(1);

    const aCourse1Row = testDb
      .select()
      .from(enrollments)
      .where(eq(enrollments.id, aCourse1.id))
      .get();
    expect(aCourse1Row?.endedAt).toBe("2026-02-10T00:00:00.000Z");
  });

  it("accepts a Drizzle transaction handle", () => {
    const testDb = createTestDb();
    const { user, course } = seedBaseData(testDb);

    const enrolment = testDb.transaction((tx) =>
      grantEnrolment(user.id, course.id, tx)
    );

    expect(enrolment.userId).toBe(user.id);
    expect(enrolment.courseId).toBe(course.id);
    expect(enrolment.endedAt).toBeNull();
    expect(isActivelyEnrolled(user.id, course.id, testDb)).toBe(true);
  });
});
