import { useEffect, useRef, useState } from "react";
import {
  data,
  isRouteErrorResponse,
  Link,
  useFetcher,
  type FetcherWithComponents,
} from "react-router";
import { and, count, countDistinct, eq, inArray } from "drizzle-orm";
import { toast } from "sonner";
import { z } from "zod";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  RotateCcw,
} from "lucide-react";
import type { Route } from "./+types/admin.refund-requests";
import { db } from "~/db";
import {
  coupons,
  courses,
  lessonProgress,
  LessonProgressStatus,
  lessons,
  modules,
  purchases,
  PurchaseType,
  refundRequests,
  RefundRequestStatus,
  refunds,
  RefundStatus,
  UserRole,
  users,
} from "~/db/schema";
import { getCurrentUserId } from "~/lib/session";
import { parseFormData } from "~/lib/validation";
import { formatPrice } from "~/lib/utils";
import {
  approveRefundRequest,
  calculateRefundableAmount,
  declineRefundRequest,
  evaluateEligibility,
  type RefundEligibilityChecklist,
} from "~/lib/refunds.server";
import { Button } from "~/components/ui/button";
import { Card, CardContent, CardHeader } from "~/components/ui/card";
import { Label } from "~/components/ui/label";
import { Skeleton } from "~/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "~/components/ui/tabs";
import { Textarea } from "~/components/ui/textarea";

const refundRequestActionSchema = z.discriminatedUnion("intent", [
  z.object({
    intent: z.literal("approve"),
    refundRequestId: z.coerce.number().int().positive(),
  }),
  z.object({
    intent: z.literal("decline"),
    refundRequestId: z.coerce.number().int().positive(),
    declineNote: z
      .string()
      .trim()
      .max(1000, "Please keep the note under 1000 characters.")
      .optional(),
  }),
]);

type ActionData =
  | {
      ok: true;
      decision: "approved" | "declined";
      refundRequestId: number;
    }
  | {
      errors: Record<string, string>;
    };

interface OpenRefundRequestBase {
  id: number;
  buyerName: string;
  buyerEmail: string;
  courseTitle: string;
  courseSlug: string;
  reason: string;
  requestedAt: string;
  refundableAmount: number;
}

type OpenRefundRequestItem =
  | (OpenRefundRequestBase & {
      purchaseType: PurchaseType.Individual;
      eligibility: Extract<
        RefundEligibilityChecklist,
        { purchaseType: PurchaseType.Individual }
      >;
      completedLessons: number;
      totalLessons: number;
    })
  | (OpenRefundRequestBase & {
      purchaseType: PurchaseType.TeamLicence;
      eligibility: Extract<
        RefundEligibilityChecklist,
        { purchaseType: PurchaseType.TeamLicence }
      >;
      totalSeats: number;
    });

interface DecidedRefundRequestItem {
  id: number;
  purchaseType: PurchaseType;
  buyerName: string;
  buyerEmail: string;
  courseTitle: string;
  courseSlug: string;
  status: RefundRequestStatus.Approved | RefundRequestStatus.Declined;
  reason: string;
  declineNote: string | null;
  requestedAt: string;
  resolvedAt: string | null;
  resolverName: string | null;
  refundableAmount: number;
  refundAmount: number | null;
  refundStatus: RefundStatus | null;
}

async function requirePlatformAdmin(request: Request) {
  const currentUserId = await getCurrentUserId(request);

  if (!currentUserId) {
    throw data(
      "Select a user from the DevUI panel to review refund requests.",
      { status: 401 }
    );
  }

  const user = db
    .select()
    .from(users)
    .where(eq(users.id, currentUserId))
    .get();

  if (!user || user.role !== UserRole.Admin) {
    throw data("Only Platform Admins can access this page.", { status: 403 });
  }

  return user;
}

export function meta() {
  return [
    { title: "Refund Requests — Cadence" },
    {
      name: "description",
      content: "Review and decide Buyer Refund Requests.",
    },
  ];
}

