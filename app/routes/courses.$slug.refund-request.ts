import { data, redirect } from "react-router";
import { z } from "zod";
import type { Route } from "./+types/courses.$slug.refund-request";
import { getCurrentUserId } from "~/lib/session";
import { db } from "~/db";
import { courses, purchases } from "~/db/schema";
import { eq } from "drizzle-orm";
import { parseFormData, parseParams } from "~/lib/validation";
import { createRefundRequest } from "~/lib/refunds.server";

const refundRequestParamsSchema = z.object({
  slug: z.string().min(1),
});

const refundRequestActionSchema = z.object({
  purchaseId: z.coerce.number().int().positive(),
  reason: z
    .string()
    .trim()
    .min(10, "Tell us a little more about why you want a refund.")
    .max(1000, "Please keep your reason under 1000 characters."),
});

export async function action({ params, request }: Route.ActionArgs) {
  const currentUserId = await getCurrentUserId(request);

  if (!currentUserId) {
    throw data("You must be logged in to request a refund.", { status: 401 });
  }

  const { slug } = parseParams(params, refundRequestParamsSchema);
  const course = db
    .select({ id: courses.id })
    .from(courses)
    .where(eq(courses.slug, slug))
    .get();

  if (!course) {
    throw data("Course not found", { status: 404 });
  }

  const formData = await request.formData();
  const parsed = parseFormData(formData, refundRequestActionSchema);

  if (!parsed.success) {
    return data({ errors: parsed.errors }, { status: 400 });
  }

  const purchase = db
    .select({
      id: purchases.id,
      userId: purchases.userId,
      courseId: purchases.courseId,
    })
    .from(purchases)
    .where(eq(purchases.id, parsed.data.purchaseId))
    .get();

  if (purchase) {
    if (purchase.userId !== currentUserId) {
      throw data("Only the buyer of this purchase can request a refund.", {
        status: 403,
      });
    }
    if (purchase.courseId !== course.id) {
      throw data("Purchase does not match this course.", { status: 400 });
    }
  }

  const result = createRefundRequest({
    buyerId: currentUserId,
    purchaseId: parsed.data.purchaseId,
    reason: parsed.data.reason,
  });

  if (!result.ok) {
    throw data(result.message, { status: result.status });
  }

  return redirect("/settings");
}
