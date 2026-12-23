import { useRef, useEffect, useState } from "react";
import { useFetcher, data, isRouteErrorResponse, Link } from "react-router";
import { toast } from "sonner";
import { z } from "zod";
import type { Route } from "./+types/settings";
import { getCurrentUserId } from "~/lib/session";
import { parseFormData } from "~/lib/validation";
import { Card, CardContent, CardHeader } from "~/components/ui/card";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { Textarea } from "~/components/ui/textarea";
import {
  UserRole,
  PurchaseType,
  RefundRequestStatus,
  RefundStatus,
  users,
  courses,
  purchases,
  coupons,
  refundRequests,
  refunds,
} from "~/db/schema";
import { AlertTriangle } from "lucide-react";
import { db } from "~/db";
import { count, desc, eq, inArray, sql } from "drizzle-orm";
import { formatPrice } from "~/lib/utils";
import {
  calculateRefundableAmount,
  createRefundRequest,
  getTeamLicenceState,
  isPurchaseEligibleForRefundRequest,
  type TeamLicenceState,
} from "~/lib/refunds.server";

const settingsActionSchema = z.discriminatedUnion("intent", [
  z.object({
    intent: z.literal("update-profile"),
    name: z.string().trim().min(1, "Name cannot be empty."),
    bio: z.string().trim().optional(),
  }),
  z.object({
    intent: z.literal("request-refund"),
    purchaseId: z.coerce.number().int().positive(),
    reason: z
      .string()
      .trim()
      .min(10, "Tell us a little more about why you want a refund.")
      .max(1000, "Please keep your reason under 1000 characters."),
  }),
]);

type SettingsActionData =
  | { success: true; intent: "update-profile" }
  | { success: true; intent: "request-refund"; purchaseId: number }
  | { errors: Record<string, string> };

interface UserPurchaseItem {
  id: number;
  type: PurchaseType;
  courseTitle: string;
  courseSlug: string;
  amountPaid: number;
  createdAt: string;
  seatCount: number;
  claimedSeatCount: number;
  eligibleForRefund: boolean;
  refundableAmount: number;
  licenceState: TeamLicenceState | null;
}

export function meta() {
  return [
    { title: "Settings — Cadence" },
    { name: "description", content: "Edit your profile details" },
  ];
}