export async function loader({ request }: Route.LoaderArgs) {
  await requirePlatformAdmin(request);

  const rows = db
    .select({
      id: refundRequests.id,
      purchaseId: refundRequests.purchaseId,
      status: refundRequests.status,
      reason: refundRequests.reason,
      declineNote: refundRequests.declineNote,
      requestedAt: refundRequests.requestedAt,
      resolvedAt: refundRequests.resolvedAt,
      resolvedByUserId: refundRequests.resolvedByUserId,
      purchaseType: purchases.type,
      purchaseAmountPaid: purchases.amountPaid,
      purchaseCountry: purchases.country,
      buyerId: purchases.userId,
      buyerName: users.name,
      buyerEmail: users.email,
      courseId: courses.id,
      courseTitle: courses.title,
      courseSlug: courses.slug,
      coursePrice: courses.price,
      refundAmount: refunds.amount,
      refundStatus: refunds.status,
    })
    .from(refundRequests)
    .innerJoin(purchases, eq(refundRequests.purchaseId, purchases.id))
    .innerJoin(courses, eq(purchases.courseId, courses.id))
    .innerJoin(users, eq(purchases.userId, users.id))
    .leftJoin(refunds, eq(refunds.refundRequestId, refundRequests.id))
    .all();

  const openRows = rows
    .filter((row) => row.status === RefundRequestStatus.Open)
    .sort((a, b) => {
      const dateCmp = a.requestedAt.localeCompare(b.requestedAt);
      return dateCmp !== 0 ? dateCmp : a.id - b.id;
    });

  const decidedRows = rows
    .filter((row) => row.status !== RefundRequestStatus.Open)
    .sort((a, b) => {
      const aResolved = a.resolvedAt ?? "";
      const bResolved = b.resolvedAt ?? "";
      const dateCmp = bResolved.localeCompare(aResolved);
      return dateCmp !== 0 ? dateCmp : b.id - a.id;
    });

  const resolverIds = Array.from(
    new Set(
      decidedRows
        .map((row) => row.resolvedByUserId)
        .filter((id): id is number => id !== null)
    )
  );

  const resolverNameById = new Map<number, string>();
  if (resolverIds.length > 0) {
    const resolverRows = db
      .select({ id: users.id, name: users.name })
      .from(users)
      .where(inArray(users.id, resolverIds))
      .all();

    for (const resolver of resolverRows) {
      resolverNameById.set(resolver.id, resolver.name);
    }
  }

  const openTeamLicencePurchaseIds = Array.from(
    new Set(
      openRows
        .filter((row) => row.purchaseType === PurchaseType.TeamLicence)
        .map((row) => row.purchaseId)
    )
  );

  const totalSeatsByPurchaseId = new Map<number, number>();
  if (openTeamLicencePurchaseIds.length > 0) {
    const seatRows = db
      .select({
        purchaseId: coupons.purchaseId,
        totalSeats: count(),
      })
      .from(coupons)
      .where(inArray(coupons.purchaseId, openTeamLicencePurchaseIds))
      .groupBy(coupons.purchaseId)
      .all();

    for (const seatRow of seatRows) {
      totalSeatsByPurchaseId.set(seatRow.purchaseId, seatRow.totalSeats);
    }
  }

  const openIndividualRows = openRows.filter(
    (row) => row.purchaseType === PurchaseType.Individual
  );
  const openIndividualCourseIds = Array.from(
    new Set(openIndividualRows.map((row) => row.courseId))
  );
  const openIndividualBuyerIds = Array.from(
    new Set(openIndividualRows.map((row) => row.buyerId))
  );

  const totalLessonsByCourseId = new Map<number, number>();
  const completedLessonsByUserCourse = new Map<string, number>();

  if (openIndividualCourseIds.length > 0) {
    const totalLessonRows = db
      .select({
        courseId: modules.courseId,
        total: count(),
      })
      .from(lessons)
      .innerJoin(modules, eq(lessons.moduleId, modules.id))
      .where(inArray(modules.courseId, openIndividualCourseIds))
      .groupBy(modules.courseId)
      .all();

    for (const lessonRow of totalLessonRows) {
      totalLessonsByCourseId.set(lessonRow.courseId, lessonRow.total);
    }

    const completedLessonRows = db
      .select({
        userId: lessonProgress.userId,
        courseId: modules.courseId,
        completed: countDistinct(lessonProgress.lessonId),
      })
      .from(lessonProgress)
      .innerJoin(lessons, eq(lessonProgress.lessonId, lessons.id))
      .innerJoin(modules, eq(lessons.moduleId, modules.id))
      .where(
        and(
          inArray(lessonProgress.userId, openIndividualBuyerIds),
          inArray(modules.courseId, openIndividualCourseIds),
          eq(lessonProgress.status, LessonProgressStatus.Completed)
        )
      )
      .groupBy(lessonProgress.userId, modules.courseId)
      .all();

    for (const completedRow of completedLessonRows) {
      completedLessonsByUserCourse.set(
        `${completedRow.userId}:${completedRow.courseId}`,
        completedRow.completed
      );
    }
  }

  const openRequests: OpenRefundRequestItem[] = [];
  for (const row of openRows) {
    const eligibility = evaluateEligibility(row.id);
    if (!eligibility) continue;

    const refundableAmount = calculateRefundableAmount(
      {
        type: row.purchaseType,
        amountPaid: row.purchaseAmountPaid,
        country: row.purchaseCountry,
      },
      { price: row.coursePrice }
    );

    const base: OpenRefundRequestBase = {
      id: row.id,
      buyerName: row.buyerName,
      buyerEmail: row.buyerEmail,
      courseTitle: row.courseTitle,
      courseSlug: row.courseSlug,
      reason: row.reason,
      requestedAt: row.requestedAt,
      refundableAmount,
    };

    if (eligibility.purchaseType === PurchaseType.Individual) {
      const totalLessons = totalLessonsByCourseId.get(row.courseId) ?? 0;
      const completedLessons =
        totalLessons === 0
          ? 0
          : (completedLessonsByUserCourse.get(
              `${row.buyerId}:${row.courseId}`
            ) ?? 0);

      openRequests.push({
        ...base,
        purchaseType: PurchaseType.Individual,
        eligibility,
        completedLessons,
        totalLessons,
      });
    } else {
      openRequests.push({
        ...base,
        purchaseType: PurchaseType.TeamLicence,
        eligibility,
        totalSeats: totalSeatsByPurchaseId.get(row.purchaseId) ?? 0,
      });
    }
  }

  const decidedRequests: DecidedRefundRequestItem[] = [];
  for (const row of decidedRows) {
    if (row.status === RefundRequestStatus.Open) continue;

    const refundableAmount = calculateRefundableAmount(
      {
        type: row.purchaseType,
        amountPaid: row.purchaseAmountPaid,
        country: row.purchaseCountry,
      },
      { price: row.coursePrice }
    );

    decidedRequests.push({
      id: row.id,
      purchaseType: row.purchaseType,
      buyerName: row.buyerName,
      buyerEmail: row.buyerEmail,
      courseTitle: row.courseTitle,
      courseSlug: row.courseSlug,
      status: row.status,
      reason: row.reason,
      declineNote: row.declineNote,
      requestedAt: row.requestedAt,
      resolvedAt: row.resolvedAt,
      resolverName:
        row.resolvedByUserId !== null
          ? (resolverNameById.get(row.resolvedByUserId) ?? null)
          : null,
      refundableAmount,
      refundAmount: row.refundAmount,
      refundStatus: row.refundStatus,
    });
  }

  return { openRequests, decidedRequests };
}

