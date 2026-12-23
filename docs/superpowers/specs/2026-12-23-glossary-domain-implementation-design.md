# Glossary Domain Implementation Design

**Date:** 2026-12-23
**Status:** Draft for review
**References:** [GLOSSARY.md](../../../GLOSSARY.md), [ADR 0001](../../adr/0001-ended-enrolments-are-kept.md)

## Goal

Implement the domain rules defined in `GLOSSARY.md` and `docs/adr/0001-ended-enrolments-are-kept.md` that do not yet exist in code:

1. **Ended Enrolments** — Keep ended enrolments instead of deleting them, hide them from active access and aggregate counts, display them as "Refunded" on instructor student lists, and reactivate the same row if the learner buys again or claims a Seat.
2. **Refunds** — Record one `Refund` (`Processing` → `Issued` | `Failed`) per Approved `Refund Request`, leaving the request `Approved` if payout fails.
3. **Team Licence Refunds & Frozen State** — Distinguish `Individual Purchase` from `Team Licence`, allow a `Team Manager` (`Buyer`) to request a refund only when zero Seats are claimed, freeze Seat claiming while the request is `Open`, unfreeze on `Declined`, and permanently end all Seats on `Approved`.
4. **Platform Admin Review** — Add `/admin/refund-requests` so Platform Admins review Open and decided requests, inspect Watch Time and eligibility warnings, and issue final Approve or Decline decisions with logged Buyer emails.

Full table and copy renames (`enrollments` → `enrolments`, `coupons` → `seats`, `TeamMemberRole.Admin` → `Team Manager`) stay out of scope for this pass. All new domain modules use Glossary terminology so a later rename pass becomes mechanical.

---

## 1. Schema & Migrations

All changes live in `app/db/schema.ts`, with a generated Drizzle migration and matching updates to `scripts/seed.ts`.

### 1.1 `enrollments`
- Add `endedAt: text("ended_at")` (nullable ISO timestamp; `null` means active, non-null means `Ended`).
- Add unique index `enrollments_user_course_unique` on `(userId, courseId)`.
- In the migration, deduplicate existing duplicate `(user_id, course_id)` rows before creating the unique index, keeping the earliest row (`MIN(id)`). Update `scripts/seed.ts` so reseeding never inserts duplicate `(user_id, course_id)` pairs.

### 1.2 `purchases`
- Add `PurchaseType` enum: `Individual = "individual"`, `TeamLicence = "team_licence"`.
- Add `type: text("type").notNull().$type<PurchaseType>().default(PurchaseType.Individual)`.
- In the migration, backfill `type = 'team_licence'` for every purchase referenced by `coupons.purchase_id`.
- Update `createTeamPurchase` in `app/routes/courses.$slug.purchase.tsx` and `scripts/seed.ts` to write `PurchaseType.TeamLicence`.

### 1.3 `coupons` (Seats)
- Add `endedAt: text("ended_at")` (nullable ISO timestamp). Stamped on all Seats of a Team Licence when its Refund Request is Approved.
- **Frozen** is derived, not stored: a Team Licence is Frozen whenever `refund_requests` contains an `Open` row for its `purchaseId`. Declining the request unfreezes the licence automatically.

### 1.4 `refund_requests`
- Remove `amountRefunded` (money owed/sent belongs to `refunds`).
- Add `declineNote: text("decline_note")` (nullable optional note included in the Decline email).

### 1.5 `refunds`
- Add `RefundStatus` enum: `Processing = "processing"`, `Issued = "issued"`, `Failed = "failed"`.
- Create table `refunds`:
  - `id`: integer primary key autoincrement
  - `refundRequestId`: integer not null, unique foreign key to `refund_requests.id`
  - `amount`: integer not null (cents)
  - `status`: text not null `$type<RefundStatus>()` default `RefundStatus.Processing`
  - `createdAt`: text not null
  - `updatedAt`: text not null

---

## 2. Domain Modules

Two server modules own all new invariants. Every function accepts an optional `database = db` (and `now = new Date()` where time-dependent) so tests run directly against `createTestDb()`.

### 2.1 `app/lib/enrolments.server.ts`

