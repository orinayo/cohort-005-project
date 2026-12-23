import {
  Link,
  useFetcher,
  redirect,
  data,
  isRouteErrorResponse,
} from "react-router";
import { z } from "zod";
import type { Route } from "./+types/redeem.$code";
import { getCurrentUserId } from "~/lib/session";
import { resolveCountry } from "~/lib/country.server";
import { parseParams, parseFormData } from "~/lib/validation";
import { Card, CardContent } from "~/components/ui/card";
import { Button } from "~/components/ui/button";
import {
  Ticket,
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Globe,
  Clock,
} from "lucide-react";
import { db } from "~/db";
import { purchases, coupons, courses } from "~/db/schema";
import { eq, and, isNull } from "drizzle-orm";
import {
  grantEnrolment,
  isActivelyEnrolled,
  type Enrolment,
} from "~/lib/enrolments.server";
import { isTeamLicenceFrozen } from "~/lib/refunds.server";

function getCourseById(id: number) {
  return db.select().from(courses).where(eq(courses.id, id)).get();
}

function getCouponByCode(code: string) {
  return db.select().from(coupons).where(eq(coupons.code, code)).get();
}

type RedeemResult =
  | { ok: true; enrollment: Enrolment }
  | { ok: false; status: 403 | 404 | 409; error: string };

function redeemCoupon(
  code: string,
  userId: number,
  userCountry: string
): RedeemResult {
  return db.transaction((tx) => {
    const coupon = tx
      .select()
      .from(coupons)
      .where(eq(coupons.code, code))
      .get();

    if (!coupon) {
      return { ok: false, status: 404, error: "Seat not found." };
    }

    if (coupon.endedAt !== null) {
      return {
        ok: false,
        status: 409,
        error: "This seat is no longer valid.",
      };
    }

    if (isTeamLicenceFrozen(coupon.purchaseId, tx)) {
      return {
        ok: false,
        status: 409,
        error: "This seat can't be claimed right now.",
      };
    }

    if (coupon.redeemedByUserId !== null) {
      return {
        ok: false,
        status: 409,
        error: "This seat has already been claimed.",
      };
    }

    if (isActivelyEnrolled(userId, coupon.courseId, tx)) {
      return {
        ok: false,
        status: 409,
        error: "You are already enrolled in this course.",
      };
    }

    const purchase = tx
      .select()
      .from(purchases)
      .where(eq(purchases.id, coupon.purchaseId))
      .get();

    if (purchase?.country && purchase.country !== userCountry) {
      return {
        ok: false,
        status: 403,
        error:
          "This coupon can only be redeemed from the same country as the purchaser.",
      };
    }

    const claimed = tx
      .update(coupons)
      .set({
        redeemedByUserId: userId,
        redeemedAt: new Date().toISOString(),
      })
      .where(
        and(
          eq(coupons.id, coupon.id),
          isNull(coupons.redeemedByUserId),
          isNull(coupons.endedAt)
        )
      )
      .returning()
      .all()[0];

    if (!claimed) {
      return {
        ok: false,
        status: 409,
        error: "This seat is no longer available.",
      };
    }

    const enrollment = grantEnrolment(userId, coupon.courseId, tx);

    return { ok: true, enrollment };
  });
}

const redeemParamsSchema = z.object({
  code: z.string().min(1),
});

const redeemActionSchema = z.object({
  intent: z.literal("confirm-redeem"),
});

export function meta({ loaderData }: Route.MetaArgs) {
  const title = loaderData?.course?.title ?? "Redeem Coupon";
  return [
    { title: `Redeem: ${title} — Cadence` },
    { name: "description", content: `Redeem your coupon for ${title}` },
  ];
}