export async function loader({ request }: Route.LoaderArgs) {
  const currentUserId = await getCurrentUserId(request);

  if (!currentUserId) {
    throw data("Select a user from the DevUI panel to edit your details.", {
      status: 401,
    });
  }

  const currentUser = db
    .select()
    .from(users)
    .where(eq(users.id, currentUserId))
    .get();

  if (!currentUser) {
    throw data("User not found.", { status: 404 });
  }

  const rawPurchases = db
    .select({
      id: purchases.id,
      type: purchases.type,
      amountPaid: purchases.amountPaid,
      country: purchases.country,
      createdAt: purchases.createdAt,
      courseTitle: courses.title,
      courseSlug: courses.slug,
      coursePrice: courses.price,
    })
    .from(purchases)
    .innerJoin(courses, eq(purchases.courseId, courses.id))
    .where(eq(purchases.userId, currentUserId))
    .orderBy(desc(purchases.createdAt), desc(purchases.id))
    .all();

  const teamLicenceIds = rawPurchases
    .filter((purchase) => purchase.type === PurchaseType.TeamLicence)
    .map((purchase) => purchase.id);

  const seatCountsByPurchaseId = new Map<
    number,
    { totalSeats: number; claimedSeats: number }
  >();

  if (teamLicenceIds.length > 0) {
    const seatRows = db
      .select({
        purchaseId: coupons.purchaseId,
        totalSeats: count(),
        claimedSeats: sql<number>`count(${coupons.redeemedByUserId})`,
      })
      .from(coupons)
      .where(inArray(coupons.purchaseId, teamLicenceIds))
      .groupBy(coupons.purchaseId)
      .all();

    for (const row of seatRows) {
      seatCountsByPurchaseId.set(row.purchaseId, {
        totalSeats: row.totalSeats,
        claimedSeats: row.claimedSeats,
      });
    }
  }

  const userPurchases: UserPurchaseItem[] = rawPurchases.map((purchase) => {
    const isTeamLicence = purchase.type === PurchaseType.TeamLicence;
    const seatCounts = seatCountsByPurchaseId.get(purchase.id);
    const seatCount = isTeamLicence ? (seatCounts?.totalSeats ?? 0) : 0;
    const claimedSeatCount = isTeamLicence
      ? (seatCounts?.claimedSeats ?? 0)
      : 0;

    return {
      id: purchase.id,
      type: purchase.type,
      courseTitle: purchase.courseTitle,
      courseSlug: purchase.courseSlug,
      amountPaid: purchase.amountPaid,
      createdAt: purchase.createdAt,
      seatCount,
      claimedSeatCount,
      eligibleForRefund: isPurchaseEligibleForRefundRequest(
        currentUserId,
        purchase.id
      ),
      refundableAmount: calculateRefundableAmount(purchase, {
        price: purchase.coursePrice,
      }),
      licenceState: isTeamLicence ? getTeamLicenceState(purchase.id) : null,
    };
  });

  const rawRefundRequests = db
    .select({
      id: refundRequests.id,
      purchaseType: purchases.type,
      purchaseCountry: purchases.country,
      courseTitle: courses.title,
      courseSlug: courses.slug,
      coursePrice: courses.price,
      status: refundRequests.status,
      reason: refundRequests.reason,
      declineNote: refundRequests.declineNote,
      requestedAt: refundRequests.requestedAt,
      resolvedAt: refundRequests.resolvedAt,
      refundAmount: refunds.amount,
      refundStatus: refunds.status,
      amountPaid: purchases.amountPaid,
    })
    .from(refundRequests)
    .innerJoin(purchases, eq(refundRequests.purchaseId, purchases.id))
    .innerJoin(courses, eq(purchases.courseId, courses.id))
    .leftJoin(refunds, eq(refunds.refundRequestId, refundRequests.id))
    .where(eq(purchases.userId, currentUserId))
    .orderBy(desc(refundRequests.requestedAt), desc(refundRequests.id))
    .all();

  const userRefundRequests = rawRefundRequests.map((row) => ({
    id: row.id,
    purchaseType: row.purchaseType,
    courseTitle: row.courseTitle,
    courseSlug: row.courseSlug,
    status: row.status,
    reason: row.reason,
    declineNote: row.declineNote,
    requestedAt: row.requestedAt,
    resolvedAt: row.resolvedAt,
    refundAmount: row.refundAmount,
    refundStatus: row.refundStatus,
    amountPaid: row.amountPaid,
    displayedAmount:
      row.refundAmount ??
      calculateRefundableAmount(
        {
          type: row.purchaseType,
          amountPaid: row.amountPaid,
          country: row.purchaseCountry,
        },
        { price: row.coursePrice }
      ),
  }));

  return {
    user: {
      id: currentUser.id,
      name: currentUser.name,
      email: currentUser.email,
      bio: currentUser.bio,
      role: currentUser.role,
    },
    userPurchases,
    refundRequests: userRefundRequests,
  };
}

export async function action({ request }: Route.ActionArgs) {
  const currentUserId = await getCurrentUserId(request);

  if (!currentUserId) {
    throw data("You must be logged in.", { status: 401 });
  }

  const currentUser = db
    .select()
    .from(users)
    .where(eq(users.id, currentUserId))
    .get();
  if (!currentUser) {
    throw data("User not found.", { status: 404 });
  }

  const formData = await request.formData();
  const parsed = parseFormData(formData, settingsActionSchema);

  if (!parsed.success) {
    return data({ errors: parsed.errors }, { status: 400 });
  }

  if (parsed.data.intent === "update-profile") {
    const { name, bio } = parsed.data;

    db.update(users)
      .set({ name, email: currentUser.email, bio: bio || null })
      .where(eq(users.id, currentUser.id))
      .returning()
      .get();

    return { success: true as const, intent: "update-profile" as const };
  }

  const result = createRefundRequest({
    buyerId: currentUserId,
    purchaseId: parsed.data.purchaseId,
    reason: parsed.data.reason,
  });

  if (!result.ok) {
    throw data(result.message, { status: result.status });
  }

  return {
    success: true as const,
    intent: "request-refund" as const,
    purchaseId: parsed.data.purchaseId,
  };
}

