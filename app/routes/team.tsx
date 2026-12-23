import { useState } from "react";
import { Link, data, isRouteErrorResponse } from "react-router";
import type { Route } from "./+types/team";
import { getCurrentUserId } from "~/lib/session";
import { Card, CardContent, CardHeader } from "~/components/ui/card";
import { Button } from "~/components/ui/button";
import { BookOpen, Copy, Check, AlertTriangle } from "lucide-react";
import { db } from "~/db";
import {
  teams,
  teamMembers,
  coupons,
  courses,
  purchases,
  users,
  TeamMemberRole,
} from "~/db/schema";
import { eq, and } from "drizzle-orm";
import { formatPrice } from "~/lib/utils";
import {
  getTeamLicenceState,
  isPurchaseEligibleForRefundRequest,
  type TeamLicenceState,
} from "~/lib/refunds.server";

function getTeamForAdmin(userId: number) {
  const membership = db
    .select()
    .from(teamMembers)
    .where(
      and(
        eq(teamMembers.userId, userId),
        eq(teamMembers.role, TeamMemberRole.Admin)
      )
    )
    .get();

  if (!membership) return undefined;

  return db.select().from(teams).where(eq(teams.id, membership.teamId)).get();
}

interface CourseOption {
  courseId: number;
  courseTitle: string;
}

interface CourseStats {
  courseId: number;
  courseTitle: string;
  courseSlug: string;
  totalSeats: number;
  claimedSeats: number;
}

interface TeamLicenceRow {
  purchaseId: number;
  courseId: number;
  courseTitle: string;
  courseSlug: string;
  amountPaid: number;
  createdAt: string;
  totalSeats: number;
  claimedSeats: number;
  state: TeamLicenceState;
  eligibleForRefund: boolean;
}

interface CouponRow {
  id: number;
  code: string;
  courseId: number;
  courseTitle: string;
  redeemedByEmail: string | null;
  endedAt: string | null;
  licenceState: TeamLicenceState;
  createdAt: string;
}

export function meta() {
  return [
    { title: "Team — Cadence" },
    { name: "description", content: "Manage your team's course seats" },
  ];
}

export async function loader({ request }: Route.LoaderArgs) {
  const currentUserId = await getCurrentUserId(request);

  if (!currentUserId) {
    throw data("Select a user from the DevUI panel.", { status: 401 });
  }

  const team = getTeamForAdmin(currentUserId);

  if (!team) {
    throw data("You don't have a team. Purchase team seats to create one.", {
      status: 403,
    });
  }

  const teamCouponDetails = db
    .select({
      id: coupons.id,
      code: coupons.code,
      courseId: coupons.courseId,
      purchaseId: coupons.purchaseId,
      redeemedByUserId: coupons.redeemedByUserId,
      redeemedByEmail: users.email,
      endedAt: coupons.endedAt,
      createdAt: coupons.createdAt,
      courseTitle: courses.title,
      courseSlug: courses.slug,
      amountPaid: purchases.amountPaid,
      purchaseCreatedAt: purchases.createdAt,
    })
    .from(coupons)
    .innerJoin(purchases, eq(coupons.purchaseId, purchases.id))
    .innerJoin(courses, eq(coupons.courseId, courses.id))
    .leftJoin(users, eq(coupons.redeemedByUserId, users.id))
    .where(eq(coupons.teamId, team.id))
    .all();

  const courseMap = new Map<
    number,
    {
      courseId: number;
      courseTitle: string;
      courseSlug: string;
      total: number;
      claimed: number;
    }
  >();

  const filterCourseMap = new Map<number, CourseOption>();

  const licenceMap = new Map<
    number,
    {
      purchaseId: number;
      courseId: number;
      courseTitle: string;
      courseSlug: string;
      amountPaid: number;
      createdAt: string;
      totalSeats: number;
      claimedSeats: number;
    }
  >();

  for (const row of teamCouponDetails) {
    if (!filterCourseMap.has(row.courseId)) {
      filterCourseMap.set(row.courseId, {
        courseId: row.courseId,
        courseTitle: row.courseTitle,
      });
    }

    if (row.endedAt === null) {
      let courseEntry = courseMap.get(row.courseId);
      if (!courseEntry) {
        courseEntry = {
          courseId: row.courseId,
          courseTitle: row.courseTitle,
          courseSlug: row.courseSlug,
          total: 0,
          claimed: 0,
        };
        courseMap.set(row.courseId, courseEntry);
      }
      courseEntry.total++;
      if (row.redeemedByUserId !== null) {
        courseEntry.claimed++;
      }
    }

    let licenceEntry = licenceMap.get(row.purchaseId);
    if (!licenceEntry) {
      licenceEntry = {
        purchaseId: row.purchaseId,
        courseId: row.courseId,
        courseTitle: row.courseTitle,
        courseSlug: row.courseSlug,
        amountPaid: row.amountPaid,
        createdAt: row.purchaseCreatedAt,
        totalSeats: 0,
        claimedSeats: 0,
      };
      licenceMap.set(row.purchaseId, licenceEntry);
    }
    licenceEntry.totalSeats++;
    if (row.redeemedByUserId !== null) {
      licenceEntry.claimedSeats++;
    }
  }

  const courseStats: CourseStats[] = Array.from(courseMap.values()).map(
    (e) => ({
      courseId: e.courseId,
      courseTitle: e.courseTitle,
      courseSlug: e.courseSlug,
      totalSeats: e.total,
      claimedSeats: e.claimed,
    })
  );

  const filterCourses: CourseOption[] = Array.from(filterCourseMap.values());

  const licenceStateByPurchaseId = new Map<number, TeamLicenceState>();
  const teamLicences: TeamLicenceRow[] = Array.from(licenceMap.values())
    .sort((a, b) => {
      const dateCmp = b.createdAt.localeCompare(a.createdAt);
      return dateCmp !== 0 ? dateCmp : b.purchaseId - a.purchaseId;
    })
    .map((entry) => {
      const state = getTeamLicenceState(entry.purchaseId);
      licenceStateByPurchaseId.set(entry.purchaseId, state);
      return {
        ...entry,
        state,
        eligibleForRefund: isPurchaseEligibleForRefundRequest(
          currentUserId,
          entry.purchaseId
        ),
      };
    });

  const couponRows: CouponRow[] = teamCouponDetails.map((row) => {
    const licenceState =
      licenceStateByPurchaseId.get(row.purchaseId) ??
      getTeamLicenceState(row.purchaseId);

    return {
      id: row.id,
      code: row.code,
      courseId: row.courseId,
      courseTitle: row.courseTitle,
      redeemedByEmail: row.redeemedByEmail,
      endedAt: row.endedAt,
      licenceState,
      createdAt: row.createdAt,
    };
  });

  return { courseStats, filterCourses, teamLicences, couponRows };
}