- `findActiveEnrolment(userId, courseId, database?)` — selects the `enrollments` row where `endedAt IS NULL`.
- `isActivelyEnrolled(userId, courseId, database?)` — boolean wrapper around `findActiveEnrolment`.
- `grantEnrolment(userId, courseId, database?)`:
  - Active row exists → throws an error (`"User is already enrolled in this course"`).
  - Ended row exists → clears `endedAt = null` on that row and returns it, keeping `enrolledAt`, `completedAt`, `lesson_progress`, and `video_watch_events` intact.
  - No row exists → inserts and returns a new `enrollments` row.
- `endEnrolment(userId, courseId, now?, database?)` — sets `endedAt = now.toISOString()` on the active row for `(userId, courseId)`. Never deletes `enrollments`, `lesson_progress`, or `video_watch_events`.

#### Visibility of Ended Enrolments
- **Active-only (`endedAt IS NULL`):**
  - Access control: `app/lib/access.server.ts`
  - Learner course views: `courses.$slug.tsx`, `courses.$slug.$moduleId.tsx`, `courses.$slug.welcome.tsx`, `courses.$slug.purchase.tsx`, `redeem.$code.tsx`
  - Learner lists: `dashboard.tsx`, `courses.tsx`, and `layout.app.tsx` (`getRecentlyProgressedCourses` joins active `enrollments` so refunded courses leave the sidebar)
  - Aggregate student counts & analytics: `instructor.tsx`, `instructor.$courseId.tsx` (summary counts), `instructor.analytics.tsx`, `admin.courses.tsx`, `courses.$slug.purchase.tsx`
- **Include Ended rows, labelled "Refunded":**
  - Instructor student lists: `instructor.$courseId.students.tsx` and the student table in `instructor.$courseId.tsx`.

### 2.2 `app/lib/refunds.server.ts`

Constants: `REFUND_WINDOW_DAYS = 14`, `USAGE_LIMIT_SECONDS = 2 * 60 * 60`.

#### Queries & Helpers
- `getWatchTimeSeconds(userId, courseId, database?)` — sums `MAX(position_seconds)` per lesson across `video_watch_events` for the course.
- `getCompletedLessonStats(userId, courseId, database?)` — returns `{ completed, total }` from `lesson_progress` and `lessons`.
- `isWithinRefundWindow(purchasedAtIso, referenceDate?)` — compares whole calendar days (`referenceDay >= purchasedDay && referenceDay <= purchasedDay + 14 days`).
- `daysSincePurchase(purchasedAtIso, now?)` — whole calendar days elapsed since purchase.
- `calculateRefundableAmount(purchase, course)` — returns `purchase.amountPaid` for a `TeamLicence`; for an `Individual` purchase, returns `purchase.amountPaid` when purchased with a PPP discount, otherwise `course.price`.
- `isTeamLicenceFrozen(purchaseId, database?)` — `true` iff `refund_requests` has an `Open` row for `purchaseId`.
- `getTeamLicenceState(purchaseId, database?)` — returns `"active" | "frozen" | "refunded"`.
- `evaluateEligibility(refundRequestId, now?, database?)` — returns the Platform Admin warning checklist:
  - `withinRefundWindow`: judged on `refundRequest.requestedAt`, alongside `daysSincePurchase` as of `now`.
  - `underUsageLimit` (Individual Purchase only): judged on Buyer's Watch Time as of `now`.
  - `noClaimedSeats` (Team Licence only): judged on claimed Seat count as of `now`.

#### Submitting Refund Requests
- `getIndividualRefundOffer(buyerId, courseId, now?, database?)` — finds the Buyer's latest `Individual` purchase for `courseId` and returns `{ purchaseId, refundableAmount }` only if the Buyer has an active Enrolment, no `Open` or `Approved` Refund Request for that purchase, is within the 14-day window, and has Watch Time under 2 hours.
- `createRefundRequest({ buyerId, purchaseId, reason, now? }, database?)` — single entry point for both Individual Purchases and Team Licences:
  - Verifies the purchase exists and `purchase.userId === buyerId` (a Seat claimer has no purchase and cannot submit).
  - Verifies no `Open` or `Approved` Refund Request exists for `purchaseId` (`409` on open/approved duplicate). A `Declined` request leaves the purchase eligible if other rules pass.
  - Verifies `isWithinRefundWindow(purchase.createdAt, now)` (`403` if outside window).
  - If `Individual`: verifies active Enrolment and `getWatchTimeSeconds(buyerId, purchase.courseId) < USAGE_LIMIT_SECONDS` (`403` otherwise).
  - If `TeamLicence`: verifies zero claimed Seats (`redeemedByUserId IS NOT NULL` count is `0`, `403` otherwise).
  - Inserts `refund_requests` with `status = Open` and logs the confirmation email to the server console.