function purchaseTypeLabel(type: PurchaseType): string {
  return type === PurchaseType.TeamLicence
    ? "Team Licence"
    : "Individual Purchase";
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

function refundRequestStatusBadge(status: RefundRequestStatus): {
  label: string;
  className: string;
} {
  switch (status) {
    case RefundRequestStatus.Open:
      return {
        label: "Open",
        className:
          "bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300",
      };
    case RefundRequestStatus.Approved:
      return {
        label: "Approved",
        className:
          "bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-300",
      };
    case RefundRequestStatus.Declined:
      return {
        label: "Declined",
        className:
          "bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-300",
      };
  }
}

function PurchaseRow({ purchase }: { purchase: UserPurchaseItem }) {
  const fetcher = useFetcher<SettingsActionData>();
  const [isFormOpen, setIsFormOpen] = useState(false);
  const isSubmitting = fetcher.state !== "idle";

  useEffect(() => {
    if (fetcher.state !== "idle" || !fetcher.data) return;

    if (
      "success" in fetcher.data &&
      fetcher.data.success &&
      fetcher.data.intent === "request-refund"
    ) {
      toast.success("Refund request submitted.");
      setIsFormOpen(false);
    } else if ("errors" in fetcher.data) {
      const firstError = Object.values(fetcher.data.errors)[0];
      if (firstError) toast.error(firstError);
    }
  }, [fetcher.state, fetcher.data]);

  return (
    <div className="rounded-md border p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <Link
              to={`/courses/${purchase.courseSlug}`}
              className="font-medium hover:underline"
            >
              {purchase.courseTitle}
            </Link>
            <span className="inline-flex items-center rounded-full bg-muted px-2.5 py-0.5 text-xs font-medium text-muted-foreground">
              {purchaseTypeLabel(purchase.type)}
            </span>
            {purchase.licenceState === "frozen" && (
              <span className="inline-flex items-center rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-medium text-amber-800 dark:bg-amber-900/30 dark:text-amber-300">
                Frozen
              </span>
            )}
            {purchase.licenceState === "refunded" && (
              <span className="inline-flex items-center rounded-full bg-muted px-2.5 py-0.5 text-xs font-medium text-muted-foreground">
                Refunded
              </span>
            )}
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            {formatPrice(purchase.amountPaid)} ·{" "}
            {new Date(purchase.createdAt).toLocaleDateString()}
            {purchase.type === PurchaseType.TeamLicence && (
              <>
                {" "}
                · {purchase.claimedSeatCount} / {purchase.seatCount} seats
                claimed
              </>
            )}
          </p>
        </div>
        {purchase.eligibleForRefund && !isFormOpen && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => setIsFormOpen(true)}
          >
            Request a refund
          </Button>
        )}
      </div>

      {purchase.eligibleForRefund && isFormOpen && (
        <div className="mt-4 border-t pt-4">
          <p className="mb-2 text-xs text-muted-foreground">
            Our team reviews every refund request by hand. If approved, we will
            refund {formatPrice(purchase.refundableAmount)}.
            {purchase.type === PurchaseType.TeamLicence &&
              " Submitting freezes this Team Licence so seats cannot be claimed while your request is open."}
          </p>
          <fetcher.Form method="post" className="space-y-3">
            <input type="hidden" name="intent" value="request-refund" />
            <input type="hidden" name="purchaseId" value={purchase.id} />
            <Textarea
              name="reason"
              rows={3}
              required
              placeholder="Tell us why you would like a refund..."
            />
            <div className="flex gap-2">
              <Button type="submit" size="sm" disabled={isSubmitting}>
                {isSubmitting ? "Sending..." : "Submit refund request"}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setIsFormOpen(false)}
              >
                Cancel
              </Button>
            </div>
          </fetcher.Form>
        </div>
      )}
    </div>
  );
}