function licenceStateBadge(state: TeamLicenceState): {
  label: string;
  className: string;
} {
  switch (state) {
    case "active":
      return {
        label: "Active",
        className:
          "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400",
      };
    case "frozen":
      return {
        label: "Frozen",
        className:
          "bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300",
      };
    case "refunded":
      return {
        label: "Refunded",
        className: "bg-muted text-muted-foreground",
      };
  }
}

function CopyButton({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);

  function handleCopy() {
    const url = `${window.location.origin}/redeem/${code}`;
    navigator.clipboard.writeText(url).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  }

  return (
    <button
      onClick={handleCopy}
      className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-primary hover:bg-primary/10 transition-colors"
      title="Copy redemption link"
    >
      {copied ? (
        <>
          <Check className="size-3" />
          Copied
        </>
      ) : (
        <>
          <Copy className="size-3" />
          Copy link
        </>
      )}
    </button>
  );
}

export default function Team({ loaderData }: Route.ComponentProps) {
  const { courseStats, filterCourses, teamLicences, couponRows } = loaderData;
  const [courseFilter, setCourseFilter] = useState<number | "all">("all");

  const filteredCoupons =
    courseFilter === "all"
      ? couponRows
      : couponRows.filter((c) => c.courseId === courseFilter);

  return (
    <div className="mx-auto max-w-7xl p-6 lg:p-8">
      <nav className="mb-6 text-sm text-muted-foreground">
        <Link to="/" className="hover:text-foreground">
          Home
        </Link>
        <span className="mx-2">/</span>
        <span className="text-foreground">Team</span>
      </nav>

      <div className="mb-8">
        <h1 className="text-3xl font-bold">Team Management</h1>
        <p className="mt-1 text-muted-foreground">
          Manage your team&apos;s course seats and coupon codes
        </p>
      </div>

      {/* Per-course stats */}
      {courseStats.length > 0 && (
        <div className="mb-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {courseStats.map((stat) => (
            <Card key={stat.courseId}>
              <CardHeader className="pb-2">
                <div className="flex items-center gap-2">
                  <BookOpen className="size-4 text-muted-foreground" />
                  <h3 className="font-semibold truncate">{stat.courseTitle}</h3>
                </div>
              </CardHeader>
              <CardContent>
                <div className="flex items-center justify-between">
                  <div>
                    <p className="text-2xl font-bold">
                      {stat.claimedSeats}
                      <span className="text-base font-normal text-muted-foreground">
                        {" "}
                        / {stat.totalSeats}
                      </span>
                    </p>
                    <p className="text-xs text-muted-foreground">
                      seats claimed
                    </p>
                  </div>
                  <Link to={`/courses/${stat.courseSlug}/purchase?mode=team`}>
                    <Button variant="outline" size="sm">
                      Buy more seats
                    </Button>
                  </Link>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      {/* Team Licences */}
      {teamLicences.length > 0 && (
        <div className="mb-8">
          <h2 className="mb-4 text-lg font-semibold">Team Licences</h2>
          <div className="overflow-x-auto rounded-md border">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b bg-muted/50">
                  <th className="px-4 py-3 text-left font-medium">Course</th>
                  <th className="px-4 py-3 text-left font-medium">Purchased</th>
                  <th className="px-4 py-3 text-left font-medium">Amount</th>
                  <th className="px-4 py-3 text-left font-medium">Seats</th>
                  <th className="px-4 py-3 text-left font-medium">Status</th>
                  <th className="px-4 py-3 text-left font-medium">Action</th>
                </tr>
              </thead>
              <tbody>
                {teamLicences.map((licence) => {
                  const badge = licenceStateBadge(licence.state);
                  return (
                    <tr
                      key={licence.purchaseId}
                      className="border-b last:border-0"
                    >
                      <td className="px-4 py-3 font-medium">
                        <Link
                          to={`/courses/${licence.courseSlug}`}
                          className="hover:underline"
                        >
                          {licence.courseTitle}
                        </Link>
                      </td>
                      <td className="px-4 py-3 text-muted-foreground">
                        {new Date(licence.createdAt).toLocaleDateString()}
                      </td>
                      <td className="px-4 py-3">
                        {formatPrice(licence.amountPaid)}
                      </td>
                      <td className="px-4 py-3 text-muted-foreground">
                        {licence.claimedSeats} / {licence.totalSeats} claimed
                      </td>
                      <td className="px-4 py-3">
                        <span
                          className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${badge.className}`}
                        >
                          {badge.label}
                        </span>
                      </td>
                      <td className="px-4 py-3">
                        {licence.eligibleForRefund && (
                          <Link
                            to="/settings"
                            className="text-xs font-medium text-primary hover:underline"
                          >
                            Request a refund
                          </Link>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Coupon list */}
      <div>
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-semibold">Coupons</h2>
          {filterCourses.length > 1 && (
            <select
              value={courseFilter}
              onChange={(e) =>
                setCourseFilter(
                  e.target.value === "all" ? "all" : Number(e.target.value)
                )
              }
              className="rounded-md border border-input bg-background px-3 py-1.5 text-sm"
            >
              <option value="all">All courses</option>
              {filterCourses.map((courseOption) => (
                <option
                  key={courseOption.courseId}
                  value={courseOption.courseId}
                >
                  {courseOption.courseTitle}
                </option>
              ))}
            </select>
          )}
        </div>

        {filteredCoupons.length === 0 ? (
          <p className="text-sm text-muted-foreground">No coupons yet.</p>
        ) : (
          <div className="overflow-x-auto rounded-md border">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b bg-muted/50">
                  <th className="px-4 py-3 text-left font-medium">Code</th>
                  <th className="px-4 py-3 text-left font-medium">Course</th>
                  <th className="px-4 py-3 text-left font-medium">Status</th>
                  <th className="px-4 py-3 text-left font-medium">Action</th>
                </tr>
              </thead>
              <tbody>
                {filteredCoupons.map((coupon) => {
                  const isRefunded =
                    coupon.endedAt !== null ||
                    coupon.licenceState === "refunded";
                  const isFrozen =
                    !isRefunded && coupon.licenceState === "frozen";
                  const canCopy =
                    !coupon.redeemedByEmail &&
                    !coupon.endedAt &&
                    coupon.licenceState === "active";

                  return (
                    <tr key={coupon.id} className="border-b last:border-0">
                      <td className="px-4 py-3">
                        <code className="rounded bg-muted px-2 py-0.5 text-xs">
                          {coupon.code}
                        </code>
                      </td>
                      <td className="px-4 py-3 text-muted-foreground">
                        {coupon.courseTitle}
                      </td>
                      <td className="px-4 py-3">
                        {isRefunded ? (
                          <span className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
                            Refunded
                          </span>
                        ) : coupon.redeemedByEmail ? (
                          <span className="text-muted-foreground">
                            Claimed by {coupon.redeemedByEmail}
                          </span>
                        ) : isFrozen ? (
                          <span className="inline-flex items-center rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800 dark:bg-amber-900/30 dark:text-amber-300">
                            Frozen
                          </span>
                        ) : (
                          <span className="inline-flex items-center rounded-full bg-green-100 px-2 py-0.5 text-xs font-medium text-green-700 dark:bg-green-900/30 dark:text-green-400">
                            Unclaimed
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        {canCopy && <CopyButton code={coupon.code} />}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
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
      title = "No team found";
      message =
        typeof error.data === "string"
          ? error.data
          : "You don't have a team yet.";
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