#### Platform Admin Decisions
Both run inside `database.transaction(...)`:

- `approveRefundRequest({ refundRequestId, platformAdminId, now? }, database?)`:
  - Verifies `platformAdminId` has `UserRole.Admin` (`403` otherwise).
  - Runs atomic conditional update: `UPDATE refund_requests SET status = 'approved', resolved_at = ?, resolved_by_user_id = ? WHERE id = ? AND status = 'open'`.
  - If 0 rows updated: returns `404` if request does not exist, or `409` with `"This request was already decided by <resolverName>"`.
  - Ends what the purchase granted:
    - `Individual`: calls `endEnrolment(purchase.userId, purchase.courseId, now)`.
    - `TeamLicence`: stamps `endedAt = now.toISOString()` on all `coupons` for `purchase.id`.
  - Inserts one `refunds` row (`refundRequestId`, `amount: calculateRefundableAmount(purchase, course)`, `status: RefundStatus.Processing`, `createdAt: now`, `updatedAt: now`).
  - Logs an approval email to the Buyer.

- `declineRefundRequest({ refundRequestId, platformAdminId, declineNote?, now? }, database?)`:
  - Verifies `platformAdminId` has `UserRole.Admin` (`403` otherwise).
  - Runs atomic conditional update: `UPDATE refund_requests SET status = 'declined', resolved_at = ?, resolved_by_user_id = ?, decline_note = ? WHERE id = ? AND status = 'open'`.
  - If 0 rows updated: returns `404` or `409` with `"This request was already decided by <resolverName>"`.
  - Leaves Enrolments and Seats untouched (removing the `Open` status unfreezes a Team Licence automatically) and creates no `refunds` row.
  - Logs a decline email to the Buyer, including `declineNote` when provided.

#### Refund Payout Transitions
Exposed as domain functions with integration tests (no UI buttons):
- `markRefundIssued(refundId, now?, database?)` — updates `status` from `Processing` to `Issued` and bumps `updatedAt`. Rejects if not `Processing`.
- `markRefundFailed(refundId, now?, database?)` — updates `status` from `Processing` to `Failed` and bumps `updatedAt`, leaving its `refund_requests` row `Approved`. Rejects if not `Processing`.

---

## 3. Routes & Minimal UI

All loaders and actions parse untrusted input with `zod` (`parseParams`, `parseFormData`) and throw `data(...)` on auth, not-found, or conflict errors per `CODING_STANDARDS.md`. No `any`, no `!`.

### 3.1 Platform Admin Review — `/admin/refund-requests`
- New route `app/routes/admin.refund-requests.tsx`, registered in `app/routes.ts` and linked in `app/components/sidebar.tsx` for `UserRole.Admin`.
- Loader requires `UserRole.Admin` (`401` signed out, `403` non-admin).
- Default tab shows **Open** requests oldest first (`ORDER BY requested_at ASC`). Second tab shows **Decided** requests (`Approved` and `Declined`, newest resolved first) with resolver name, resolved date, optional decline note, and Refund status (`Processing` / `Issued` / `Failed`).
- Each Open request displays:
  - Purchase kind (`Individual Purchase` or `Team Licence`), Buyer name and email, course title, days since purchase, refundable amount, and Buyer's reason.
  - For Individual Purchases: Watch Time against the 2-hour limit, plus `X of Y lessons completed`.
  - Eligibility checklist (pass/fail warnings only; never disables Approve).
  - **Approve** form (`intent = "approve"`) and **Decline** form (`intent = "decline"` with optional `declineNote` textarea).

