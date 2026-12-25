import { data } from "react-router";
import { eq } from "drizzle-orm";
import type { Route } from "./+types/api.notifications.prototype";
import { db } from "~/db";
import { users } from "~/db/schema";
import { getCurrentUserId } from "~/lib/session";
import {
  isNotificationCategory,
  type NotificationCategory,
} from "~/lib/notifications.types";
import { triggerPrototypeNotification } from "~/lib/knock.server";

export async function action({ request }: Route.ActionArgs) {
  const currentUserId = await getCurrentUserId(request);
  if (!currentUserId) {
    return data(
      { ok: false, error: "Select a user from the DevUI panel first." },
      { status: 401 }
    );
  }

  const currentUser = db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      avatarUrl: users.avatarUrl,
    })
    .from(users)
    .where(eq(users.id, currentUserId))
    .get();

  if (!currentUser) {
    return data({ ok: false, error: "User not found." }, { status: 404 });
  }

  const formData = await request.formData();
  const intent = String(formData.get("intent") ?? "trigger");

  if (intent === "trigger-burst") {
    const burstCategories: NotificationCategory[] = [
      "lesson_discussions",
      "team_licence_activity",
      "refunds",
    ];

    const results = [];
    for (const category of burstCategories) {
      const result = await triggerPrototypeNotification(currentUser, category);
      results.push(result);
      if (!result.ok) {
        return data(result, { status: result.status ?? 502 });
      }
    }

    return data({
      ok: true,
      count: results.length,
      workflowRunIds: results.map((r) => (r.ok ? r.workflowRunId : "")),
    });
  }

  const rawCategory = formData.get("category");
  if (!isNotificationCategory(rawCategory)) {
    return data(
      { ok: false, error: "Invalid notification category." },
      { status: 400 }
    );
  }

  const result = await triggerPrototypeNotification(currentUser, rawCategory);
  if (!result.ok) {
    return data(result, { status: result.status ?? 502 });
  }

  return data(result);
}