export async function action({ request }: Route.ActionArgs) {
  const platformAdmin = await requirePlatformAdmin(request);

  const formData = await request.formData();
  const parsed = parseFormData(formData, refundRequestActionSchema);

  if (!parsed.success) {
    return data({ errors: parsed.errors }, { status: 400 });
  }

  if (parsed.data.intent === "approve") {
    const result = approveRefundRequest({
      refundRequestId: parsed.data.refundRequestId,
      platformAdminId: platformAdmin.id,
    });

    if (!result.ok) {
      throw data(result.message, { status: result.status });
    }

    return {
      ok: true as const,
      decision: "approved" as const,
      refundRequestId: parsed.data.refundRequestId,
    };
  }

  const result = declineRefundRequest({
    refundRequestId: parsed.data.refundRequestId,
    platformAdminId: platformAdmin.id,
    declineNote: parsed.data.declineNote,
  });

  if (!result.ok) {
    throw data(result.message, { status: result.status });
  }

  return {
    ok: true as const,
    decision: "declined" as const,
    refundRequestId: parsed.data.refundRequestId,
  };
}

function purchaseTypeLabel(type: PurchaseType): string {
  return type === PurchaseType.TeamLicence
    ? "Team Licence"
    : "Individual Purchase";
}

function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

function formatWatchTime(seconds: number): string {
  if (seconds <= 0) return "0m";

  const totalMinutes = Math.floor(seconds / 60);
  if (totalMinutes === 0) return "< 1m";

  if (totalMinutes < 60) {
    return `${totalMinutes}m`;
  }

  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
}