export async function loader({ params, request }: Route.LoaderArgs) {
  const { code } = parseParams(params, redeemParamsSchema);

  const coupon = getCouponByCode(code);
  if (!coupon) {
    throw data("Seat not found.", { status: 404 });
  }

  const currentUserId = await getCurrentUserId(request);
  if (!currentUserId) {
    throw redirect(
      `/login?redirectTo=${encodeURIComponent(`/redeem/${code}`)}`
    );
  }

  const course = getCourseById(coupon.courseId);
  if (!course) {
    throw data("Course not found.", { status: 404 });
  }

  const seatEnded = coupon.endedAt !== null;
  const licenceFrozen = !seatEnded && isTeamLicenceFrozen(coupon.purchaseId);
  const alreadyRedeemed = coupon.redeemedByUserId !== null;
  const alreadyEnrolled = isActivelyEnrolled(currentUserId, coupon.courseId);

  // Check country mismatch upfront only when nothing else blocks claiming
  let countryMismatch = false;
  if (!seatEnded && !licenceFrozen && !alreadyRedeemed && !alreadyEnrolled) {
    const userCountry = await resolveCountry(request);
    const purchase = db
      .select()
      .from(purchases)
      .where(eq(purchases.id, coupon.purchaseId))
      .get();
    if (purchase?.country && purchase.country !== (userCountry ?? "")) {
      countryMismatch = true;
    }
  }

  return {
    course: { id: course.id, title: course.title, slug: course.slug },
    code,
    seatEnded,
    licenceFrozen,
    alreadyRedeemed,
    alreadyEnrolled,
    countryMismatch,
  };
}

export async function action({ params, request }: Route.ActionArgs) {
  const { code } = parseParams(params, redeemParamsSchema);

  const currentUserId = await getCurrentUserId(request);
  if (!currentUserId) {
    throw data("You must be logged in.", { status: 401 });
  }

  const formData = await request.formData();
  const parsed = parseFormData(formData, redeemActionSchema);

  if (!parsed.success) {
    throw data("Invalid action.", { status: 400 });
  }

  const userCountry = await resolveCountry(request);
  const result = redeemCoupon(code, currentUserId, userCountry ?? "");

  if (!result.ok) {
    throw data(result.error, { status: result.status });
  }

  const course = getCourseById(result.enrollment.courseId);
  if (!course) {
    throw redirect("/courses");
  }

  throw redirect(`/courses/${course.slug}/welcome`);
}

