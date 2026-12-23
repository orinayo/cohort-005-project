import { and, count, eq, isNull } from "drizzle-orm";
import { db } from "~/db";
import { enrollments } from "~/db/schema";

export type AppDb =
  | typeof db
  | Parameters<Parameters<typeof db.transaction>[0]>[0];

export type Enrolment = typeof enrollments.$inferSelect;

export function findActiveEnrolment(
  userId: number,
  courseId: number,
  database: AppDb = db
): Enrolment | undefined {
  return database
    .select()
    .from(enrollments)
    .where(
      and(
        eq(enrollments.userId, userId),
        eq(enrollments.courseId, courseId),
        isNull(enrollments.endedAt)
      )
    )
    .get();
}

export function isActivelyEnrolled(
  userId: number,
  courseId: number,
  database: AppDb = db
): boolean {
  return findActiveEnrolment(userId, courseId, database) !== undefined;
}

export function grantEnrolment(
  userId: number,
  courseId: number,
  database: AppDb = db
): Enrolment {
  const existing = database
    .select()
    .from(enrollments)
    .where(
      and(eq(enrollments.userId, userId), eq(enrollments.courseId, courseId))
    )
    .get();

  if (existing) {
    if (existing.endedAt === null) {
      throw new Error("User is already enrolled in this course");
    }

    const reactivated = database
      .update(enrollments)
      .set({ endedAt: null })
      .where(eq(enrollments.id, existing.id))
      .returning()
      .all()[0];

    if (!reactivated) {
      throw new Error("Failed to reactivate enrolment");
    }

    return reactivated;
  }

  return database
    .insert(enrollments)
    .values({ userId, courseId })
    .returning()
    .get();
}

export function endEnrolment(
  userId: number,
  courseId: number,
  now: Date = new Date(),
  database: AppDb = db
): Enrolment | undefined {
  return database
    .update(enrollments)
    .set({ endedAt: now.toISOString() })
    .where(
      and(
        eq(enrollments.userId, userId),
        eq(enrollments.courseId, courseId),
        isNull(enrollments.endedAt)
      )
    )
    .returning()
    .all()[0];
}

export function countActiveEnrolments(
  courseId: number,
  database: AppDb = db
): number {
  const row = database
    .select({ count: count() })
    .from(enrollments)
    .where(
      and(eq(enrollments.courseId, courseId), isNull(enrollments.endedAt))
    )
    .get();

  return row?.count ?? 0;
}