export default function Settings({ loaderData }: Route.ComponentProps) {
  const { user, userPurchases, refundRequests: userRefundRequests } = loaderData;
  const fetcher = useFetcher<SettingsActionData>();
  const nameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (fetcher.state !== "idle" || !fetcher.data) return;

    if (
      "success" in fetcher.data &&
      fetcher.data.success &&
      fetcher.data.intent === "update-profile"
    ) {
      toast.success("Profile updated successfully.");
    } else if ("errors" in fetcher.data) {
      const firstError = Object.values(fetcher.data.errors)[0];
      if (firstError) toast.error(firstError);
    }
  }, [fetcher.state, fetcher.data]);

  return (
    <div className="mx-auto max-w-7xl p-6 lg:p-8">
      {/* Breadcrumb */}
      <nav className="mb-6 text-sm text-muted-foreground">
        <Link to="/" className="hover:text-foreground">
          Home
        </Link>
        <span className="mx-2">/</span>
        <span className="text-foreground">Settings</span>
      </nav>

      <div className="mb-8">
        <h1 className="text-3xl font-bold">Settings</h1>
        <p className="mt-1 text-muted-foreground">
          Update your profile details and manage purchases
        </p>
      </div>

      <Card className="max-w-md">
        <CardHeader>
          <h2 className="text-lg font-semibold">Profile</h2>
        </CardHeader>
        <CardContent>
          <fetcher.Form method="post" className="space-y-4">
            <input type="hidden" name="intent" value="update-profile" />
            <div className="space-y-2">
              <Label htmlFor="name">Name</Label>
              <Input
                ref={nameInputRef}
                id="name"
                name="name"
                type="text"
                defaultValue={user.name}
                required
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="email">Email</Label>
              <Input
                id="email"
                type="email"
                value={user.email}
                disabled
                className="text-muted-foreground"
              />
              <p className="text-xs text-muted-foreground">
                Email cannot be changed.
              </p>
            </div>
            {user.role === UserRole.Instructor && (
              <div className="space-y-2">
                <Label htmlFor="bio">Bio</Label>
                <Textarea
                  id="bio"
                  name="bio"
                  rows={4}
                  defaultValue={user.bio ?? ""}
                  placeholder="Tell students about yourself..."
                />
                <p className="text-xs text-muted-foreground">
                  Your bio is shown on your course pages.
                </p>
              </div>
            )}
            <Button type="submit" disabled={fetcher.state !== "idle"}>
              {fetcher.state !== "idle" ? "Saving..." : "Save Changes"}
            </Button>
          </fetcher.Form>
        </CardContent>
      </Card>

      {userPurchases.length > 0 && (
        <Card className="mt-8 max-w-2xl">
          <CardHeader>
            <h2 className="text-lg font-semibold">Purchases</h2>
            <p className="text-sm text-muted-foreground">
              Your individual course purchases and team licences.
            </p>
          </CardHeader>
          <CardContent className="space-y-4">
            {userPurchases.map((purchase) => (
              <PurchaseRow key={purchase.id} purchase={purchase} />
            ))}
          </CardContent>
        </Card>
      )}

      {userRefundRequests.length > 0 && (
        <Card className="mt-8 max-w-2xl">
          <CardHeader>
            <h2 className="text-lg font-semibold">Refund requests</h2>
            <p className="text-sm text-muted-foreground">
              {userRefundRequests.length === 1
                ? "You have 1 refund request."
                : `You have ${userRefundRequests.length} refund requests.`}
            </p>
          </CardHeader>
          <CardContent className="space-y-4">
            {userRefundRequests.map((refundRequest) => {
              const statusBadge = refundRequestStatusBadge(
                refundRequest.status
              );

              return (
                <div key={refundRequest.id} className="rounded-md border p-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <Link
                        to={`/courses/${refundRequest.courseSlug}`}
                        className="font-medium hover:underline"
                      >
                        {refundRequest.courseTitle}
                      </Link>
                      <span className="inline-flex items-center rounded-full bg-muted px-2.5 py-0.5 text-xs font-medium text-muted-foreground">
                        {purchaseTypeLabel(refundRequest.purchaseType)}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`shrink-0 rounded-full px-2.5 py-0.5 text-xs font-medium ${statusBadge.className}`}
                      >
                        {statusBadge.label}
                      </span>
                      {refundRequest.status === RefundRequestStatus.Approved &&
                        refundRequest.refundStatus && (
                          <span
                            className={`shrink-0 rounded-full px-2.5 py-0.5 text-xs font-medium ${refundStatusBadgeClass(refundRequest.refundStatus)}`}
                          >
                            {refundStatusLabel(refundRequest.refundStatus)}
                          </span>
                        )}
                    </div>
                  </div>
                  <p className="mt-1 text-sm text-muted-foreground">
                    {formatPrice(refundRequest.displayedAmount)} · requested{" "}
                    {new Date(refundRequest.requestedAt).toLocaleDateString()}
                  </p>
                  <p className="mt-2 text-sm">{refundRequest.reason}</p>
                  {refundRequest.status === RefundRequestStatus.Declined &&
                    refundRequest.declineNote && (
                      <div className="mt-3 rounded-md bg-muted/60 p-3 text-sm">
                        <p className="text-xs font-medium text-muted-foreground">
                          Note from the Cadence team
                        </p>
                        <p className="mt-1">{refundRequest.declineNote}</p>
                      </div>
                    )}
                </div>
              );
            })}
          </CardContent>
        </Card>
      )}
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
    } else if (error.status === 404) {
      title = "User not found";
      message =
        typeof error.data === "string" ? error.data : "User not found.";
    } else {
      title = `Error ${error.status}`;
      message =
        typeof error.data === "string" ? error.data : error.statusText;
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
        </div>
      </div>
    </div>
  );
}
