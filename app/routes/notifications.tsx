import { Link } from "react-router";
import { Settings } from "lucide-react";
import { Button } from "~/components/ui/button";
import { NotificationFeedPanel } from "~/components/notifications/notification-feed-panel";

export function meta() {
  return [
    { title: "Notifications — Cadence" },
    { name: "description", content: "View and manage your Cadence notifications" },
  ];
}

export default function NotificationsPage() {
  return (
    <div className="mx-auto max-w-3xl p-6 lg:p-8">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Notifications</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Stay up to date on lesson discussions, Refund Requests, Enrolments,
            and Team Licence activity.
          </p>
        </div>
        <Button asChild variant="outline" size="sm">
          <Link to="/settings">
            <Settings className="size-4" />
            Notification Preferences
          </Link>
        </Button>
      </div>

      <NotificationFeedPanel variant="page" />
    </div>
  );
}
