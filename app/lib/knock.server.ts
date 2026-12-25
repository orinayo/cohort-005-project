import Knock, { APIError, signUserToken } from "@knocklabs/node";
import { db } from "~/db";
import { courses, lessons, modules } from "~/db/schema";
import { eq } from "drizzle-orm";
import type {
  CadenceNotificationData,
  KnockClientConfig,
  NotificationCategory,
} from "./notifications.types";
import { NOTIFICATION_CATEGORIES } from "./notifications.types";

const DEFAULT_PROTOTYPE_WORKFLOW_KEY = "cadence-prototype";

function getKnockEnv() {
  const apiUrl = process.env.KNOCK_API_URL?.trim();
  const publicApiKey = process.env.KNOCK_PUBLIC_API_KEY?.trim();
  const secretApiKey = process.env.KNOCK_SECRET_API_KEY?.trim();
  const feedChannelId = process.env.KNOCK_FEED_CHANNEL_ID?.trim();
  const signingKey = process.env.KNOCK_SIGNING_KEY?.trim();
  const workflowKey =
    process.env.KNOCK_PROTOTYPE_WORKFLOW_KEY?.trim() ||
    DEFAULT_PROTOTYPE_WORKFLOW_KEY;

  return {
    apiUrl,
    publicApiKey,
    secretApiKey,
    feedChannelId,
    signingKey,
    workflowKey,
  };
}

let cachedKnockClient: Knock | null = null;
let cachedClientKey = "";

function getKnockServerClient(): { client: Knock; workflowKey: string } | null {
  const { apiUrl, secretApiKey, workflowKey } = getKnockEnv();
  if (!apiUrl || !secretApiKey) return null;

  const cacheKey = `${apiUrl}|${secretApiKey}`;
  if (!cachedKnockClient || cachedClientKey !== cacheKey) {
    cachedKnockClient = new Knock({
      apiKey: secretApiKey,
      baseURL: apiUrl,
      timeout: 10_000,
    });
    cachedClientKey = cacheKey;
  }

  return { client: cachedKnockClient, workflowKey };
}

export function toKnockUserId(cadenceUserId: number): string {
  return `cadence-user-${cadenceUserId}`;
}

export async function getKnockClientConfigForUser(user: {
  id: number;
  name: string;
  email: string;
  avatarUrl: string | null;
}): Promise<KnockClientConfig | null> {
  const { apiUrl, publicApiKey, feedChannelId, signingKey } = getKnockEnv();

  if (!apiUrl || !publicApiKey || !feedChannelId || !signingKey) {
    return null;
  }

  const knockUserId = toKnockUserId(user.id);

  try {
    const userToken = await signUserToken(knockUserId, {
      signingKey,
      expiresInSeconds: 60 * 60,
    });

    return {
      apiUrl,
      publicApiKey,
      feedChannelId,
      userId: knockUserId,
      userName: user.name,
      userToken,
    };
  } catch (error) {
    console.error("[knock] Failed to sign user token:", error);
    return null;
  }
}

function getSampleCourseAndLesson() {
  const course = db
    .select({
      id: courses.id,
      title: courses.title,
      slug: courses.slug,
    })
    .from(courses)
    .limit(1)
    .get();

  if (!course) {
    return {
      courseTitle: "TypeScript Pro",
      courseSlug: "typescript-pro",
      lessonUrl: "/courses",
    };
  }

  const firstModule = db
    .select({ id: modules.id })
    .from(modules)
    .where(eq(modules.courseId, course.id))
    .limit(1)
    .get();

  const firstLesson = firstModule
    ? db
        .select({ id: lessons.id })
        .from(lessons)
        .where(eq(lessons.moduleId, firstModule.id))
        .limit(1)
        .get()
    : null;

  return {
    courseTitle: course.title,
    courseSlug: course.slug,
    lessonUrl: firstLesson
      ? `/courses/${course.slug}/lessons/${firstLesson.id}`
      : `/courses/${course.slug}`,
  };
}

interface PrototypeScenario {
  actor?: { id: string; name: string; avatar?: string };
  data: CadenceNotificationData;
}