export default function Redeem({ loaderData }: Route.ComponentProps) {
  const {
    course,
    code,
    seatEnded,
    licenceFrozen,
    alreadyRedeemed,
    alreadyEnrolled,
    countryMismatch,
  } = loaderData;
  const fetcher = useFetcher();
  const isSubmitting = fetcher.state !== "idle";

  return (
    <div className="mx-auto max-w-2xl p-6 lg:p-8">
      <h1 className="mb-2 text-2xl font-bold">Redeem Coupon</h1>
      <p className="mb-8 text-muted-foreground">
        You&apos;ve been invited to enroll in a course.
      </p>

      <Card>
        <CardContent className="p-8 text-center">
          <div className="mb-4 inline-flex size-16 items-center justify-center rounded-full bg-primary/10">
            <Ticket className="size-8 text-primary" />
          </div>

          <h2 className="mb-2 text-xl font-semibold">{course.title}</h2>
          <p className="mb-6 text-sm text-muted-foreground">
            Coupon code:{" "}
            <code className="rounded bg-muted px-2 py-0.5">{code}</code>
          </p>

          {seatEnded ? (
            <div className="rounded-lg bg-destructive/10 p-4">
              <div className="flex items-center justify-center gap-2 text-destructive">
                <AlertCircle className="size-5" />
                <span className="font-medium">
                  This seat is no longer valid
                </span>
              </div>
              <p className="mt-2 text-sm text-muted-foreground">
                The Team Licence for this seat has been refunded, so this seat
                can no longer be claimed.
              </p>
            </div>
          ) : licenceFrozen ? (
            <div className="rounded-lg bg-amber-50 p-4 dark:bg-amber-900/20">
              <div className="flex items-center justify-center gap-2 text-amber-700 dark:text-amber-400">
                <Clock className="size-5" />
                <span className="font-medium">
                  This seat can&apos;t be claimed right now
                </span>
              </div>
              <p className="mt-2 text-sm text-muted-foreground">
                There is currently an open refund request on this Team Licence.
                Please check back later or contact your Team Manager.
              </p>
            </div>
          ) : alreadyRedeemed ? (
            <div className="rounded-lg bg-destructive/10 p-4">
              <div className="flex items-center justify-center gap-2 text-destructive">
                <AlertCircle className="size-5" />
                <span className="font-medium">
                  This coupon has already been used
                </span>
              </div>
              <p className="mt-2 text-sm text-muted-foreground">
                Someone has already claimed this seat. Please ask the person who
                shared this link for a new coupon.
              </p>
            </div>
          ) : alreadyEnrolled ? (
            <div className="rounded-lg bg-green-50 p-4 dark:bg-green-900/20">
              <div className="flex items-center justify-center gap-2 text-green-700 dark:text-green-400">
                <CheckCircle2 className="size-5" />
                <span className="font-medium">
                  You&apos;re already enrolled
                </span>
              </div>
              <p className="mt-2 text-sm text-muted-foreground">
                You already have access to this course. The coupon has not been
                used, so it can still be shared with someone else.
              </p>
              <Link to={`/courses/${course.slug}`}>
                <Button className="mt-4" size="lg">
                  Go to Course
                </Button>
              </Link>
            </div>
          ) : countryMismatch ? (
            <div className="rounded-lg bg-amber-50 p-4 dark:bg-amber-900/20">
              <div className="flex items-center justify-center gap-2 text-amber-700 dark:text-amber-400">
                <Globe className="size-5" />
                <span className="font-medium">Region restriction</span>
              </div>
              <p className="mt-2 text-sm text-muted-foreground">
                This coupon can only be redeemed from the same country as the
                person who purchased it. Your location doesn&apos;t match the
                purchaser&apos;s country.
              </p>
            </div>
          ) : (
            <fetcher.Form method="post">
              <input type="hidden" name="intent" value="confirm-redeem" />
              <Button
                size="lg"
                className="w-full max-w-sm"
                disabled={isSubmitting}
              >
                {isSubmitting ? "Enrolling..." : "Enroll Now"}
              </Button>
            </fetcher.Form>
          )}

          <div className="mt-6">
            <Link
              to={`/courses/${course.slug}`}
              className="text-sm text-muted-foreground hover:text-foreground"
            >
              View course details
            </Link>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  let title = "Something went wrong";
  let message = "An unexpected error occurred.";

  if (isRouteErrorResponse(error)) {
    if (error.status === 401) {
      title = "Sign in required";
      message =
        typeof error.data === "string"
          ? error.data
          : "Please select a user from the DevUI panel.";
    } else if (error.status === 403) {
      title = "Cannot claim seat";
      message =
        typeof error.data === "string"
          ? error.data
          : "You cannot claim this seat.";
    } else if (error.status === 404) {
      title = "Seat not found";
      message =
        typeof error.data === "string" ? error.data : "Seat not found.";
    } else if (error.status === 409) {
      title = "Seat unavailable";
      message =
        typeof error.data === "string"
          ? error.data
          : "This seat cannot be claimed.";
    } else {
      title = `Error ${error.status}`;
      message = typeof error.data === "string" ? error.data : error.statusText;
    }
  }

  return (
    <div className="flex min-h-[50vh] items-center justify-center p-6">
      <div className="text-center">
        <AlertTriangle className="mx-auto mb-4 size-12 text-muted-foreground" />
        <h1 className="mb-2 text-2xl font-bold">{title}</h1>
        <p className="mb-6 text-muted-foreground">{message}</p>
        <div className="flex items-center justify-center gap-3">
          <Link to="/">
            <Button>Go Home</Button>
          </Link>
          <Link to="/courses">
            <Button variant="outline">Browse Courses</Button>
          </Link>
        </div>
      </div>
    </div>
  );
}