function refundStatusLabel(status: RefundStatus): string {
  switch (status) {
    case RefundStatus.Processing:
      return "Refund: Processing";
    case RefundStatus.Issued:
      return "Refund: Issued";
    case RefundStatus.Failed:
      return "Refund: Failed";
  }
}

function refundStatusBadgeClass(status: RefundStatus): string {
  switch (status) {
    case RefundStatus.Processing:
      return "bg-blue-100 text-blue-800 dark:bg-blue-900/30 dark:text-blue-300";
    case RefundStatus.Issued:
      return "bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-300";
    case RefundStatus.Failed:
      return "bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-300";
  }
}

function ChecklistRow({
  passed,
  label,
}: {
  passed: boolean;
  label: string;
}) {
  return (
    <li className="flex items-center gap-2 text-sm">
      {passed ? (
        <CheckCircle2 className="size-4 shrink-0 text-green-600 dark:text-green-400" />
      ) : (
        <AlertTriangle className="size-4 shrink-0 text-amber-600 dark:text-amber-400" />
      )}
      <span
        className={
          passed
            ? "text-foreground"
            : "font-medium text-amber-800 dark:text-amber-300"
        }
      >
        {label}
      </span>
    </li>
  );
}

function OpenRefundRequestCard({
  req,
  fetcher,
  lastSubmittedRequestId,
  onSubmitStart,
}: {
  req: OpenRefundRequestItem;
  fetcher: FetcherWithComponents<ActionData>;
  lastSubmittedRequestId: number | null;
  onSubmitStart: (refundRequestId: number) => void;
}) {
  const [isDeclining, setIsDeclining] = useState(false);
  const [declineError, setDeclineError] = useState<string | null>(null);

  const isAnySubmitting = fetcher.state !== "idle";
  const pendingRequestId = Number(fetcher.formData?.get("refundRequestId"));
  const isThisCardSubmitting = isAnySubmitting && pendingRequestId === req.id;
  const pendingIntent = isThisCardSubmitting
    ? fetcher.formData?.get("intent")
    : null;
  const isApproving = pendingIntent === "approve";
  const isSubmittingDecline = pendingIntent === "decline";

  useEffect(() => {
    if (
      lastSubmittedRequestId === req.id &&
      fetcher.data &&
      "errors" in fetcher.data
    ) {
      setDeclineError(fetcher.data.errors.declineNote ?? null);
    }
  }, [fetcher.data, lastSubmittedRequestId, req.id]);

  function handleOpenDecline() {
    setDeclineError(null);
    setIsDeclining(true);
  }

  function handleCancelDecline() {
    setDeclineError(null);
    setIsDeclining(false);
  }

  const elapsedDays = req.eligibility.daysSincePurchase;

  return (
    <Card>
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <Link
                to={`/courses/${req.courseSlug}`}
                className="text-lg font-semibold hover:underline"
              >
                {req.courseTitle}
              </Link>
              <span className="inline-flex items-center rounded-full bg-muted px-2.5 py-0.5 text-xs font-medium text-muted-foreground">
                {purchaseTypeLabel(req.purchaseType)}
              </span>
              {req.purchaseType === PurchaseType.TeamLicence && (
                <span className="inline-flex items-center rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-medium text-amber-800 dark:bg-amber-900/30 dark:text-amber-300">
                  Frozen
                </span>
              )}
            </div>
            <p className="text-sm text-muted-foreground">
              Buyer:{" "}
              <span className="font-medium text-foreground">
                {req.buyerName}
              </span>{" "}
              ({req.buyerEmail})
            </p>
            <p className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              <Clock className="size-3.5" />
              <span>
                {elapsedDays} {elapsedDays === 1 ? "day" : "days"} since
                purchase
              </span>
              <span>·</span>
              <span>Requested {formatDate(req.requestedAt)}</span>
            </p>
          </div>
          <div className="text-right">
            <p className="text-xl font-bold">
              {formatPrice(req.refundableAmount)}
            </p>
            <p className="text-xs text-muted-foreground">Refundable amount</p>
          </div>
        </div>
      </CardHeader>

      <CardContent className="space-y-4">
        <div className="rounded-md border bg-muted/40 p-3">
          <p className="text-xs font-medium text-muted-foreground">
            Buyer&apos;s reason
          </p>
          <p className="mt-1 whitespace-pre-wrap text-sm">{req.reason}</p>
        </div>

        <div className="grid gap-4 md:grid-cols-2">
          <div className="rounded-md border p-3">
            <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
              {req.purchaseType === PurchaseType.Individual
                ? "Watch Time & Enrolment"
                : "Team Licence Seats"}
            </p>
            {req.purchaseType === PurchaseType.Individual ? (
              <div className="mt-2 space-y-1 text-sm">
                <p>
                  <span className="font-medium">Watch Time:</span>{" "}
                  {formatWatchTime(req.eligibility.watchTimeSeconds)} / 2h limit
                </p>
                <p className="text-muted-foreground">
                  {req.completedLessons} of {req.totalLessons}{" "}
                  {req.totalLessons === 1 ? "lesson" : "lessons"} completed
                </p>
              </div>
            ) : (
              <div className="mt-2 space-y-1 text-sm">
                <p>
                  <span className="font-medium">
                    {req.eligibility.claimedSeatsCount} of {req.totalSeats}{" "}
                    {req.totalSeats === 1 ? "seat" : "seats"} claimed
                  </span>
                </p>
                <p className="text-xs text-muted-foreground">
                  This Team Licence is currently Frozen while this Refund
                  Request is Open.
                </p>
              </div>
            )}
          </div>

          <div className="rounded-md border p-3">
            <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
              Eligibility checklist
            </p>
            <ul className="mt-2 space-y-1.5">
              <ChecklistRow
                passed={req.eligibility.withinRefundWindow}
                label={
                  req.eligibility.withinRefundWindow
                    ? "Within 14-day refund window (as of request date)"
                    : "Outside 14-day refund window (as of request date)"
                }
              />
              {req.eligibility.purchaseType === PurchaseType.Individual ? (
                <ChecklistRow
                  passed={req.eligibility.underUsageLimit}
                  label={
                    req.eligibility.underUsageLimit
                      ? "Watch Time under 2 hours (as of now)"
                      : "Watch Time reached 2-hour limit since request"
                  }
                />
              ) : (
                <ChecklistRow
                  passed={req.eligibility.noClaimedSeats}
                  label={
                    req.eligibility.noClaimedSeats
                      ? "No seats claimed (as of now)"
                      : `${req.eligibility.claimedSeatsCount} ${
                          req.eligibility.claimedSeatsCount === 1
                            ? "seat"
                            : "seats"
                        } claimed`
                  }
                />
              )}
            </ul>
          </div>
        </div>

        <div className="border-t pt-4">
          <div className="flex flex-wrap items-center gap-2">
            <fetcher.Form
              method="post"
              onSubmit={() => {
                setDeclineError(null);
                onSubmitStart(req.id);
              }}
            >
              <input type="hidden" name="intent" value="approve" />
              <input type="hidden" name="refundRequestId" value={req.id} />
              <Button type="submit" disabled={isAnySubmitting}>
                {isApproving ? "Approving..." : "Approve"}
              </Button>
            </fetcher.Form>

            {!isDeclining && (
              <Button
                type="button"
                variant="outline"
                disabled={isAnySubmitting}
                onClick={handleOpenDecline}
              >
                Decline
              </Button>
            )}
          </div>

          {isDeclining && (
            <fetcher.Form
              method="post"
              onSubmit={() => {
                setDeclineError(null);
                onSubmitStart(req.id);
              }}
              className="mt-4 space-y-3 rounded-md border bg-muted/30 p-4"
            >
              <input type="hidden" name="intent" value="decline" />
              <input type="hidden" name="refundRequestId" value={req.id} />
              <div className="space-y-1.5">
                <Label htmlFor={`decline-note-${req.id}`}>
                  Note for the Buyer (optional)
                </Label>
                <Textarea
                  id={`decline-note-${req.id}`}
                  name="declineNote"
                  rows={3}
                  maxLength={1000}
                  disabled={isAnySubmitting}
                  placeholder="Optional note included in the Buyer's email..."
                  aria-invalid={Boolean(declineError)}
                  onChange={() => {
                    if (declineError) setDeclineError(null);
                  }}
                />
                {declineError && (
                  <p className="text-xs text-destructive">{declineError}</p>
                )}
              </div>
              <div className="flex items-center gap-2">
                <Button
                  type="submit"
                  variant="destructive"
                  size="sm"
                  disabled={isAnySubmitting}
                >
                  {isSubmittingDecline ? "Declining..." : "Confirm Decline"}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={isAnySubmitting}
                  onClick={handleCancelDecline}
                >
                  Cancel
                </Button>
              </div>
            </fetcher.Form>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

function DecidedRefundRequestCard({ req }: { req: DecidedRefundRequestItem }) {
  const isApproved = req.status === RefundRequestStatus.Approved;

  return (
    <Card>
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <Link
                to={`/courses/${req.courseSlug}`}
                className="text-lg font-semibold hover:underline"
              >
                {req.courseTitle}
              </Link>
              <span className="inline-flex items-center rounded-full bg-muted px-2.5 py-0.5 text-xs font-medium text-muted-foreground">
                {purchaseTypeLabel(req.purchaseType)}
              </span>
            </div>
            <p className="text-sm text-muted-foreground">
              Buyer:{" "}
              <span className="font-medium text-foreground">
                {req.buyerName}
              </span>{" "}
              ({req.buyerEmail})
            </p>
          </div>

          <div className="flex flex-col items-end gap-1.5">
            <div className="flex flex-wrap items-center justify-end gap-2">
              <span
                className={
                  isApproved
                    ? "inline-flex items-center rounded-full bg-green-100 px-2.5 py-0.5 text-xs font-medium text-green-800 dark:bg-green-900/30 dark:text-green-300"
                    : "inline-flex items-center rounded-full bg-red-100 px-2.5 py-0.5 text-xs font-medium text-red-800 dark:bg-red-900/30 dark:text-red-300"
                }
              >
                {isApproved ? "Approved" : "Declined"}
              </span>
              {isApproved && req.refundStatus && (
                <span
                  className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium ${refundStatusBadgeClass(req.refundStatus)}`}
                >
                  {refundStatusLabel(req.refundStatus)}
                </span>
              )}
            </div>
            {isApproved && (
              <p className="text-base font-semibold">
                {formatPrice(req.refundAmount ?? req.refundableAmount)}
              </p>
            )}
          </div>
        </div>
      </CardHeader>

      <CardContent className="space-y-3">
        <div className="rounded-md border bg-muted/40 p-3">
          <p className="text-xs font-medium text-muted-foreground">
            Buyer&apos;s reason
          </p>
          <p className="mt-1 whitespace-pre-wrap text-sm">{req.reason}</p>
        </div>

        {req.declineNote && (
          <div className="rounded-md border bg-muted/30 p-3">
            <p className="text-xs font-medium text-muted-foreground">
              Decline note sent to Buyer
            </p>
            <p className="mt-1 whitespace-pre-wrap text-sm">
              {req.declineNote}
            </p>
          </div>
        )}

        <p className="text-xs text-muted-foreground">
          Decided by {req.resolverName ?? "a Platform Admin"}
          {req.resolvedAt ? ` on ${formatDate(req.resolvedAt)}` : ""} ·
          Requested {formatDate(req.requestedAt)}
        </p>
      </CardContent>
    </Card>
  );
}

export function HydrateFallback() {
  return (
    <div className="mx-auto max-w-5xl p-6 lg:p-8">
      <Skeleton className="mb-6 h-4 w-40" />
      <div className="mb-8">
        <Skeleton className="h-9 w-56" />
        <Skeleton className="mt-2 h-5 w-80" />
      </div>
      <Skeleton className="mb-6 h-9 w-56" />
      <div className="space-y-4">
        <Skeleton className="h-56 w-full rounded-xl" />
        <Skeleton className="h-56 w-full rounded-xl" />
      </div>
    </div>
  );
}

export default function AdminRefundRequests({
  loaderData,
}: Route.ComponentProps) {
  const { openRequests, decidedRequests } = loaderData;
  const fetcher = useFetcher<ActionData>();
  const [lastSubmittedRequestId, setLastSubmittedRequestId] = useState<
    number | null
  >(null);
  const lastHandledDataRef = useRef<ActionData | undefined>(undefined);

  useEffect(() => {
    if (!fetcher.data || fetcher.data === lastHandledDataRef.current) return;
    lastHandledDataRef.current = fetcher.data;

    if ("ok" in fetcher.data && fetcher.data.ok) {
      toast.success(
        fetcher.data.decision === "approved"
          ? "Refund Request approved."
          : "Refund Request declined."
      );
    } else if ("errors" in fetcher.data) {
      const firstError = Object.values(fetcher.data.errors)[0];
      if (firstError) {
        toast.error(firstError);
      }
    }
  }, [fetcher.data]);

  return (
    <div className="mx-auto max-w-5xl p-6 lg:p-8">
      <nav className="mb-6 text-sm text-muted-foreground">
        <Link to="/" className="hover:text-foreground">
          Home
        </Link>
        <span className="mx-2">/</span>
        <span className="text-foreground">Refund Requests</span>
      </nav>

      <div className="mb-8">
        <h1 className="text-3xl font-bold">Refund Requests</h1>
        <p className="mt-1 text-muted-foreground">
          Review Open Refund Requests from Buyers and check eligibility before
          deciding.
        </p>
      </div>

      <Tabs defaultValue="open" className="gap-6">
        <TabsList>
          <TabsTrigger value="open">Open ({openRequests.length})</TabsTrigger>
          <TabsTrigger value="decided">
            Decided ({decidedRequests.length})
          </TabsTrigger>
        </TabsList>

        <TabsContent value="open">
          {openRequests.length === 0 ? (
            <Card>
              <CardContent className="py-10 text-center">
                <RotateCcw className="mx-auto mb-3 size-8 text-muted-foreground/50" />
                <p className="font-medium">No Open Refund Requests</p>
                <p className="mt-1 text-sm text-muted-foreground">
                  When a Buyer submits a Refund Request, it will appear here for
                  review.
                </p>
              </CardContent>
            </Card>
          ) : (
            <div className="space-y-4">
              {openRequests.map((req) => (
                <OpenRefundRequestCard
                  key={req.id}
                  req={req}
                  fetcher={fetcher}
                  lastSubmittedRequestId={lastSubmittedRequestId}
                  onSubmitStart={setLastSubmittedRequestId}
                />
              ))}
            </div>
          )}
        </TabsContent>

        <TabsContent value="decided">
          {decidedRequests.length === 0 ? (
            <Card>
              <CardContent className="py-10 text-center">
                <RotateCcw className="mx-auto mb-3 size-8 text-muted-foreground/50" />
                <p className="font-medium">No Decided Refund Requests yet</p>
                <p className="mt-1 text-sm text-muted-foreground">
                  Approved and Declined Refund Requests will appear here.
                </p>
              </CardContent>
            </Card>
          ) : (
            <div className="space-y-4">
              {decidedRequests.map((req) => (
                <DecidedRefundRequestCard key={req.id} req={req} />
              ))}
            </div>
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}

export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  let title = "Something went wrong";
  let message =
    "An unexpected error occurred while loading Refund Requests.";
  let showBackToRefundRequests = true;

  if (isRouteErrorResponse(error)) {
    if (error.status === 401) {
      showBackToRefundRequests = false;
      title = "Sign in required";
      message =
        typeof error.data === "string"
          ? error.data
          : "Select a user from the DevUI panel to review refund requests.";
    } else if (error.status === 403) {
      showBackToRefundRequests = false;
      title = "Access denied";
      message =
        typeof error.data === "string"
          ? error.data
          : "Only Platform Admins can access this page.";
    } else if (error.status === 404) {
      title = "Refund Request not found";
      message =
        typeof error.data === "string"
          ? error.data
          : "That Refund Request could not be found.";
    } else if (error.status === 409) {
      title = "Refund Request already decided";
      message =
        typeof error.data === "string"
          ? error.data
          : "This Refund Request was already decided.";
    } else {
      title = `Error ${error.status}`;
      message =
        typeof error.data === "string" ? error.data : error.statusText;
    }
  }

  return (
    <div className="flex min-h-[50vh] items-center justify-center p-6">
      <div className="max-w-md text-center">
        <AlertTriangle className="mx-auto mb-4 size-12 text-muted-foreground" />
        <h1 className="mb-2 text-2xl font-bold">{title}</h1>
        <p className="mb-6 text-muted-foreground">{message}</p>
        <div className="flex flex-wrap items-center justify-center gap-3">
          {showBackToRefundRequests && (
            <Link to="/admin/refund-requests">
              <Button>Back to Refund Requests</Button>
            </Link>
          )}
          <Link to="/">
            <Button variant={showBackToRefundRequests ? "outline" : "default"}>
              Go Home
            </Button>
          </Link>
        </div>
      </div>
    </div>
  );
}