### 3.2 Buyer Per-Purchase Refunds — `/settings`, `/courses/:slug`, `/team`
- **`/settings` (`app/routes/settings.tsx`)**:
  - Lists all of the Buyer's purchases (showing `Individual Purchase` or `Team Licence`, course link, date, amount paid, and seat count for Team Licences) with a per-purchase **Request a refund** form when eligible.
  - Supports a discriminated `action` (`intent: "update-profile"` for profile edits, `intent: "request-refund"` with `purchaseId` and `reason` calling `createRefundRequest`).
  - Lists all of the Buyer's Refund Requests (Open, Approved with Refund status, Declined with optional note).
- **`/courses/:slug` & `/courses/:slug/refund-request`**:
  - Course page calls `getIndividualRefundOffer` and submits the specific `purchaseId` + `reason` to `courses.$slug.refund-request.ts`, which delegates to `createRefundRequest` and redirects to `/settings`.
  - Removes the legacy 50% lesson-completion check from `courses.$slug.tsx` so eligibility matches Watch Time < 2 hours everywhere.
- **`/team` (`app/routes/team.tsx`)**:
  - Displays each Team Licence purchase with its status badge (**Active**, **Frozen**, or **Refunded**).
  - Hides "Copy link" on Seats belonging to a Frozen or Refunded Team Licence.
  - Links eligible Active Team Licences to `/settings` so the Team Manager can submit a Refund Request there.

### 3.3 Seat Claiming — `/redeem/:code` (`app/routes/redeem.$code.tsx`)
- Loader and action check Seat state in order:
  1. Missing Seat → `404`.
  2. `coupon.endedAt !== null` → show `"This seat is no longer valid"` and reject POST with `400`.
  3. `isTeamLicenceFrozen(coupon.purchaseId)` → show `"This seat can't be claimed right now"` and reject POST with `400`.
  4. `coupon.redeemedByUserId !== null` → already claimed.
  5. `isActivelyEnrolled(userId, coupon.courseId)` → already enrolled.
  6. Country mismatch → region restriction.
- Valid claim runs in a transaction: marks `coupons.redeemedByUserId` / `redeemedAt` and calls `grantEnrolment(userId, coupon.courseId)` so Ended learners resume their previous progress.

### 3.4 Individual Re-Purchase — `/courses/:slug/purchase`
- Uses `isActivelyEnrolled` for the already-enrolled guard so an Ended learner can purchase the course again.
- Calls `grantEnrolment` on confirmation to reactivate the existing Enrolment row instead of inserting a duplicate.

---

## 4. Testing Strategy

Use `vitest` with `createTestDb()` from `app/test/setup.ts` (real in-memory SQLite running all Drizzle migrations).

- **`app/lib/enrolments.server.test.ts`**
  - Granting a new Enrolment creates an active row (`endedAt === null`).
  - Ending an Enrolment sets `endedAt` while preserving the row, `lesson_progress`, and `video_watch_events`.
  - `isActivelyEnrolled` and `findActiveEnrolment` ignore Ended Enrolments.
  - Re-granting an Ended Enrolment (re-purchase or Seat claim) reactivates the same row ID without creating a duplicate and preserves prior progress.
- **`app/lib/refunds.server.test.ts`**
  - Individual Purchase eligibility: 14-day calendar-day boundary, Watch Time < 2h vs >= 2h, Seat claimer blocked, Open/Approved duplicate blocked (`409`), Declined allows a new request.
  - Team Licence eligibility: Buyer-only, zero claimed seats required, Watch Time ignored, full `amountPaid` refunded, Open request puts licence in Frozen state, Declined unfreezes it, Approved stamps `endedAt` on all Seats.
  - Platform Admin decisions: non-admin rejected (`403`), Approve ends Enrolment or Seats and creates one `Processing` Refund, Decline creates no Refund, concurrent/repeat decision returns `409` naming the first resolver, Approve allowed even when eligibility rules fail after request submission (with `evaluateEligibility` flagging the failure).
  - Refund payout transitions: `Processing → Issued`, `Processing → Failed` keeps Refund Request `Approved`, second transition from `Issued` or `Failed` rejected.

Verification order before completion (per `AGENTS.md`):
1. `npm run db:generate` + `npm run db:seed` (confirm clean migration and seed)
2. `npm run typecheck`
3. `npm run test`