function buildScenario(category: NotificationCategory): PrototypeScenario {
  const { courseTitle, courseSlug, lessonUrl } = getSampleCourseAndLesson();
  const meta = NOTIFICATION_CATEGORIES[category];

  switch (category) {
    case "lesson_discussions":
      return {
        actor: {
          id: "cadence-actor-sarah",
          name: "Sarah Chen",
        },
        data: {
          title: "New reply to your lesson comment",
          body: `Sarah Chen replied to your comment on ${courseTitle}: "Good catch — narrowing the discriminated union first fixes the inference."`,
          category,
          severity: meta.severity,
          action_url: lessonUrl,
          actor_name: "Sarah Chen",
          actor_role: "Instructor",
          context_label: courseTitle,
        },
      };

    case "refunds":
      return {
        data: {
          title: "Refund Issued",
          body: `Your Refund Request for ${courseTitle} was Approved and your Refund has been Issued to your original payment method.`,
          category,
          severity: meta.severity,
          action_url: "/settings",
          actor_name: "Cadence Billing",
          actor_role: "System",
          context_label: "Settings · Purchases",
        },
      };

    case "account_course_status":
      return {
        data: {
          title: "Enrolment Ended",
          body: `Your Enrolment in ${courseTitle} has Ended following an Approved Refund Request. Your prior Watch Time history remains preserved.`,
          category,
          severity: meta.severity,
          action_url: "/dashboard",
          actor_name: "Cadence",
          actor_role: "System",
          context_label: courseTitle,
        },
      };

    case "team_licence_activity":
      return {
        actor: {
          id: "cadence-actor-marcus",
          name: "Marcus Reid",
        },
        data: {
          title: "Team Licence Seats claimed",
          body: `4 Students claimed Seats on ${courseTitle} — 12 of 20 Seats are now claimed.`,
          category,
          severity: meta.severity,
          action_url: "/team",
          actor_name: "Marcus Reid",
          actor_role: "Student",
          batch_count: 4,
          context_label: "Team Licence",
        },
      };

    case "student_questions":
      return {
        actor: {
          id: "cadence-actor-amara",
          name: "Amara Okafor",
        },
        data: {
          title: "New Student question",
          body: `Amara Okafor asked a question on ${courseTitle}: "When should we prefer satisfies over an explicit type annotation?"`,
          category,
          severity: meta.severity,
          action_url: "/instructor/questions",
          actor_name: "Amara Okafor",
          actor_role: "Student",
          context_label: courseTitle,
        },
      };

    case "course_enrolments":
      return {
        actor: {
          id: "cadence-actor-liam",
          name: "Liam Patel",
        },
        data: {
          title: "New Course Enrolments",
          body: `3 new Students enrolled in ${courseTitle} (2 Individual Purchases, 1 Seat claimed).`,
          category,
          severity: meta.severity,
          action_url: `/courses/${courseSlug}`,
          actor_name: "Liam Patel",
          actor_role: "Student",
          batch_count: 3,
          context_label: courseTitle,
        },
      };

    case "admin_operations":
      return {
        actor: {
          id: "cadence-actor-elena",
          name: "Elena Morales",
        },
        data: {
          title: "New Open Refund Request",
          body: `Elena Morales submitted a Refund Request for a 10-Seat Team Licence on ${courseTitle} ($1,490.00). Team Licence is now Frozen pending review.`,
          category,
          severity: meta.severity,
          action_url: "/admin/refund-requests",
          actor_name: "Elena Morales",
          actor_role: "Buyer",
          context_label: "Refund Requests Queue",
        },
      };
  }
}

export type TriggerResult =
  | {
      ok: true;
      workflowKey: string;
      workflowRunId: string;
      category: NotificationCategory;
    }
  | {
      ok: false;
      status?: number;
      error: string;
      hint?: string;
    };

export async function triggerPrototypeNotification(
  recipient: {
    id: number;
    name: string;
    email: string;
    avatarUrl: string | null;
  },
  category: NotificationCategory
): Promise<TriggerResult> {
  const knockCtx = getKnockServerClient();
  if (!knockCtx) {
    return {
      ok: false,
      error: "Knock server credentials are not configured in .env.",
      hint: "Ensure KNOCK_API_URL and KNOCK_SECRET_API_KEY are present in .env.",
    };
  }

  const { client, workflowKey } = knockCtx;
  const scenario = buildScenario(category);
  const knockUserId = toKnockUserId(recipient.id);

  try {
    const response = await client.workflows.trigger(workflowKey, {
      recipients: [
        {
          id: knockUserId,
          name: recipient.name,
          email: recipient.email,
          avatar: recipient.avatarUrl ?? undefined,
        },
      ],
      actor: scenario.actor ?? undefined,
      data: scenario.data,
    });

    return {
      ok: true,
      workflowKey,
      workflowRunId: response.workflow_run_id,
      category,
    };
  } catch (error) {
    if (error instanceof APIError) {
      const isMissingWorkflow = error.status === 404;
      return {
        ok: false,
        status: error.status,
        error: `Knock API error (${error.status}): ${error.message}`,
        hint: isMissingWorkflow
          ? `Create and commit a workflow keyed "${workflowKey}" in Knock Dashboard (Development) with one In-App Feed step: Markdown body "{{ body }}" and Action URL "{{ action_url }}".`
          : undefined,
      };
    }

    return {
      ok: false,
      error:
        error instanceof Error
          ? error.message
          : "Unexpected error triggering Knock workflow.",
    };
  }
}
